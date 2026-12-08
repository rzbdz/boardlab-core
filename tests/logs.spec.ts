/** A console's buffer read as a log: numbered lines kept in a ring, windows by number or position, and searches. */
import { describe, expect, it } from 'vitest'
import { inRange, readLog } from '../src/core/consoles.ts'
import { ByteRing, LineRing } from '../src/core/ring.ts'

describe('the line ring', () => {
  it('keeps the last lines, numbered from the first ever pushed', () => {
    const ring = new LineRing(3, ['a', 'b'])
    expect([ring.base, ring.length, ring.slice()]).toEqual([0, 2, ['a', 'b']])
    for (const line of ['c', 'd', 'e']) ring.push(line)
    expect([ring.base, ring.length, ring.slice()]).toEqual([2, 3, ['c', 'd', 'e']])
    expect([ring.get(1), ring.get(2), ring.get(4), ring.get(5)]).toEqual([undefined, 'c', 'e', undefined])
    expect(ring.slice(3, 9)).toEqual(['d', 'e'])
  })
})

describe('the byte ring', () => {
  it('keeps the last bytes, numbered from the first ever pushed, and cuts exactly where asked', () => {
    const ring = new ByteRing(16, 'hello\n')
    expect([ring.base, ring.length, ring.end]).toEqual([0, 6, 6])
    ring.push('wire\n')
    expect(ring.slice().toString()).toBe('hello\nwire\n')
    expect(ring.slice(6, 11).toString()).toBe('wire\n')
    // A string and a buffer are counted alike (UTF-8), which is how a page counts what it was given.
    const utf8 = new ByteRing(100, '板子启动\n')
    expect([utf8.end, utf8.slice().toString('utf8')]).toEqual([Buffer.byteLength('板子启动\n', 'utf8'), '板子启动\n'])
  })

  it("drops the oldest bytes first, and a number stays a byte's own", () => {
    const ring = new ByteRing(10, 'hello\n')
    ring.push('wire\n')
    ring.push('more\n')
    expect([ring.base, ring.length, ring.end]).toEqual([6, 10, 16])
    expect(ring.slice().toString()).toBe('wire\nmore\n')
    // Asking for what was dropped gives nothing, not a guess: the caller says how much it could not fill in.
    expect(ring.slice(0, 4)).toEqual(Buffer.alloc(0))
    expect(ring.slice(4, 16).toString()).toBe(ring.slice().toString())
  })

  it('never holds more than its capacity, even for one push bigger than it', () => {
    const ring = new ByteRing(4)
    ring.push('0123456789')
    expect([ring.base, ring.length, ring.end, ring.slice().toString()]).toEqual([6, 4, 10, '6789'])
  })
})

describe('reading a log', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `[2026-11-10 08:00:0${i}] line ${i}${i % 3 === 0 ? ' ERROR' : ''}`)

  it('says where a time range is without reading it: its first line and how many it holds', () => {
    // What the console asks for a range: one match number, not the lines, then the bounds it draws a log by.
    const asked = readLog(lines, 100, 'e1', { since: '2026-11-10 08:00:03', until: '2026-11-10 08:00:06', hits: true, maxHits: 1 })
    expect(asked).toMatchObject({ hits: [103], matched: 4 })
    expect(inRange(asked)).toMatchObject({ base: 103, total: 4, lines: [], hits: [] })
    // A range with nothing in it has no first line: saying 0 would read as a range that starts at line 0, which is another.
    expect(inRange(readLog(lines, 100, 'e1', { since: '2026-11-11 00:00:00', hits: true, maxHits: 1 }))).toMatchObject({ total: 0 })
    expect(inRange(readLog(lines, 100, 'e1', { since: '2026-11-11 00:00:00', hits: true, maxHits: 1 })).base).toBeUndefined()
  })

  it('reads a range where the backend says its lines carry the time, not only in the common stamp form', () => {
    // A backend reports its own prefix (ConsoleHello.stamp): here a fixed date and seconds only, unframed.
    const own = Array.from({ length: 10 }, (_, i) => `Nov 10 08:00:0${i} line ${i}`)
    const since = 'Nov 10 08:00:03', until = 'Nov 10 08:00:06'
    // The common form sees nothing in these lines; the backend's own pattern finds the range.
    expect(readLog(own, 100, 'e1', { since, until, hits: true, maxHits: 1 }).matched).toBe(0)
    expect(readLog(own, 100, 'e1', { since, until, hits: true, maxHits: 1 }, '^(\\w{3} \\d\\d \\d\\d:\\d\\d:\\d\\d) ')).toMatchObject({ hits: [103], matched: 4 })
    // A pattern that is not one (lookbehind, broken) falls back to the common form rather than failing every line.
    expect(readLog(own, 100, 'e1', { since, until, hits: true, maxHits: 1 }, '(?<=x)y')).toMatchObject({ matched: 0 })
  })

  it('reads a range against a backend stamp that carries only the time of day', () => {
    // serial-mux reports `[YYYY-MM-DD HH:MM:SS] ` and the page draws the time it gives; but a backend may report only a
    // clock (`HH:MM:SS`), which is what a range's time would be compared with. The line's own date tells the day, so a
    // dated `since`/`until` still has to match it on the time: compared as strings, `2026-12-08 00:00:00` never matches
    // `03:09:57` and the whole range reads as empty.
    const dated = ['[2026-12-08 03:09:57] sys: 0x1200', '[2026-12-08 03:10:59] SETUP: 0x0 0x9 0x1 ']
    const clock = '^\\[\\d{4}-\\d\\d-\\d\\d (\\d\\d:\\d\\d:\\d\\d)\\] ?'
    expect(readLog(dated, 0, 'e1', { since: '2026-12-08 00:00:00' }, clock)).toMatchObject({ lines: dated })
    expect(readLog(dated, 0, 'e1', { until: '2026-12-08 03:10:00' }, clock)).toMatchObject({ lines: dated.slice(0, 1) })
    // A time-only range keeps working the same way (the common form is what it always was).
    expect(readLog(dated, 0, 'e1', { since: '03:10:00' }, clock)).toMatchObject({ lines: dated.slice(1) })
  })

  it('reads a window around a line by its number or position, and says whether the log goes on', () => {
    // Numbered from 100: the 100 lines before were dropped from the buffer.
    const middle = readLog(lines, 100, 'e1', { at: 'line:105', before: 2, after: 1 })
    expect(middle).toMatchObject({ lines: lines.slice(3, 7), numbers: [103, 104, 105, 106], at: 'be1:105', moreBefore: true, moreAfter: true, snapped: false, total: 10, base: 100 })
    expect(readLog(lines, 100, 'e1', { at: middle.positions![0], after: 0 })).toMatchObject({ lines: [lines[3]], at: 'be1:103' })
    expect(readLog(lines, 100, 'e1', { at: 'start', after: 2 })).toMatchObject({ numbers: [100, 101], moreBefore: false, moreAfter: true, at: null })
    expect(readLog(lines, 100, 'e1', { at: 'end', before: 3 })).toMatchObject({ numbers: [107, 108, 109], moreBefore: true, moreAfter: false })
    // A line dropped since, or past the end, or a position from a buffer gone since: the nearest line kept.
    expect(readLog(lines, 100, 'e1', { at: 'line:3' })).toMatchObject({ numbers: [100], snapped: true })
    expect(readLog(lines, 100, 'e1', { at: 'line:500' })).toMatchObject({ numbers: [109], snapped: true })
    expect(readLog(lines, 100, 'e1', { at: 'be0:105' })).toMatchObject({ snapped: true })
    expect(readLog([], 0, 'e1', { at: 'line:0', before: 5 })).toMatchObject({ lines: [], total: 0, moreBefore: false, moreAfter: false })
  })

  it('searches with each line numbered, or gives only where every match is', () => {
    expect(readLog(lines, 100, 'e1', { grep: 'error' })).toMatchObject({ numbers: [100, 103, 106, 109], matched: 4, positions: ['be1:100', 'be1:103', 'be1:106', 'be1:109'] })
    expect(readLog(lines, 100, 'e1', { grep: 'error', limit: 2 })).toMatchObject({ numbers: [106, 109], truncated: true })
    expect(readLog(lines, 100, 'e1', { grep: 'error', limit: 2, first: true })).toMatchObject({ numbers: [100, 103] })
    expect(readLog(lines, 100, 'e1', { grep: 'ERROR$', regex: true, hits: true })).toEqual({ lines: [], matched: 4, truncated: false, hits: [100, 103, 106, 109], hitsTruncated: false, total: 10, base: 100, positions: [], numbers: [] })
    expect(readLog(lines, 100, 'e1', { grep: 'error', hits: true, maxHits: 3 })).toMatchObject({ hits: [100, 103, 106], hitsTruncated: true, matched: 4 })
  })

  it('reads a window in time that does not grow with the log, and searches a big one in one pass', () => {
    const big = new LineRing(1_000_000)
    for (let i = 0; i < 1_200_000; i++) big.push(i % 1000 === 0 ? `line ${i} mark` : `line ${i}`)
    const log = { length: big.length, at: (index: number) => big.get(big.base + index)! }
    const time = (at: string) => { const start = performance.now(); for (let i = 0; i < 50; i++) readLog(log, big.base, 'e', { at, before: 100, after: 100 }); return (performance.now() - start) / 50 }
    // A window costs its own size: the same at the start, the middle and the end, and well under a millisecond or two.
    const [start, middle, end] = [time(`line:${big.base}`), time(`line:${big.base + 500_000}`), time(`line:${big.base + 999_999}`)]
    expect(Math.max(start, middle, end)).toBeLessThan(5)
    expect(readLog(log, big.base, 'e', { at: `line:${big.base + 500_000}`, before: 1, after: 1 }).lines).toEqual(['line 699999', 'line 700000 mark', 'line 700001'])
    const t0 = performance.now()
    const found = readLog(log, big.base, 'e', { grep: 'mark', hits: true })
    expect(performance.now() - t0).toBeLessThan(1500)
    expect([found.matched, found.hits![0], found.hits!.at(-1)]).toEqual([1000, 200_000, 1_199_000])
  })
})
