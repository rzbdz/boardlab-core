/** Watched consoles: a backend that cannot open them is not asked again in a tight loop, and viewers are told why. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/core/db.ts'
import { BoardLab } from '../src/core/lab.ts'
import type { Backend } from '../src/core/backend.ts'
import type { ConsoleSession } from '../src/core/console.ts'
import { serve } from '../src/server/http.ts'
import { consoleEndText } from '../src/cli/console.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'boardlab-consoles-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** A backend whose console opens only when `working`, and whose open sessions can be closed by the test. */
class Flaky implements Backend {
  kind = 'flaky'
  working = false
  opens = 0
  closers: Array<(reason: string) => void> = []
  relay: Backend['relay'] = { reset: async () => {}, enterDownload: async () => {} }
  download: Backend['download'] = { stage: async () => '', present: async () => false }
  /** The test writes output into the console, through the session the watch opened. */
  say(data: string) { this.writers.forEach(fn => fn(Buffer.from(data, 'utf8'))) }
  private readonly writers: Array<(data: Buffer) => void> = []
  serial: Backend['serial'] = {
    open: async () => {
      this.opens++
      if (!this.working) throw new Error('serial adapter unplugged')
      const closes: Array<(reason: string) => void> = []
      this.closers.push(reason => closes.forEach(fn => fn(reason)))
      const outputs = new Set<(data: Buffer) => void>()
      this.writers.push(data => outputs.forEach(fn => fn(data)))
      const session: ConsoleSession = {
        hello: { alias: 'b', device: null, baud: 115200, transport: 'test' }, history: ['boot'],
        send: () => {}, onOutput: fn => { outputs.add(fn); return () => outputs.delete(fn) }, onClose: fn => { closes.push(fn) }, close: () => {},
      }
      return session
    },
  }
}

function lab(now: () => number) {
  const backend = new Flaky()
  const svc = new BoardLab({
    db: openDatabase(join(dir, 'lab.sqlite')), now, sleep: async () => {},
    consoleTiming: { openRetryMs: 1_000, openRetryMaxMs: 8_000 },
    modules: [{ id: 'flaky', title: 'flaky', setup: core => core.backends.register('local', backend, { configurable: false, isDefault: true }) }],
  })
  svc.boards.add('user:alice', { name: 'b', slot: 1, chips: [{ serialPath: '/dev/ttyUSB1', alias: 'b' }] })
  return { svc, backend }
}

describe('watched consoles', () => {
  it('back off opening a console whose backend fails, telling every viewer the last error meanwhile', async () => {
    let clock = 1_000_000
    const { svc, backend } = lab(() => clock)
    await expect(svc.consoles.open('b')).rejects.toThrow('serial adapter unplugged')
    expect(backend.opens).toBe(1)
    // Viewers retrying at once all get the error without another backend open.
    // The message is the backend's own, the same each time: the wait is reported apart from it, never in it.
    for (let i = 0; i < 5; i++) await expect(svc.consoles.open('b')).rejects.toMatchObject({ message: 'serial adapter unplugged' })
    expect(backend.opens).toBe(1)
    expect(svc.consoles.reap().failing).toEqual([{ console: 'b.die0', error: 'serial adapter unplugged', failures: 1, retryInMs: 1_000 }])
    clock += 1_000
    await expect(svc.consoles.open('b')).rejects.toThrow('serial adapter unplugged')
    expect(backend.opens).toBe(2)
    // Each failure doubles the wait, up to the cap.
    clock += 1_999
    await expect(svc.consoles.open('b')).rejects.toMatchObject({ message: 'serial adapter unplugged' })
    expect(backend.opens).toBe(2)
    clock += 1
    backend.working = true
    const session = await svc.consoles.open('b')
    expect(backend.opens).toBe(3)
    expect(session.history).toEqual(['boot'])
    session.close()
  })

  it('count a session that closes right after it opened as a failed open', async () => {
    let clock = 1_000_000
    const { svc, backend } = lab(() => clock)
    backend.working = true
    const session = await svc.consoles.open('b')
    const reasons: string[] = []
    session.onClose(reason => reasons.push(reason))
    backend.closers[0]!('pipe ended')
    expect(reasons).toEqual(['pipe ended'])
    await expect(svc.consoles.open('b')).rejects.toMatchObject({ message: 'pipe ended' })
    expect(backend.opens).toBe(1)
    clock += 1_000
    await svc.consoles.open('b')
    expect(backend.opens).toBe(2)
  })

  it('tell an event-stream viewer why the console did not open, and every viewer when boardd stops', async () => {
    const { svc, backend } = lab(Date.now)
    const port = 44000 + Math.floor(Math.random() * 1000)
    const running = await serve(svc, { port, socketPath: join(dir, 'c.sock'), uiDir: null })
    try {
      const failed = await fetch(`http://127.0.0.1:${port}/api/console?board=b`, { headers: { Accept: 'text/event-stream' } })
      expect(failed.status).toBe(200)
      // Unbuffered through a proxy: a buffered stream would hold back the pings that show it is alive.
      expect(failed.headers.get('x-accel-buffering')).toBe('no')
      expect(failed.headers.get('cache-control')).toMatch(/no-cache/)
      expect(failed.headers.get('cache-control')).toMatch(/no-transform/)
      expect(await failed.text()).toContain('event: closed\ndata: "serial adapter unplugged"')
      // A plain request still gets an error reply.
      expect((await fetch(`http://127.0.0.1:${port}/api/console?board=b`)).status).toBe(502)

      await new Promise(resolve => setTimeout(resolve, 1_100))
      backend.working = true
      const live = await fetch(`http://127.0.0.1:${port}/api/console?board=b`, { headers: { Accept: 'text/event-stream' } })
      const reader = live.body!.getReader()
      let text = ''
      while (!text.includes('event: history')) text += new TextDecoder().decode((await reader.read()).value)
      expect(text).toContain(`event: hello\ndata: ${JSON.stringify({ boot: svc.kernel.boot, stamp: null })}`)
      svc.consoles.shutdown('服务重启')
      for (;;) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value) }
      expect(text).toContain('event: restart\ndata: {"reason":"服务重启"}')
    } finally { await running.close() }
  })
})

describe('resuming a console by byte offset', () => {
  it('hands a viewer exactly the bytes after its place, even when the same line is printed twice', async () => {
    const { svc, backend } = lab(Date.now)
    backend.working = true
    const session = await svc.consoles.open('b')
    // What the page was given: the history, ending where the watch is.
    expect(session.place.at).toBe(Buffer.byteLength('boot\n', 'utf8'))
    expect(session.from(null).lines).toEqual(['boot'])
    backend.say('line one\n')
    const first = session.from(null)
    expect(first.lines).toEqual(['boot', 'line one'])
    expect(first.place.at).toBe(Buffer.byteLength('boot\nline one\n', 'utf8'))
    // The same line printed twice: a page resuming from after the first one is not handed that copy again.
    backend.say('same\nsame\n')
    expect(session.from({ epoch: first.place.epoch, at: first.place.at + 'same\n'.length }).lines).toEqual(['same'])
    // Nothing since the newest output: nothing to hand over, and no loss.
    const end = session.from(null).place
    expect(session.from({ epoch: end.epoch, at: end.at })).toEqual({ lines: [], place: end, lost: null })
    session.close()
  })

  it('says about how much a console that printed more than it keeps could not fill in', async () => {
    const { svc, backend } = lab(Date.now)
    backend.working = true
    const session = await svc.consoles.open('b')
    const epoch = session.place.epoch
    // A watch that keeps little: what it printed is soon older than what it holds (the default keeps 8 MB).
    const many = `${'x'.repeat(1000)}\n`
    for (let i = 0; i < 9000; i++) backend.say(many)
    const lost = session.from({ epoch, at: 0 })
    expect(lost.lost).toBeGreaterThan(0)
    expect(lost.lines.length).toBeGreaterThan(0)
    // Where the answer leaves the page: the newest output, not the place it asked from.
    expect(lost.place).toEqual(session.from(null).place)
    session.close()
  })

  it('resumes the event stream from a place: the history is only what came after it', async () => {
    const { svc, backend } = lab(Date.now)
    backend.working = true
    const port = 44000 + Math.floor(Math.random() * 1000)
    const running = await serve(svc, { port, socketPath: join(dir, 'p.sock'), uiDir: null })
    try {
      const first = await fetch(`http://127.0.0.1:${port}/api/console?board=b`, { headers: { Accept: 'text/event-stream' } })
      const reader = first.body!.getReader()
      let text = ''
      while (!text.includes('event: place')) text += new TextDecoder().decode((await reader.read()).value)
      const place = JSON.parse(/event: place\ndata: (.*)\n\n/.exec(text)![1]!)
      // What the first connection was given, byte for byte.
      expect(place.epoch).toMatch(/^[0-9a-z]+$/)
      expect(place.at).toBe(Buffer.byteLength('boot\n', 'utf8'))
      await reader.cancel()
      backend.say('during the drop\n')
      const second = await fetch(`http://127.0.0.1:${port}/api/console?board=b&since=${place.epoch}:${place.at}`, { headers: { Accept: 'text/event-stream' } })
      const again = second.body!.getReader()
      text = ''
      while (!text.includes('event: place')) text += new TextDecoder().decode((await again.read()).value)
      // Only what came while the page was away — the history it was given is not repeated.
      expect(text).toContain('event: history\ndata: ["during the drop"]')
      expect(text).not.toContain('event: history\ndata: ["boot"')
      const moved = JSON.parse(/event: place\ndata: (.*)\n\n/.exec(text)![1]!)
      expect(moved).toEqual({ epoch: place.epoch, at: Buffer.byteLength('boot\nduring the drop\n', 'utf8'), lost: null })
      await again.cancel()
      // A place of another watch is not guessed at: the oldest output the watch has, and how much is missing.
      const other = await fetch(`http://127.0.0.1:${port}/api/console?board=b&since=zz9:5`, { headers: { Accept: 'text/event-stream' } })
      const third = other.body!.getReader()
      text = ''
      while (!text.includes('event: place')) text += new TextDecoder().decode((await third.read()).value)
      expect(text).toContain('event: history\ndata: ["boot","during the drop"]')
      // Its place is the watch's own; nothing newer is missing, so nothing is said to be lost.
      expect((JSON.parse(/event: place\ndata: (.*)\n\n/.exec(text)![1]!) as { lost: number }).lost ?? 0).toBe(0)
      await third.cancel()
    } finally { await running.close() }
  })
})

describe('the CLI\'s console', () => {
  it('says why the stream ended in the page\'s words: 串口断开 once live, 串口打不开 when it never came up, 服务重启', () => {
    expect(consoleEndText('closed', 'serial-mux b 丢了串口', true)).toBe('[串口断开：serial-mux b 丢了串口]')
    expect(consoleEndText('closed', 'no such device', false)).toBe('[串口打不开：no such device]')
    expect(consoleEndText('restart', { reason: '服务重启' }, true)).toBe('[服务重启]')
  })
})
