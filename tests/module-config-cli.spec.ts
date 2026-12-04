/**
 * `boardlab module install` / `uninstall` / `change`: what a market's own page does to boardd's configuration, done
 * from a terminal. The file belongs to boardd and is often hand-written, so every change here touches only `modules`
 * and leaves the rest — timings, a module's own settings — exactly as it was; a file that is not one is refused, never
 * rewritten. Installing a module from a market borrows the next start's configuration only: boardd is not running here.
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
async function withMarket(ids: string[]): Promise<string> {
  const source = join(dir, 'market-src')
  mkdirSync(source, { recursive: true })
  git(source, 'init', '-q', '-b', 'main')
  writeFileSync(join(source, 'market.json'), JSON.stringify({ modules: ids.map(id => ({ id, title: id })) }))
  for (const id of ids) {
    mkdirSync(join(source, id), { recursive: true })
    writeFileSync(join(source, id, 'module.js'), `export default { id: ${JSON.stringify(id)}, title: ${JSON.stringify(id)}, setup: () => ({}) }\n`)
  }
  git(source, 'add', '-A'); git(source, 'commit', '-q', '-m', 'market')
  const synced = await syncMarket(dir, 'pub', { url: source })
  writeRecords(dir, [{ id: 'pub', url: source, branch: null, commit: synced.commit }])
  return source
}

/** Run `boardlab module …` the way the CLI does: no boardd reachable, the command's own JSON plus its printed lines. */
async function run(args: string[], flags: Map<string, string | true> = new Map()) {
  const command = moduleCommands.commands.find(item => item.name === 'module')!
  const values: unknown[] = []
  const lines: string[] = []
  const log = console.log
  console.log = (line: string) => lines.push(line)
  try {
    await command.run({
      args, argv: args, flags, flag: (name: string) => flags.get(name) as string | undefined, json: false,
      out: (value: unknown, text: () => void) => { values.push(value); text() },
      stateDir: dir, catalog: [], client: { state: async () => ({ plugins: [] }) } as never,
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

  it('takes a module out, and says the code and settings stay in the market', async () => {
    await withMarket(['home-assistant'])
    write({ modules: { local: {}, 'home-assistant': { instance: 'ha' } } })
    const { value, lines } = await run(['uninstall', 'home-assistant'])
    expect(value).toMatchObject({ removed: 'home-assistant' })
    expect(config()).toEqual({ modules: { local: {} } })
    expect(lines.join('\n')).toMatch(/代码和设置还在市场里/)
  })

  it('starts a new file when boardd has no configuration yet, and a module with no settings', async () => {
    await withMarket(['clients'])
    expect(existsSync(configFile())).toBe(false)
    await run(['install', 'clients'])
    expect(config()).toEqual({ modules: { clients: {} } })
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

  it('refuses a configuration it cannot read as boardd\'s, rather than overwriting it', async () => {
    await withMarket(['clients'])
    for (const body of ['{ not json', '[]', '{"modules": ["local", "clients"]}', '{"modules": null}']) {
      writeFileSync(configFile(), body)
      await expect(run(['install', 'clients'])).rejects.toThrow(/读不了|不像是 boardd 的配置|modules/)
      expect(readFileSync(configFile(), 'utf8')).toBe(body)
    }
  })

  it('changes only the named module\'s settings with `module change`, and installs no one else', async () => {
    write({ modules: { local: { slots: ['a'] } }, timing: { scan: { rounds: 2 } } })
    const settings = join(dir, 'settings.json')
    writeFileSync(settings, JSON.stringify({ instance: 'ha' }))
    await run(['change', 'pub', 'home-assistant', settings])
    expect(config()).toEqual({ modules: { local: { slots: ['a'] }, 'home-assistant': { instance: 'ha' } }, timing: { scan: { rounds: 2 } } })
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
