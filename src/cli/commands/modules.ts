/**
 * `boardlab market`: the module markets this machine's boardd loads modules from, and `boardlab module search` across
 * them. A market is a git repository of module packages (see `core/module-markets.ts`); the CLI keeps a copy of each
 * under boardd's state directory and boardd imports the modules its configuration selects from there.
 *
 * A market changes what the next boardd process loads, so these commands write to the state directory directly rather
 * than through a running boardd: they work whether boardd is up or not, and a running boardd keeps what it started with.
 * The state directory is boardd's own, so a CLI talking to a boardd elsewhere runs these there (`boarddState`), where
 * that state is: the market's copies, its commits and the configuration the next start reads are all on that machine.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { marketsDir, marketsFile, marketsOf, readMarket, readRecords, syncMarket, type MarketRecord, type ModuleMarket } from '../../server/markets.ts'

/** Git's own environment for a market fetch: no prompt, and a C locale so a message parses the same everywhere. */
const GIT_ENV = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }
import type { Command, CommandContext, CommandGroup } from '../command.ts'

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function save(stateDir: string, records: MarketRecord[]) {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(marketsFile(stateDir), `${JSON.stringify({ markets: records }, null, 2)}\n`)
}

/** boardd's configuration file: `--config`, `$BOARDLAB_CONFIG`, or the default in its state directory, as boardd finds it. */
const configPath = (stateDir: string, config: string | undefined) => config ?? process.env.BOARDLAB_CONFIG ?? join(stateDir, 'boardd.json')

/**
 * A configuration as it is, its `modules` as `{id: settings}`: a list of ids, or no `modules` at all, is every module
 * of the distribution, exactly as boardd reads it. A file that is not boardd's is refused, never rewritten.
 */
function readConfig(path: string, available: string[]): { modules: Record<string, Record<string, unknown>> } & Record<string, unknown> {
  if (!existsSync(path)) return { modules: Object.fromEntries(available.map(id => [id, {}])) }
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch (error) { throw new Error(`boardd 的配置 ${path} 读不了：${(error as Error).message}`) }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${path} 不像是 boardd 的配置（要是一个 JSON 对象）`)
  const { modules, ...rest } = raw as Record<string, unknown>
  // A list of ids is boardd's own form for "these, with their defaults": it says the same thing as the map, so it is
  // read rather than refused (a list with anything else in it is not one).
  if (Array.isArray(modules)) {
    if (!modules.every(id => typeof id === 'string')) throw new Error(`${path} 的 modules 要是模块名的数组，或 {模块名: 设置}`)
    return { ...rest, modules: Object.fromEntries(modules.map(id => [id as string, {}])) }
  }
  if (modules !== undefined && (!modules || typeof modules !== 'object')) throw new Error(`${path} 的 modules 要是模块名的数组，或 {模块名: 设置}`)
  // No `modules` at all is every module the distribution has (boardd's own rule): writing only the one being installed
  // over it would take the rest away.
  if (modules === undefined) return { ...rest, modules: Object.fromEntries(available.map(id => [id, {}])) }
  return { ...rest, modules: modules as Record<string, Record<string, unknown>> }
}

/** Write it back, keeping every key that is not `modules` as it was (hand-written settings, timing, a note of one's own). */
function writeConfig(path: string, config: Record<string, unknown>) {
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
}

/** What a module asks for and offers, by id. */
type Description = { requires: string[], inject: string[], provide: string[] }
type PluginInfo = { id: string, requires?: string[], inject: string[], provide: string[] }

/** What the markets' manifests and a running boardd's report each say about `inject`/`provide`. */
function descriptions(markets: ModuleMarket[], plugins: PluginInfo[]): Map<string, Description> {
  const map = new Map<string, Description>()
  for (const module of markets.flatMap(market => market.modules)) map.set(module.id, { requires: module.requires, inject: module.inject, provide: module.provide })
  for (const plugin of plugins) map.set(plugin.id, { requires: plugin.requires ?? [], inject: plugin.inject, provide: plugin.provide })
  return map
}

/** A service name is answered by a module's own id, or by a name it says it provides. */
const provides = (id: string, known: Map<string, Description>) => new Set([id, ...(known.get(id)?.provide ?? [])])

/** What the modules this configuration selects answer, all together. */
function answered(modules: Record<string, unknown>, known: Map<string, Description>): Set<string> {
  const names = new Set<string>()
  for (const id of Object.keys(modules)) for (const name of provides(id, known)) names.add(name)
  return names
}

/** The ids this distribution itself brings: its catalog. Known without a boardd, which is when a machine is set up. */
const distributable = (catalog: CommandContext['catalog']): string[] => catalog.map(entry => entry.id)

const commands: Command[] = [
  {
    name: 'market', noBoard: true, boarddState: true,
    usage: [
      'market\tboardd 那台机器从哪些模块市场装模块，各自提供什么（连别的机器上的 boardd 时在那边读写）',
      'market add <市场> <git 地址> [--branch <分支>]\t加一个模块市场：克隆一份到 boardd 的状态目录里，下次启动 boardd 时可用',
      'market update [<市场>|--all]\t拉取市场的新版本（不给就是全部），改了什么会列出来；下次启动 boardd 生效',
      'market remove <市场> [--yes]\t删掉一个模块市场和它在 boardd 那台机器上的复制品（配置里从它装的模块会变成没装）',
      'market show <市场>\t一个市场提供哪些模块：id、说明、标签、要什么、给什么',
    ],
    async run({ args, flag, flags, out, stateDir }) {
      const { records, problems } = readRecords(stateDir)
      const action = args[0]
      if (!action || action === 'list') {
        const markets = marketsOf(stateDir)
        return out({ markets, problems }, () => {
          for (const problem of problems) console.log(`注意：${problem}`)
          if (!markets.length) return console.log('还没有模块市场：boardlab market add <市场> <git 地址>')
          for (const market of markets) {
            console.log(`${market.id}  ${market.url}${market.branch ? `（${market.branch}）` : ''}  ${market.commit ? market.commit.slice(0, 12) : '还没拉取'}`)
            console.log(`  ${market.modules.length} 个模块：${market.modules.map(module => module.id).join('、') || '（无）'}`)
            for (const problem of market.problems) console.log(`  注意：${problem}`)
          }
        })
      }
      if (action === 'add') {
        const [id, url] = [args[1], args[2]]
        if (!id || !url) throw new Error('用法：boardlab market add <市场> <git 地址> [--branch <分支>]')
        if (!ID.test(id)) throw new Error(`市场名 ${id}：只能用字母、数字、点、下划线和短横线`)
        if (records.some(record => record.id === id)) throw new Error(`已经有市场 ${id}：boardlab market update ${id}`)
        const branch = flag('branch') ?? null
        const synced = await syncMarket(stateDir, id, { url, branch, env: GIT_ENV })
        const { modules, problems: readProblems } = readMarket(id, synced.dir)
        save(stateDir, [...records, { id, url, branch, commit: synced.commit }])
        return out({ id, url, branch, commit: synced.commit, modules, problems: readProblems }, () => {
          console.log(`加了模块市场 ${id}（${synced.commit.slice(0, 12)}）：${modules.length} 个模块${modules.length ? `：${modules.map(module => module.id).join('、')}` : ''}`)
          for (const problem of readProblems) console.log(`注意：${problem}`)
          console.log('要装哪个，把它写进 boardd 的配置（modules），然后重启 boardd')
        })
      }
      if (action === 'show') {
        const market = marketsOf(stateDir).find(item => item.id === args[1])
        if (!market) throw new Error(`没有市场 ${args[1] ?? '（没写）'}：boardlab market 列出有的`)
        return out(market, () => {
          console.log(`${market.id}  ${market.url}${market.branch ? `（${market.branch}）` : ''}  ${market.commit?.slice(0, 12) ?? '还没拉取'}`)
          for (const problem of market.problems) console.log(`注意：${problem}`)
          for (const module of market.modules) {
            const edges = [module.inject.length ? `要 ${module.inject.join('、')}` : '', module.provide.length ? `给 ${module.provide.join('、')}` : '', module.tags.length ? `标签 ${module.tags.join('、')}` : ''].filter(Boolean).join('；')
            console.log(`  ${module.id}  ${module.title}${module.version ? `  ${module.version}` : ''}`)
            if (module.about) console.log(`    ${module.about}`)
            if (edges) console.log(`    ${edges}`)
          }
        })
      }
      if (action === 'update') {
        const all = flags.has('all') || !args[1]
        const chosen = all ? records : records.filter(record => record.id === args[1])
        if (!chosen.length) throw new Error(`没有市场 ${args[1] ?? '（没写）'}：boardlab market 列出有的`)
        const changed: Array<{ id: string, from: string | null, to: string, before: ReturnType<typeof readMarket>, after: ReturnType<typeof readMarket> }> = []
        for (const record of chosen) {
          const before = existsSync(join(marketsDir(stateDir), record.id, 'market.json')) ? readMarket(record.id, join(marketsDir(stateDir), record.id)) : { modules: [], problems: [] }
          const synced = await syncMarket(stateDir, record.id, { url: record.url, branch: record.branch, env: GIT_ENV })
          const after = readMarket(record.id, synced.dir)
          changed.push({ id: record.id, from: record.commit, to: synced.commit, before, after })
          const next = records.map(item => item.id === record.id ? { ...item, commit: synced.commit } : item)
          save(stateDir, next)
          records.splice(0, records.length, ...next)
        }
        return out(changed, () => {
          for (const item of changed) {
            if (item.from === item.to) { console.log(`${item.id} 已经是最新的（${item.to.slice(0, 12)}）`); continue }
            console.log(`${item.id}：${item.from?.slice(0, 12) ?? '（新）'} → ${item.to.slice(0, 12)}`)
            const before = new Map(item.before.modules.map(module => [module.id, module.digest]))
            const after = new Map(item.after.modules.map(module => [module.id, module.digest]))
            for (const [id, digest] of after) {
              if (!before.has(id)) console.log(`  + ${id}（新加的模块）`)
              else if (before.get(id) !== digest) console.log(`  ~ ${id}（代码变了）`)
            }
            for (const id of before.keys()) if (!after.has(id)) console.log(`  - ${id}（市场不再提供）`)
            for (const problem of item.after.problems) console.log(`  注意：${problem}`)
          }
          if (changed.some(item => item.from !== item.to)) console.log('重启 boardd 后生效')
        })
      }
      if (action === 'remove') {
        const id = args[1]
        if (!id) throw new Error('用法：boardlab market remove <市场> [--yes]')
        if (!records.some(record => record.id === id)) throw new Error(`没有市场 ${id}`)
        if (!flags.has('yes')) throw new Error(`删掉市场 ${id} 和它在本机的复制品？配置里从它装的模块下次启动会没有。确认请加 --yes`)
        save(stateDir, records.filter(record => record.id !== id))
        rmSync(join(marketsDir(stateDir), id), { recursive: true, force: true })
        return out({ removed: id }, () => console.log(`删了模块市场 ${id}`))
      }
      throw new Error(`不认识的用法：boardlab market ${args.join(' ')}（boardlab help market）`)
    },
  },
  {
    name: 'module', noBoard: true, boarddState: true,
    usage: [
      'module [list] [--tag <标签>]\tboardd 装了哪些模块：它是什么、要什么、给什么、在不在跑；--tag 只看带这个标签的',
      'module search <文字>\t在装了的模块和模块市场里按名字、说明和标签找',
      'module change [<市场>] <模块> <设置文件|->\t改 boardd 配置里一个模块的设置（- 从标准输入读 JSON）',
      'module install <模块>\t把一个市场里的模块装进 boardd 的配置（页面装了会自己让 boardd 重新加载；这里只改配置，重启 boardd 生效）',
      'module uninstall <模块>\t把它从 boardd 的配置里拿掉，连同它的设置（代码还在市场里；重启 boardd 生效）',
    ],
    async run({ args, client, catalog, flag, out, stateDir }) {
      const action = args[0] ?? 'list'
      // The file is what install and uninstall change, and they must work with no boardd running (that is when a
      // machine is set up). Only what reports a running boardd's modules reads its state.
      const plugins = action === 'install' || action === 'uninstall'
        ? (await client.state().catch(() => null))?.plugins ?? []
        : (await client.state()).plugins ?? []
      const available = distributable(catalog)
      if (action === 'search') {
        const text = args.slice(1).join(' ').toLowerCase()
        if (!text) throw new Error('用法：boardlab module search <文字>')
        const here = plugins.filter(plugin => `${plugin.id} ${plugin.title} ${plugin.about} ${plugin.tags.join(' ')}`.toLowerCase().includes(text))
        const markets = marketsOf(stateDir).flatMap(market => market.modules
          .filter(module => `${module.id} ${module.title} ${module.about} ${module.tags.join(' ')}`.toLowerCase().includes(text))
          .map(module => ({ ...module, entry: undefined })))
        return out({ loaded: here, markets }, () => {
          if (!here.length && !markets.length) return console.log(`没有名字、说明或标签里有「${text}」的模块`)
          if (here.length) {
            console.log('装了的：')
            for (const plugin of here) console.log(`  ${plugin.id}  ${plugin.title}${plugin.about ? `：${plugin.about}` : ''}`)
          }
          if (markets.length) {
            console.log('市场里的（写进 boardd 的 modules 后重启就能装）：')
            for (const module of markets) console.log(`  ${module.market}/${module.id}  ${module.title}${module.about ? `：${module.about}` : ''}`)
          }
        })
      }
      if (action === 'change') {
        // `change <模块> <文件>`, and the older `change <市场> <模块> <文件>`: the market a module came from does not
        // decide where its settings are written, so its name is accepted and not needed.
        const rest = args.slice(1)
        const [id, file] = rest.length >= 3 ? [rest[1], rest[2]] : [rest[0], rest[1]]
        if (!id || !file) throw new Error('用法：boardlab module change [<市场>] <模块> <设置文件|->')
        const raw = file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8')
        let settings: unknown
        try { settings = JSON.parse(raw) } catch (error) { throw new Error(`设置要是一个 JSON 对象：${(error as Error).message}`) }
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('设置要是一个 JSON 对象')
        const path = configPath(stateDir, flag('config'))
        const config = readConfig(path, available)
        config.modules = { ...config.modules, [id]: settings as Record<string, unknown> }
        writeConfig(path, config)
        return out({ module: id, settings, config: path }, () => console.log(`写好了 ${path} 里 ${id} 的设置；重启 boardd 生效`))
      }
      if (action === 'install' || action === 'uninstall') {
        const id = args[1]
        if (!id) throw new Error(`用法：boardlab module ${action} <模块>`)
        const markets = marketsOf(stateDir)
        const known = descriptions(markets, plugins)
        // A module the distribution brings is not a market's to add or take away: boardd refuses such a configuration
        // at start, so this refuses before writing one.
        if (available.includes(id)) throw new Error(`${id} 随 boardlab 提供，不是市场里的模块：装不了也卸不掉`)
        if (action === 'install') {
          const offering = markets.filter(market => market.modules.some(module => module.id === id))
          if (!offering.length) throw new Error(`没有哪个市场提供 ${id}：boardlab module search ${id} 找找`)
          // Two markets offering one id is a boardd that will not start (it cannot tell which copy to run): refuse now,
          // with their names, rather than write a configuration the next start dies on.
          if (offering.length > 1) throw new Error(`${id} 有几个市场都提供：${offering.map(market => market.id).join('、')}（留一个市场再装）`)
        }
        const path = configPath(stateDir, flag('config'))
        const config = readConfig(path, available)
        if (action === 'install' && id in config.modules) throw new Error(`${id} 已经装着了：boardlab module list 看它跑没跑`)
        if (action === 'uninstall' && !(id in config.modules)) throw new Error(`${id} 没有装在 ${path} 里`)
        const modules = { ...config.modules }
        const notes: string[] = []
        if (action === 'install') {
          modules[id] = {}
          // What it takes has to be loaded too — modules by id (`requires`, the manifest's copy of what its code says)
          // and services by name (`inject`) — so say what is still missing rather than let boardd start it pending.
          const have = answered(modules, known)
          const missing = [...(known.get(id)?.requires ?? []).filter(other => !(other in modules)), ...(known.get(id)?.inject ?? []).filter(name => !have.has(name))]
          if (missing.length) notes.push(`它要的 ${missing.join('、')} 还没有装上：启动后它会等着或起不来`)
        } else {
          delete modules[id]
          // Whoever took the service this module answered will be left waiting: say who, before they find out at start.
          const gone = provides(id, known)
          const waiting = Object.keys(modules).filter(other => other !== id && (known.get(other)?.inject ?? []).some(name => gone.has(name)))
          // A module that names it among `requires` waits for the module itself, whether or not it takes a service.
          const needing = Object.keys(modules).filter(other => other !== id && (known.get(other)?.requires ?? []).includes(id))
          if (waiting.length) notes.push(`${waiting.join('、')} 要它提供的服务：卸掉后那几个会等着或起不来`)
          if (needing.length) notes.push(`${needing.join('、')} 要它这个模块：卸掉后那几个会等着或起不来`)
        }
        writeConfig(path, { ...config, modules })
        const note = notes.length ? `。注意：${notes.join('；')}` : ''
        return out({ [action === 'install' ? 'installed' : 'removed']: id, config: path, notes }, () => console.log(
          action === 'install' ? `装了 ${id}：写进了 ${path}。重启 boardd（或者用页面上的「重新加载」）后生效${note}`
            : `从 ${path} 里拿掉了 ${id}：它的设置也一起删了，代码还在市场里。重启 boardd 后生效${note}`))
      }
      const words = action === 'list' ? args.slice(1) : []
      const tag = flag('tag')
      const found = plugins.filter(plugin => (!tag || plugin.tags.includes(tag)) && (!words.length || words.every(word => `${plugin.id} ${plugin.title} ${plugin.about} ${plugin.tags.join(' ')}`.toLowerCase().includes(word.toLowerCase()))))
      return out(found, () => {
        if (!plugins.length) return console.log('boardd 没有装任何模块')
        if (!found.length) return console.log(`没有符合的模块（装了 ${plugins.length} 个）`)
        const STATUS: Record<string, string> = { active: '在跑', pending: '等着', failed: '起不来', stopped: '停了' }
        for (const plugin of found) {
          console.log(`${plugin.id}  ${plugin.title}  ${STATUS[plugin.status] ?? plugin.status}${plugin.why ? `：${plugin.why}` : ''}`)
          if (plugin.about) console.log(`  ${plugin.about}`)
          const edges = [plugin.inject.length ? `要 ${plugin.inject.join('、')}` : '', plugin.provide.length ? `给 ${plugin.provide.join('、')}` : '', plugin.tags.length ? `标签 ${plugin.tags.join('、')}` : ''].filter(Boolean).join('；')
          if (edges) console.log(`  ${edges}`)
        }
      })
    },
  },
]

export const moduleCommands: CommandGroup = {
  id: 'module', title: '模块与模块市场', summary: '装了哪些模块、它们要什么给什么，以及从哪里（模块市场）装更多',
  commands,
}
