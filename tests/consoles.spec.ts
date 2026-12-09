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
import { consoleEndText, consoleStreamPrinter, createSseReader, stampText } from '../src/cli/console.ts'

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
      expect(text).toContain(`event: hello\ndata: ${JSON.stringify({ boot: svc.kernel.boot, stamp: null, times: false })}`)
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
    expect(session.from({ epoch: end.epoch, at: end.at })).toEqual({ lines: [], times: [], place: end, lost: null })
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

/** A moment as the CLI writes a stamped line: the host's clock to the millisecond, in this machine's zone. */
describe('a console line\'s receive time', () => {
  it('is the host\'s clock, taken as the line arrives, and survives a redraw that leaves no line', async () => {
    let clock = Date.UTC(2026, 11, 9, 12, 0, 0)
    const { svc, backend } = lab(() => clock)
    backend.working = true
    const session = await svc.consoles.open('b')
    // A line ticks the console's clock while the board's own clock (a kernel's monotonic one) stands still.
    clock += 1_000
    backend.say('before sleep\n')
    clock += 12_400
    backend.say('after wake\n')
    const tail = await svc.consoles.recent('b', undefined, { lines: 10 })
    // The backlog was taken in when the console started watching, at the clock it then read: the same moment for both.
    expect(tail.lines).toEqual(['boot', 'before sleep', 'after wake'])
    expect(tail.times[1]! - tail.times[0]!).toBe(1_000)
    expect(tail.times[2]! - tail.times[1]!).toBe(12_400)
    expect(tail.base).toBe(0)
    session.close()
  })

  it('keeps the lines a range of that time holds, and the line still being written', async () => {
    let clock = Date.UTC(2026, 11, 9, 12, 0, 0)
    const { svc, backend } = lab(() => clock)
    backend.working = true
    const session = await svc.consoles.open('b')
    backend.say('one\n')
    clock += 5_000
    backend.say('two\n')
    clock += 5_000
    backend.say('three')
    const early = await svc.consoles.recent('b', undefined, { lines: 0, since: clock - 6_000, until: clock - 1 })
    expect(early.lines).toEqual(['two'])
    // The unfinished line is timed by the write that left it: it is in the range it was read in.
    const all = await svc.consoles.recent('b', undefined, { lines: 0 })
    expect(all.lines).toEqual(['boot', 'one', 'two', 'three'])
    expect(all.total).toBe(4)
    session.close()
  })

  it('writes that time before each line it prints, and says a line it holds no time for as it is', async () => {
    expect(stampText(Date.UTC(2026, 11, 9, 4, 5, 6, 78))).toMatch(/^2026-12-09 \d\d:05:06\.078$/)
    // A fixed zone, so the stamp is the same wherever the test runs: the same instant, written in UTC.
    const before = process.env.TZ
    process.env.TZ = 'UTC'
    try { expect(stampText(Date.UTC(2026, 11, 9, 4, 5, 6, 78))).toBe('2026-12-09 04:05:06.078') } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before }
    // The console's own stream, as the socket delivers it: a backlog line with its time, then output pieces.
    const printed: string[] = []
    const printer = consoleStreamPrinter(text => printed.push(text), { eol: '\n', timestamps: true })
    const read = createSseReader((event, data) => printer.frame(event, JSON.parse(data)))
    // Cut into writes that do not line up with frames, as a socket cuts them: a frame split across two chunks is one frame.
    const frames = [
      `event: hello\ndata: {"boot":"1","stamp":null,"times":true}\n\n`,
      `event: history\ndata: ${JSON.stringify([{ line: 'boot', at: Date.UTC(2026, 11, 9, 4, 0, 0) }, { line: 'untimed', at: null }])}\n\n`,
      `event: output\ndata: ${JSON.stringify({ text: '\r50%\r', at: Date.UTC(2026, 11, 9, 4, 0, 1, 250) })}\n\n`,
      `event: output\ndata: ${JSON.stringify({ text: 'done\n', at: Date.UTC(2026, 11, 9, 4, 0, 2) })}\n\n`,
      `event: closed\ndata: "port gone"\n\n`,
    ].join('')
    for (const piece of [frames.slice(0, 7), frames.slice(7, 40), frames.slice(40)]) read(piece)
    const all = printed.join('')
    // A line with its time and two spaces before the board's own words, then the row a `\r` redrew with its own time.
    expect(all).toMatch(/^\d{4}-\d\d-\d\d \d\d:00:00\.000  boot\nuntimed\n/)
    expect(all).toContain('\r50%\r')
    expect(all).toMatch(/\d{4}-\d\d-\d\d \d\d:00:01\.250  \r50%\r/)
    expect(all).toMatch(/\d{4}-\d\d-\d\d \d\d:00:02\.000  done\n/)
    expect(all).toContain('[串口断开：port gone]')
    // Without `--timestamps` the stream is the board's own bytes, as it always was.
    const plain: string[] = []
    const untouched = consoleStreamPrinter(text => plain.push(text), { eol: '\n', timestamps: false })
    const plainRead = createSseReader((event, data) => untouched.frame(event, JSON.parse(data)))
    plainRead(`event: history\ndata: ${JSON.stringify([{ line: 'boot', at: 1 }])}\n\nevent: output\ndata: ${JSON.stringify({ text: 'ready\n', at: 2 })}\n\n`)
    expect(plain.join('')).toBe('boot\nready\n')
  })

  it('gives the lines the host received in a time range, as `boardlab log --since` asks for them', async () => {
    let clock = Date.UTC(2026, 11, 9, 12, 0, 0)
    const { svc, backend } = lab(() => clock)
    backend.working = true
    const port = 44000 + Math.floor(Math.random() * 1000)
    const running = await serve(svc, { port, socketPath: join(dir, 'boardd.sock'), uiDir: null })
    const printed: string[] = [], said: string[] = []
    const log = console.log, error = console.error
    console.log = (text: string) => printed.push(String(text)); console.error = (text: string) => said.push(String(text))
    try {
      await svc.consoles.recent('b', undefined, { lines: 0 })
      clock += 10_000
      backend.say('before sleep\n')
      const slept = clock
      clock += 30_000
      backend.say('after wake\n')
      const { main } = await import('../bare/boardlab.ts')
      // A range by the host's time: the same clock the board's own stood still on during the sleep.
      await main(['log', 'b', '--since', String(slept), '--until', String(slept + 1000), '--state-dir', dir, '--as', 'user:alice'])
      expect(printed).toEqual(['before sleep'])
      printed.length = 0
      clock += 1_000
      await main(['log', 'b', '--timestamps', '--lines', '2', '--state-dir', dir, '--as', 'user:alice'])
      expect(printed).toHaveLength(2)
      expect(printed[0].slice(0, 23)).toMatch(/^\d{4}-\d\d-\d\d \d\d:00:10\.000$/)
      expect(printed[0]).toMatch(/  before sleep$/)
      expect(printed[1]).toMatch(/  after wake$/)
      printed.length = 0
      await expect(main(['log', 'b', '--since', 'yesterday', '--state-dir', dir, '--as', 'user:alice'])).rejects.toThrow(/YYYY-MM-DD/)
    } finally { console.log = log; console.error = error; await running.close() }
  })

  it('serves the console\'s lines as /api/log gives them, each with its time, and a range by that time', async () => {
    let clock = Date.UTC(2026, 11, 9, 12, 0, 0)
    const { svc, backend } = lab(() => clock)
    backend.working = true
    const port = 44000 + Math.floor(Math.random() * 1000)
    const running = await serve(svc, { port, socketPath: join(dir, 'log.sock'), uiDir: null })
    try {
      const read = async (path: string) => JSON.parse(await (await fetch(`http://127.0.0.1:${port}${path}`)).text()) as { lines: string[], times: Array<number | null>, base: number, total: number }
      // The console opens with the watch: its backlog is timed now, and each line after it as it arrives.
      const first = await read('/api/log?board=b&lines=0')
      expect(first.lines).toEqual(['boot'])
      expect(first.times[0]).toBe(clock)
      clock += 10_000
      backend.say('early\n')
      const earlyAt = clock
      clock += 50_000
      backend.say('late\n')
      const all = await read('/api/log?board=b&lines=0')
      expect(all.lines).toEqual(['boot', 'early', 'late'])
      // A range by the host's time: the moments are given as milliseconds, or as a person writes them.
      const from = earlyAt, to = earlyAt + 1_000
      expect((await read(`/api/log?board=b&lines=0&since=${from}&until=${to}`)).lines).toEqual(['early'])
      // The newest few, as `boardlab log` asks for them.
      expect((await read('/api/log?board=b&lines=2')).lines).toEqual(['early', 'late'])
      // A moment as a person writes it is this machine's own zone; one that is not a moment at all is refused.
      expect((await fetch(`http://127.0.0.1:${port}/api/log?board=b&since=yesterday`)).status).toBe(400)
    } finally { await running.close() }
  })

  it('hands the event stream each line with its time when it is asked for, and the output\'s own time', async () => {
    let clock = Date.UTC(2026, 11, 9, 12, 0, 0)
    const { svc, backend } = lab(() => clock)
    backend.working = true
    const port = 44000 + Math.floor(Math.random() * 1000)
    const running = await serve(svc, { port, socketPath: join(dir, 'time.sock'), uiDir: null })
    try {
      const live = await fetch(`http://127.0.0.1:${port}/api/console?board=b&raw=1&times=1`, { headers: { Accept: 'text/event-stream' } })
      const reader = live.body!.getReader()
      let text = ''
      while (!text.includes('event: place')) text += new TextDecoder().decode((await reader.read()).value)
      expect(text).toContain(`event: hello\ndata: ${JSON.stringify({ boot: svc.kernel.boot, stamp: null, times: true })}`)
      expect(text).toContain(`event: history\ndata: ${JSON.stringify([{ line: 'boot', at: clock }])}`)
      clock += 3_000
      backend.say('later\n')
      while (!text.includes('event: output')) text += new TextDecoder().decode((await reader.read()).value)
      expect(text).toContain(`event: output\ndata: ${JSON.stringify({ text: 'later\n', at: clock })}`)
      await reader.cancel()
    } finally { await running.close() }
  })
})
