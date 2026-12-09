/**
 * The boardlab CLI. It talks to boardd over its Unix socket, or to a boardd elsewhere (`boardlab remote`); `boardlab
 * serve` runs boardd itself. A distribution makes its CLI with `createCli`: the core's commands (boards, labs, setup)
 * and the command groups its modules add. A command this CLI does not know is run by a remote boardd's own CLI, so
 * new commands reach old clients.
 */
import { realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BoardsApiError, BoardsClient, defaultStateDir, defaultTransport, remoteConfigPath, socketPathFor, unixTransport } from '../shared/client.ts'
import type { CatalogEntry } from '../server/catalog.ts'
import { splitTarget, TokenStore, write, type Command, type CommandContext, type CommandGroup } from './command.ts'
import { agentIdentity, identityHint } from '../shared/agents.ts'
import { boardCommands, presentBoards } from './commands/boards.ts'
import { debugCommands } from './commands/debug.ts'
import { imageCommands } from './commands/images.ts'
import { labCommands } from './commands/labs.ts'
import { moduleCommands } from './commands/modules.ts'
import { marketCommands, withMarketCommands } from './market-commands.ts'
import { withMarketCli } from './market-cli.ts'
import { presentRelease, setupCommands, type ReleaseIdentity } from './commands/setup.ts'
import type { CliPresentation } from './command.ts'

export { consoleKeys } from './console.ts'

/** A slot reference: `<host>/<slot>`, `<lab>/<host>/<slot>`, or `slot:5` on boardd's own machine; the backend names slots. */
const SLOT_REF = /^(?:[A-Za-z0-9_.:-]+\/)+[A-Za-z0-9_.:-]+(?:\.die\d+)?$|^slot:\d+$/

/** Terminal cells a string takes: CJK and fullwidth characters take two. */
const cells = (text: string) => [...text].reduce((sum, char) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1), 0)

/** A group's usage lines, aligned. */
function linesOf(group: CommandGroup): string[] {
  const width = 37
  return group.commands.flatMap(command => command.usage.map(line => {
    const [synopsis, about] = line.split('\t') as [string, string | undefined]
    if (!about) return `  ${synopsis}`
    return cells(synopsis) < width ? `  ${synopsis}${' '.repeat(width - cells(synopsis))}${about}` : `  ${synopsis}\n  ${' '.repeat(width)}${about}`
  }))
}
const groupId = (group: CommandGroup) => group.id ?? group.commands[0]?.name ?? group.title
const FOOT = '持有人默认是运行它的 agent 自己（claude:<会话 id>、codex:<id>、copilot:<id>），否则是本机用户 user:$USER；人可以用 --as 或 BOARDS_HOLDER 覆盖，agent 只能用自己的会话。'
/** Commands that only read: a holder another name uses gets a warning, not the refusal an action gets. */
const READ_ONLY = new Set(['status', 'list', 'show', 'log', 'logs', 'images', 'firmware', 'help', 'version', 'guidance', 'feedback'])

/**
 * The holder commands act as when neither `--as` nor BOARDS_HOLDER says: the agent this process runs in, else the
 * person at the machine. An agent must never show up as the person: its locks, history and feedback would be theirs.
 */
export function defaultHolder(person?: string): string {
  // The agent's own session id is its name: the same across resume and compaction, and never the person's. An agent
  // that does not say which session it is in gets no name here (see `holderProblem`), not a made-up one.
  const identity = agentIdentity()
  if (identity) return `${identity.kind}:${identity.session}`
  return `user:${person ?? process.env.USER ?? 'unknown'}`
}

/** The agent holder this process should use, when it runs inside an agent (else null). */
export function agentHolder(): string | null {
  return agentIdentity()?.kind ? defaultHolder('-') : null
}

/**
 * Why this holder cannot act here, or null when it can. Inside an agent the holder is forced to that agent's own
 * session (`claude:<session>`): a name of another session, another tool or the person would put that agent's locks and
 * history on somebody else — and a lock it holds under a name it will not use again is one it cannot recognise. A
 * person in their own shell keeps today's rule (`--as` and BOARDS_HOLDER as they like). `readOnly` commands (a person
 * inspecting from inside an agent) are not refused: what they go on to act under is said as a warning instead.
 */
export function holderProblem(holder: string, explicit: boolean, readOnly = false): string | null {
  const identity = agentIdentity()
  if (!identity) return null
  if (holder === `${identity.kind}:${identity.session}` || readOnly) return null
  const why = explicit
    ? `在 ${identity.kind} 里只能用 ${identity.kind}:${identity.session}；${holder} 是别的会话、别的工具或人的名字`
    : `在 ${identity.kind} 里没有读到会话 id，${holder} 不是这个会话的名字（${identityHint()}）`
  return `${why}。锁、队列和历史都记在持有人名下，换一个名字就认不出自己拿着的锁；在 agent 自己的终端里重跑这条命令`
}

/**
 * `boardlab help`: the everyday commands and one line per group; `help <group>` a group's commands, `help <command>`
 * one command, `help --all` everything. `help --json` is the same content as data, for a program.
 */
function usageOf(groups: CommandGroup[], topic?: string): string {
  const head = '用法：boardlab <命令> [参数] [--json] [--as <持有人>]（boards 是它的别名）'
  // The words a reader may look for — command names, group ids, flags — as one list, so `--all` is scanned for the
  // word it needs and then one group is read, never the whole text. `--json` carries the same list as data.
  const index = groups.flatMap(group => group.commands.flatMap(command => [command.name, ...command.usage.flatMap(line => line.split('\t')[0]!.match(/--[a-z][a-z-]*/g) ?? [])]))
  if (topic === '--all' || topic === 'all') return `${head}\n\n索引：${[...new Set([...groups.map(groupId), ...index, '--json', '--as', '--help'])].sort().join(' ')}\n\n${groups.map(group => [`${group.title}：`, ...linesOf(group)].join('\n')).join('\n\n')}\n\n${FOOT}`
  // A name a group and a command share (`sdk`, `set`, `module`) is both: the group's own commands, then the command's
  // lines. One command's lines alone used to hide `boardlab sdk help` behind `boardlab help sdk`.
  if (topic) {
    const [word, ...rest] = topic.split('\0')
    const group = groups.find(item => groupId(item) === word || item.title === word)
    const command = groups.find(item => item.id === word)?.commands.find(item => item.name === rest[0])
      ?? groups.flatMap(item => item.commands).find(item => item.name === word)
    if (rest.length) {
      if (command && rest.length === 1) return linesOf({ title: '', commands: [command] }).join('\n')
      return `没有这个命令：${topic.replaceAll('\0', ' ')}\n\n${usageOf(groups)}`
    }
    const own = command ? linesOf({ title: '', commands: [command] }).join('\n') : ''
    if (group) return [`${group.title}：`, linesOf(group).join('\n'), ...(command ? ['', `boardlab ${word} …`, own] : [])].join('\n')
    if (command) return own
    return `没有这个命令或分组：${topic}\n\n${usageOf(groups)}`
  }
  const everyday = [
    ['status', '一眼看全：boardd、你是谁、板子和锁、实验室、有没有新版'],
    ['list', '板子、槽位和锁'],
    ['lock <板子> --for <用途>', '拿锁（--wait 排队等到）；用完 unlock <板子>'],
    ['console <板子>', '串口终端（Ctrl-A Ctrl-X 退出）'],
    ['reset <板子> | download <板子>', '复位（尽力启动系统，看串口确认）、进下载模式（保证停在下载模式，要拿锁）'],
    ['boot <板子> --sdk <SDK>', '用 SDK 的产物内存启动（--method download 刷机）'],
    ['help <命令|分组>', '一条命令或一组的用法（--all 全部并带索引；--json 给程序）'],
  ]
  const width = 30
  const pad = (text: string) => `  ${text}${' '.repeat(Math.max(2, width - cells(text)))}`
  return [head, '', '常用：', ...everyday.map(([synopsis, about]) => `${pad(synopsis!)}${about}`), '',
    '全部命令，按分组（boardlab help <分组> 看这一组的用法）：',
    ...groups.map(group => `${pad(groupId(group))}${group.summary ?? group.title}：${group.commands.map(command => command.name).join(' ')}`),
    '', 'boardlab help <命令> 看一个命令；boardlab help --all 列出全部；boardlab version 看版本。', FOOT].join('\n')
}

/** The same help as data: `{ groups: [{ id, title, commands: [{ name, lines }] }] }`. */
function helpData(groups: CommandGroup[], topic?: string) {
  const lines = (commands: Command[]) => commands.map(command => ({
    name: command.name,
    lines: command.usage.map(line => { const [synopsis, about] = line.split('\t') as [string, string | undefined]; return { synopsis, about: about ?? null } }),
  }))
  const word = topic?.split('\0')[0]
  if (!topic || topic === '--all' || topic === 'all') return { groups: groups.map(group => ({ id: groupId(group), title: group.title, summary: group.summary ?? null, commands: lines(group.commands) })) }
  // A group by its id, or just the command named (`help --json flash` is that command's lines).
  const grouped = groups.filter(group => groupId(group) === word || group.title === word)
  if (grouped.length) return { groups: grouped.map(group => ({ id: groupId(group), title: group.title, summary: group.summary ?? null, commands: lines(group.commands) })) }
  return {
    groups: groups.flatMap(group => group.commands.some(command => command.name === word)
      ? [{ id: groupId(group), title: group.title, summary: group.summary ?? null, commands: lines(group.commands.filter(command => command.name === word)) }]
      : []),
  }
}

interface Args { positional: string[], flags: Map<string, string | true> }

/**
 * The words to hand a command on to a boardd: as typed, less what only means something here — `--as` (the caller acts
 * as the holder boardd already knows), its value, and `--json` (the proxy carries that separately).
 */
function forwarded(argv: string[]): string[] {
  const kept: string[] = []
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!
    if (arg === '--json') continue
    if (arg === '--as') { at++; continue }
    if (arg.startsWith('--as=')) continue
    kept.push(arg)
  }
  return kept
}

export function parseArgs(argv: string[]): Args {
  const positional: string[] = []
  const flags = new Map<string, string | true>()
  const booleans = new Set(['json', 'wait', 'yes', 'raw', 'all', 'confirm', 'token-stdin', 'password-stdin', 'help', 'human', 'agents', 'interactive', 'global', 'no-ui', 'clear', 'supervisor', 'worker', 'cancel-on-interrupt', 'refresh', 'plan', 'reset', 'no-reset', 'targets', 'regex', 'first', 'hits', 'numbers', 'timestamps'])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-i') { flags.set('interactive', true); continue }
    if (arg === '-g') { flags.set('global', true); continue }
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
    // `lock --wait` is a switch; `send --wait <pattern>` takes the pattern.
    const isSwitch = booleans.has(name) && !(name === 'wait' && positional[0] === 'send')
    // A following `--flag` is another option, never this one's value: taking it (an unknown `--no-build` used to) would
    // swallow the flag after it, and a command then quietly ran without it (`boot ... --break edk2` booted through).
    // A bare `-5` stays a value, so a negative count still parses.
    const next = argv[i + 1]
    const takesValue = !isSwitch && i + 1 < argv.length && !(next!.startsWith('--') || (next!.length > 1 && /^-\D/.test(next!)))
    if (inline !== undefined) flags.set(name, inline)
    else if (!takesValue) flags.set(name, true)
    else flags.set(name, argv[++i]!)
  }
  return { positional, flags }
}

/** What a distribution brings to its CLI: its modules' command groups, and its module catalog (for `serve`). */
export interface Distribution {
  groups: CommandGroup[]
  catalog: CatalogEntry[]
  presentation?: CliPresentation
  identity?: () => ReleaseIdentity
}

export interface Cli {
  main(argv: string[]): Promise<void>
  usage(topic?: string): string
  /** The help as data (`boardlab help --json`), for a program. */
  help(topic?: string): unknown
}

export function createCli(distribution: Distribution): Cli {
  presentBoards(distribution.presentation ?? {})
  if (distribution.identity) presentRelease(distribution.identity)
  const groups = [boardCommands, debugCommands, imageCommands, labCommands, moduleCommands, ...distribution.groups, setupCommands]
  const commands = new Map<string, Command>(groups.flatMap(group => group.commands.map(command => [command.name, command] as const)))
  // The groups as the CLI knows them now, and as a market's commands extend them once a boardd has said what it has.
  let present = groups
  const usage = (topic?: string) => usageOf(present, topic)
  const help = (topic?: string) => helpData(present, topic)
  return {
    usage,
    help,
    async main(argv: string[]) {
      await run(argv, commands, () => present, usage, help, distribution, extended => {
        present = extended.groups
        // Every group's commands, the ones this build has included: a market's command runs, a built-in one is kept.
        for (const group of extended.groups) for (const command of group.commands) if (!commands.has(command.name)) commands.set(command.name, command)
      })
    },
  }
}

async function run(argv: string[], COMMANDS: Map<string, Command>, present: () => CommandGroup[], usage: (topic?: string) => string, helpDataOf: (topic?: string) => unknown, distribution: Distribution, extend?: (groups: { groups: CommandGroup[], commands: Array<{ name: string, command: Command }> }) => void) {
  const { positional, flags } = parseArgs(argv)
  const [name, ...args] = positional
  const json = flags.has('json')
  const flag = (key: string) => { const value = flags.get(key); return typeof value === 'string' ? value : undefined }
  const out = (value: unknown, text: () => void) => json ? console.log(JSON.stringify(value, null, 2)) : text()
  if (!name) return console.log(usage(flags.has('all') ? '--all' : undefined))
  const stateDir = resolve(flag('state-dir') ?? defaultStateDir())
  // A branch of this CLI boardd started for a client, with the commands of the modules it loaded from markets named in
  // `BOARDLAB_MARKET_CLI`: those ARE this process's commands, and this is where a module's own `run` executes. Registered
  // before the lookup below, since this process was started for one of them.
  if (process.env.BOARDLAB_MARKET_CLI) for (const command of await withMarketCli(process.env.BOARDLAB_MARKET_CLI)) {
    if (!COMMANDS.has(command.name)) {
      const found = command.group.commands.find(item => item.name === command.name)!
      COMMANDS.set(command.name, { name: command.name, usage: found.usage, ...(found.standalone ? { standalone: true } : {}), ...(found.noBoard ? { noBoard: true } : {}), run: context => found.run(context) })
    }
  }
  // A module's commands are registered below, so the lookup is repeated after that: this file's own commands first.
  let command = COMMANDS.get(name)
  // What followed the command word, flags included, for commands that hand their arguments on.
  const rest = argv.slice(argv.indexOf(name) + 1)
  const base = { args, argv: rest, flags, flag, json, out, stateDir, catalog: distribution.catalog }
  const target = () => { if (!args[0]) throw new Error('缺少板名'); return splitTarget(args[0]) }
  if (command?.standalone) {
    const offline = () => { throw new Error(`boardlab ${name} 不连 boardd`) }
    return command.run({ ...base, get client(): BoardsClient { return offline() }, holder: '', remote: false, target, token: offline, keepToken: offline })
  }

  // Run by boardd for a client (BOARDS_PROXIED): always against that boardd's own socket.
  const transport = flag('state-dir') || process.env.BOARDS_PROXIED ? unixTransport(socketPathFor(stateDir)) : defaultTransport(socketPathFor(stateDir))
  // Through a remote boardd you are the person it knows you as (your login there); inside an agent you are that agent.
  // A command names itself with `--as` or the environment around it (BOARDS_HOLDER); with neither, it is the agent
  // this process runs in. Only an explicit `--as` is refused when it is not this agent's session: the environment may
  // belong to another agent around this call (boardd's own boxes run CLI commands for clients), and a refusal there
  // would keep a working command from running.
  const chosen = flag('as')
  const holder = chosen ?? process.env.BOARDS_HOLDER ?? defaultHolder(transport.person)
  if (chosen !== undefined && !process.env.BOARDS_PROXIED) {
    const problem = holderProblem(chosen, true, READ_ONLY.has(name))
    if (problem) throw new Error(problem)
    // A read-only command goes ahead under the name asked for; it says whose locks and history that name is if it acts.
    if (READ_ONLY.has(name) && holderProblem(chosen, true)) console.error(`boardlab：这条只读命令以 ${chosen} 运行；要操作板子，用的必须是 ${agentHolder()}。`)
  }
  const client = new BoardsClient(transport, holder)
  // Run by boardd for a client: the run takes the id that client chose, so it can follow it by that id.
  client.nextRun = process.env.BOARDS_RUN || null
  client.onReconnect = id => console.error(`和 boardd 的连接断了；这次运行在 boardd 里继续，按编号 ${id} 接着跟到它结束…`)
  const remote = !client.transport.label.startsWith('/')
  // A remote boardd's lock tokens are kept with this user's configuration, not in a state directory.
  const tokens = new TokenStore(remote ? join(dirname(remoteConfigPath()), 'tokens.json') : join(stateDir, 'cli-tokens.json'))
  // A command boardd runs for a client (`POST /api/cli`) has this machine's state directory, not the caller's: the
  // caller's own lock tokens come with it, so a lock taken on their machine can be proven here.
  if (process.env.BOARDS_LOCK_TOKENS) {
    try { tokens.adopt(JSON.parse(process.env.BOARDS_LOCK_TOKENS) as Record<string, string>) } catch { /* a malformed value proves nothing */ }
  }
  // And the other way: a command this process forwards to boardd carries the caller's own tokens along.
  client.lockTokens = tokens.of(holder)
  const help = name === 'help' || flags.has('help')
  const asked = args.length ? args.join('\0') : flags.has('all') ? '--all' : undefined

  // A remote boardd may be newer than this CLI: its help, and any command this CLI does not know, come from it.
  if (remote && !process.env.BOARDS_PROXIED && (help || !command)) {
    try {
      const result = await client.proxy(help ? ['help', ...(name === 'help' ? args : [name]), ...(flags.has('all') ? ['--all'] : []), ...(json ? ['--json'] : [])] : forwarded(argv), json, write)
      process.exitCode = result.code
      return
    } catch (error) {
      // An older boardd does not run commands for clients: fall back to what this CLI knows.
      if (!(error instanceof BoardsApiError && (error.status === 404 || error.status === 501))) throw error
    }
  }
  // A module's commands live with the boardd that loaded it (a market's `cli.ts`): this build learns their names from
  // that boardd, so `boardlab help` lists them, and one is run where its code is (`POST /api/cli`, which boardd serves
  // by running this same CLI with the module's files in `BOARDLAB_MARKET_CLI` — see `withMarketCli`).
  if (extend && (help || !command)) {
    const offered = await marketCommands(client)
    if (offered.length) {
      // On top of this build's own groups, so `boardlab help` keeps listing them beside the market's.
      extend({ groups: withMarketCommands(present(), offered, () => client), commands: [] })
      // The command asked for may be the one this boardd just offered (a market module's own group).
      command = COMMANDS.get(name)
    }
  }
  if (help) return console.log(json ? JSON.stringify(helpDataOf(asked), null, 2) : name === 'help' ? usage(asked) : usage(name))
  if (!command) throw new Error(`未知命令：${name}（boardlab help 看有哪些）`)
  // A command about boardd's own state (the module markets, the configuration it loads) changes the machine boardd is
  // on, so it runs there: this machine's state directory is another lab's, and reading it would answer for the wrong one.
  if (remote && !process.env.BOARDS_PROXIED && command.boarddState) {
    try {
      const result = await client.proxy(forwarded(argv), json, write)
      process.exitCode = result.code
    } catch (error) {
      // That boardd does not run commands for clients (an older one has no `/api/cli`, a bare `serve` has no CLI beside
      // it), and this machine's state directory is another lab's — so say where it has to run instead of showing that.
      if (error instanceof BoardsApiError && (error.status === 400 || error.status === 404 || error.status === 501)) {
        throw new Error(`boardlab ${name} 要在 boardd 那台机器上跑（它读写的状态目录在那里）：到那台机器上用同样的参数运行，或者把那边升级到这一版`)
      }
      throw error
    }
    return
  }
  // A board named by its slot (`lab/host/s3`, `slot:5`) is the board in it: resolved once, so lock tokens stay keyed by name.
  let resolved: { board: string, die: string | undefined } | null = null
  if (args[0] && SLOT_REF.test(args[0]) && !command.noBoard) {
    const [, ref, die] = args[0].match(/^(.*?)(?:\.(die\d+))?$/)!
    resolved = { board: (await client.board(ref!)).board.name, die }
  }
  const named = resolved ? () => resolved! : target
  const context: CommandContext = {
    ...base, client, holder, remote, target: named,
    token: board => tokens.get(holder, board ?? named().board),
    keepToken: (board, token) => tokens.set(holder, board, token),
  }
  return command.run(context)
}

/**
 * The exit code a failed command leaves: 1 for a failure, 3 for a board or lab someone else holds (or cannot be
 * reached), 4 for one cancelled (neither done nor broken, as boardd's backends say), 5 for one a boardd restart
 * interrupted (it may or may not have finished: a script must not read it as done).
 */
export function exitCode(error: unknown): number {
  if (!(error instanceof BoardsApiError)) return 1
  if (error.code === 'cancelled') return 4
  if (error.code === 'interrupted') return 5
  return error.status === 423 ? 3 : 1
}

/** Run the CLI as the program, when `entry` (the distribution's entry module, `import.meta.url`) is what was run. */
export function runIfMain(cli: Cli, entry: string) {
  if (!process.argv[1] || realpathSync(process.argv[1]) !== realpathSync(fileURLToPath(entry))) return
  cli.main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof BoardsApiError || error instanceof Error ? error.message : String(error))
    process.exit(exitCode(error))
  })
}
