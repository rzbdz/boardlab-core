/**
 * `boardlab module install` / `uninstall` / `change`: what a market's own page does to boardd's configuration, done
 * from a terminal. The file belongs to boardd and is often hand-written, so every change here touches only `modules`
 * and leaves the rest — timings, a module's own settings — exactly as it was; a file that is not one is refused, never
 * rewritten. A machine with no configuration has every module (boardd's own rule), so writing one install over it must
 * keep the rest, and an id two markets offer is refused rather than written into a configuration the next start dies on.
 * Installing a module from a market writes the next start's configuration: boardd need not be running.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moduleCommands } from '../src/cli/commands/modules.ts'
import type { CommandContext } from '../src/cli/command.ts'
import { writeRecords, syncMarket } from '../src/server/markets.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'boardlab-module-config-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd, encoding: 'utf8' }).trim()

/** A market with the modules `ids` offers, cloned into `dir` the way `boardlab market add` leaves one. */
async function withMarket(ids: Array<string | { id: string, requires?: string[], inject?: string[], provide?: string[] }>, market = 'pub'): Promise<string> {
  const source = join(dir, `market-${market}-src`)
  mkdirSync(source, { recursive: true })
  git(source, 'init', '-q', '-b', 'main')
  const named = ids.map(item => typeof item === 'string' ? { id: item } : item)
  writeFileSync(join(source, 'market.json'), JSON.stringify({ modules: named.map(({ id, requires, inject, provide }) => ({ id, title: id, ...(requires ? { requires } : {}), ...(inject ? { inject } : {}), ...(provide ? { provide } : {}) })) }))
  for (const { id } of named) {
    mkdirSync(join(source, id), { recursive: true })
    writeFileSync(join(source, id, 'module.js'), `export default { id: ${JSON.stringify(id)}, title: ${JSON.stringify(id)}, setup: () => ({}) }\n`)
  }
  git(source, 'add', '-A'); git(source, 'commit', '-q', '-m', 'market')
  const synced = await syncMarket(dir, market, { url: source })
  const { records } = await import('../src/server/markets.ts').then(module => ({ records: module.readRecords(dir).records }))
  writeRecords(dir, [...records, { id: market, url: source, branch: null, commit: synced.commit }])
  return source
}

/** Run `boardlab module …` the way the CLI does, with no boardd reachable and this distribution's modules as its catalog. */
async function run(args: string[], flags: Map<string, string | true> = new Map(), options: { catalog?: string[], plugins?: unknown[] } = {}) {
  const command = moduleCommands.commands.find(item => item.name === 'module')!
  const values: unknown[] = []
  const lines: string[] = []
  const log = console.log
  console.log = (line: string) => lines.push(line)
  try {
    await command.run({
      args, argv: args, flags, flag: (name: string) => flags.get(name) as string | undefined, json: false,
      out: (value: unknown, text: () => void) => { values.push(value); text() },
      stateDir: dir,
      catalog: (options.catalog ?? []).map(id => ({ id })),
      client: { state: async () => ({ plugins: options.plugins ?? [] }) } as never,
      holder: 'user:a', remote: false, target: () => ({ board: 'x', die: undefined }), token: () => null, keepToken: () => {},
    } as unknown as CommandContext)
  } finally { console.log = log }
  return { value: values[0] as Record<string, unknown>, lines }
}

const configFile = () => join(dir, 'boardd.json')
const config = () => JSON.parse(readFileSync(configFile(), 'utf8')) as Record<string, unknown>
const write = (value: unknown) => writeFileSync(configFile(), `${JSON.stringify(value, null, 2)}\n`)

describe('boardlab module install and uninstall', () => {
  it('installs a module a market offers, and keeps every other key of boardd\'s configuration', async () => {
    await withMarket(['home-assistant', 'clients'])
    write({ modules: { local: { slots: [] } }, timing: { syncMs: 5000 }, note: 'hand-written' })
    const { value, lines } = await run(['install', 'home-assistant'])
    expect(value).toMatchObject({ installed: 'home-assistant', config: configFile() })
    expect(config()).toEqual({ modules: { local: { slots: [] }, 'home-assistant': {} }, timing: { syncMs: 5000 }, note: 'hand-written' })
    expect(lines.join('\n')).toMatch(/重启 boardd/)
  })

  it('takes a module out, settings and all, and says so', async () => {
    await withMarket(['home-assistant'])
    write({ modules: { local: {}, 'home-assistant': { instance: 'ha' } } })
    const { value, lines } = await run(['uninstall', 'home-assistant'])
    expect(value).toMatchObject({ removed: 'home-assistant' })
    expect(config()).toEqual({ modules: { local: {} } })
    expect(lines.join('\n')).toMatch(/设置也一起删了/)
    expect(lines.join('\n')).toMatch(/代码还在市场里/)
  })

  it('keeps the distribution\'s modules when boardd has no configuration yet', async () => {
    // No file is boardd's own form for "every module the distribution has": an install that wrote only itself would
    // leave the next start with no boards and no console.
    await withMarket(['clients'])
    expect(existsSync(configFile())).toBe(false)
    await run(['install', 'clients'], new Map(), { catalog: ['system', 'local', 'boardctrl'] })
    expect(config()).toEqual({ modules: { system: {}, local: {}, boardctrl: {}, clients: {} } })
  })

  it('reads a file that is a list of ids as those modules, and one that names none as every module of the distribution', async () => {
    // Both are boardd's own forms: a list is "these, with their defaults", and no `modules` at all is everything this
    // distribution brings. A file in either form keeps saying what it said after an install.
    await withMarket(['clients'])
    write({ modules: ['local'] })
    await run(['install', 'clients'], new Map(), { catalog: ['system', 'local'] })
    expect(config()).toEqual({ modules: { local: {}, clients: {} } })
    write({ timing: { syncMs: 5000 } })
    await run(['install', 'clients'], new Map(), { catalog: ['system', 'local'] })
    expect(config()).toEqual({ modules: { system: {}, local: {}, clients: {} }, timing: { syncMs: 5000 } })
  })

  it('refuses a module no market offers, one already installed, and one that is not installed', async () => {
    await withMarket(['clients'])
    write({ modules: { clients: {} } })
    await expect(run(['install', 'nothing-here'])).rejects.toThrow(/没有哪个市场提供 nothing-here/)
    await expect(run(['install', 'clients'])).rejects.toThrow(/已经装着了/)
    await expect(run(['uninstall', 'home-assistant'])).rejects.toThrow(/没有装在/)
    await expect(run(['install'])).rejects.toThrow(/用法/)
    // None of the refusals touched the file.
    expect(config()).toEqual({ modules: { clients: {} } })
  })

  it('refuses a module the distribution itself brings, and one two markets offer', async () => {
    // Both would be a boardd that does not come up: a market copy of a built-in id and an id two markets answer for are
    // refused at start, so the file must not be written with either.
    await withMarket([{ id: 'local' }], 'site')
    await withMarket([{ id: 'nexus-images' }], 'pub')
    await withMarket([{ id: 'nexus-images' }], 'vendor')
    write({ modules: {} })
    await expect(run(['install', 'local'], new Map(), { catalog: ['local'] })).rejects.toThrow(/随 boardlab 提供/)
    const twice = run(['install', 'nexus-images']).then(() => null, (error: Error) => error)
    expect((await twice)?.message).toMatch(/有几个市场都提供：.*pub.*vendor|有几个市场都提供：.*vendor.*pub/)
    expect(config()).toEqual({ modules: {} })
  })

  it('says when a module needs another module that is not installed, and who needs one being uninstalled', async () => {
    // A module whose code says `requires: ['local']` says so in its manifest too (an install reads the manifest and
    // never runs its code): installed alone, it would be written as if installed and only wait at the next start.
    await withMarket([{ id: 'slot-driver', requires: ['local'] }, { id: 'local' }])
    write({ modules: {} })
    const alone = await run(['install', 'slot-driver'])
    expect(alone.value.notes).toEqual([expect.stringMatching(/local/)])
    expect(alone.lines.join('\n')).toMatch(/注意：它要的 local 还没有装上/)
    await run(['install', 'local'])
    const removed = await run(['uninstall', 'local'])
    expect(removed.value.notes).toEqual([expect.stringMatching(/slot-driver/)])
    expect(removed.lines.join('\n')).toMatch(/注意：slot-driver 要它这个模块/)
  })

  it('says what a module needs is still missing, and who would be left waiting by an uninstall', async () => {
    await withMarket([{ id: 'alerts', provide: ['alerts-feed'] }, { id: 'console-watch', inject: ['alerts-feed'] }])
    write({ modules: {} })
    const installed = await run(['install', 'console-watch'])
    expect(installed.value.notes).toEqual([expect.stringMatching(/alerts-feed/)])
    expect(installed.lines.join('\n')).toMatch(/注意：它要的 alerts-feed/)
    await run(['install', 'alerts'])
    const removed = await run(['uninstall', 'alerts'])
    expect(removed.value.notes).toEqual([expect.stringMatching(/console-watch/)])
    expect(removed.lines.join('\n')).toMatch(/注意：console-watch 要它提供的服务/)
  })

  it('refuses a configuration it cannot read as boardd\'s, rather than overwriting it', async () => {
    await withMarket(['clients'])
    for (const body of ['{ not json', '[]', '{"modules": null}', '{"modules": ["local", 3]}']) {
      writeFileSync(configFile(), body)
      await expect(run(['install', 'clients'])).rejects.toThrow(/读不了|不像是 boardd 的配置|modules/)
      expect(readFileSync(configFile(), 'utf8')).toBe(body)
    }
  })

  it('changes only the named module\'s settings with `module change`, in either spelling', async () => {
    write({ modules: { local: { slots: ['a'] } }, timing: { scan: { rounds: 2 } } })
    const settings = join(dir, 'settings.json')
    writeFileSync(settings, JSON.stringify({ instance: 'ha' }))
    // The older spelling still names a market; the market does not decide where the settings go, so both write the same.
    await run(['change', 'pub', 'home-assistant', settings])
    expect(config()).toEqual({ modules: { local: { slots: ['a'] }, 'home-assistant': { instance: 'ha' } }, timing: { scan: { rounds: 2 } } })
    writeFileSync(settings, JSON.stringify({ instance: 'ha2' }))
    await run(['change', 'home-assistant', settings])
    expect(config()).toMatchObject({ modules: { 'home-assistant': { instance: 'ha2' } } })
  })

  it('takes the configuration the flag names, not the default file', async () => {
    await withMarket(['clients'])
    const other = join(dir, 'site.json')
    writeFileSync(other, JSON.stringify({ modules: { local: {} } }))
    await run(['install', 'clients'], new Map<string, string | true>([['config', other]]))
    expect(JSON.parse(readFileSync(other, 'utf8'))).toEqual({ modules: { local: {}, clients: {} } })
    expect(existsSync(configFile())).toBe(false)
  })

  it('writes where boardd would read, when the environment names the file and no flag does', async () => {
    // boardd started with `BOARDLAB_CONFIG` reads that file, not the state directory's: a change written beside it
    // would be a change the next start never sees.
    await withMarket(['clients'])
    const site = join(dir, 'site.json')
    writeFileSync(site, JSON.stringify({ modules: { local: {} } }))
    const previous = process.env.BOARDLAB_CONFIG
    process.env.BOARDLAB_CONFIG = site
    try {
      await run(['install', 'clients'])
    } finally {
      if (previous === undefined) delete process.env.BOARDLAB_CONFIG
      else process.env.BOARDLAB_CONFIG = previous
    }
    expect(JSON.parse(readFileSync(site, 'utf8'))).toEqual({ modules: { local: {}, clients: {} } })
    expect(existsSync(configFile())).toBe(false)
  })
})
