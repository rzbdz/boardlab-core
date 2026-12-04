/**
 * `boardlab version`: what this CLI is, what the boardd it reaches is, and whether those are the same release. A CLI
 * and a boardd one release apart behave differently from their shared help; this command is where a person (or an
 * agent on another machine) finds that out before a command surprises them.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { presentRelease, setupCommands } from '../src/cli/commands/setup.ts'
import type { CommandContext } from '../src/cli/command.ts'
import { API_VERSION } from '../src/shared/types.ts'

const command = () => setupCommands.commands.find(item => item.name === 'version')!

/** Run `version` against a boardd answering `answer` (or failing), returning its JSON and its printed lines. */
async function run(mine: { version: string, revision: string }, answers: { system?: unknown, api?: unknown }) {
  presentRelease(() => mine)
  const values: unknown[] = []
  const lines: string[] = []
  const client = {
    call: async (_method: string, path: string) => {
      if (path === '/api/system/version') {
        if (answers.system === undefined) throw new Error('connect ECONNREFUSED')
        return answers.system
      }
      if (path === '/api/version') {
        if (answers.api === undefined) throw new Error('not found')
        return answers.api
      }
      throw new Error(`unexpected ${path}`)
    },
  }
  const log = console.log
  console.log = (line: string) => lines.push(line)
  try {
    await command().run({ client, out: (value: unknown, text: () => void) => { values.push(value); text() } } as unknown as CommandContext)
  } finally { console.log = log }
  return { value: values[0] as Record<string, unknown>, lines }
}

afterEach(() => { presentRelease(() => ({ version: 'dev', revision: 'dev' })) })

describe('boardlab version', () => {
  it('says when the CLI and the boardd are not the same release', async () => {
    const mine = { version: '0.5.3', revision: 'abc1234' }
    const same = await run(mine, { system: { version: '0.5.3', revision: 'abc1234', newer: false, latest: null } })
    expect(same.value.differs).toBe(false)
    expect(same.lines.join('\n')).not.toContain('不是同一个版本')
    // A different number, or the same number built from another commit (an RC cut from the commit already served).
    const older = await run(mine, { system: { version: '0.5.2', revision: 'abc1234', newer: true, latest: { version: '0.5.3' } } })
    expect(older.value.differs).toBe(true)
    expect(older.lines.join('\n')).toContain('不是同一个版本')
    expect(older.lines.join('\n')).toContain('boardlab update')
    const rebuilt = await run(mine, { system: { version: '0.5.3', revision: 'def5678', newer: false, latest: null } })
    expect(rebuilt.value.differs).toBe(true)
  })

  it('reads a short revision and the full one for it as the same commit, not a rebuilt release', async () => {
    // A client install names the release by `git rev-parse --short`; a boardd's release carries the full revision. An
    // RC installed on this machine beside the boardd it was cut for must not report itself as a mismatch.
    const same = await run({ version: '0.5.4rc1', revision: '44ab8c7' }, { system: { version: '0.5.4rc1', revision: '44ab8c716d9ccd9b4bae037691f75666ed7ba719', newer: false, latest: null } })
    expect(same.value.differs).toBe(false)
    expect(same.lines.join('\n')).not.toContain('不是同一个版本')
    // A different commit still is one, however short the name is.
    const other = await run({ version: '0.5.4rc1', revision: '7b1ce1a' }, { system: { version: '0.5.4rc1', revision: '44ab8c716d9ccd9b4bae037691f75666ed7ba719', newer: false, latest: null } })
    expect(other.value.differs).toBe(true)
  })

  it('does not call a boardd that cannot say its version (an older one without the system module) a mismatch', async () => {
    const { value, lines } = await run({ version: '0.5.3', revision: 'abc1234' }, { system: undefined })
    expect(value.differs).toBe(false)
    expect(value.error).toBeTruthy()
    expect(lines.join('\n')).toContain('连不上')
    expect(lines.join('\n')).not.toContain('不是同一个版本')
  })

  it('falls back to the gateway\'s own /api/version when the system module is not there to answer', async () => {
    // A boardd from before the system module still serves `/api/version` (the HTTP gateway's own, not a module's): the
    // comparison must use it rather than go quiet, or a CLI of another release would never learn it is one.
    const older = await run({ version: '0.5.3', revision: 'abc1234' }, { system: undefined, api: { version: '0.5.2', revision: 'def5678', api: API_VERSION } })
    expect(older.value.differs).toBe(true)
    expect(older.lines.join('\n')).toContain('boardd   0.5.2（def5678）')
    expect(older.lines.join('\n')).toContain('不是同一个版本')
    // The same release answer on both paths is not a mismatch, and the gateway's answer is what is printed.
    const same = await run({ version: '0.5.3', revision: 'abc1234' }, { system: undefined, api: { version: '0.5.3', revision: 'abc1234', api: API_VERSION } })
    expect(same.value.differs).toBe(false)
    expect(same.lines.join('\n')).toContain('boardd   0.5.3（abc1234）')
  })

  it('still names a different API version, which is what makes two releases unable to work together', async () => {
    const { lines } = await run({ version: '0.5.3', revision: 'abc1234' }, { system: { version: '0.5.3', revision: 'abc1234' }, api: { version: '0.5.3', revision: 'abc1234', api: API_VERSION + 1 } })
    expect(lines.join('\n')).toContain(`这个 CLI 用 API ${API_VERSION}`)
  })
})

describe('boardlab status', () => {
  /** Run `status` against a boardd answering `answers`, with no boards: only its release line is under test. */
  async function status(mine: { version: string, revision: string }, answers: { system?: unknown, api?: unknown }) {
    presentRelease(() => mine)
    const values: unknown[] = []
    const lines: string[] = []
    const client = {
      transport: { label: 'ssh://boardlab@lab.example' },
      state: async () => ({ boards: [], labs: [] }),
      call: async (_method: string, path: string) => {
        if (path === '/api/system/version' && answers.system !== undefined) return answers.system
        if (path === '/api/version' && answers.api !== undefined) return answers.api
        throw new Error(`connect ECONNREFUSED ${path}`)
      },
    }
    const log = console.log
    console.log = (line: string) => lines.push(line)
    try {
      await setupCommands.commands.find(item => item.name === 'status')!.run({ client, holder: 'user:a', remote: true, out: (value: unknown, text: () => void) => { values.push(value); text() } } as unknown as CommandContext)
    } finally { console.log = log }
    return { value: values[0] as Record<string, unknown>, lines }
  }

  it('says whether this CLI and the boardd are one release, as `version` does', async () => {
    // An RC is tried on one machine against a boardd on another: a status line that prints both numbers but never
    // compares them leaves the reader to do it. A short revision is the same commit as the whole one.
    const same = await status({ version: '0.5.5rc1', revision: '4968792' }, { system: { version: '0.5.5rc1', revision: '49687920252692f2ed00ad2fa01f0c2ed4d6464d', newer: false, latest: null } })
    expect(same.lines.join('\n')).toContain('0.5.5rc1（49687920252692f2ed00ad2fa01f0c2ed4d6464d）')
    expect(same.lines.join('\n')).not.toContain('不是同一个版本')
    expect(same.value.differs).toBe(false)
    const other = await status({ version: '0.5.5rc1', revision: '4968792' }, { system: { version: '0.5.4', revision: '13fc973df434559e13209265c5feac9fdd69590d', newer: false, latest: null } })
    expect(other.lines.join('\n')).toContain('不是同一个版本')
    expect(other.value.differs).toBe(true)
  })

  it('falls back to the gateway\'s /api/version when the boardd has no system module', async () => {
    const older = await status({ version: '0.5.5rc1', revision: '4968792' }, { api: { version: '0.5.2', revision: 'def5678', api: API_VERSION } })
    expect(older.lines.join('\n')).toContain('0.5.2（def5678）')
    expect(older.lines.join('\n')).toContain('不是同一个版本')
  })
})
