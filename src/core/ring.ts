/**
 * The last `capacity` lines of a stream, numbered from the first ever pushed: adding a line is O(1), and so is reading
 * one by its number, so a console's buffer never copies itself as output arrives or as a part of it is read.
 *
 * A line may carry when it was read (milliseconds since the epoch), the host's own clock rather than anything a board
 * printed: a console stamps each line as it arrives, so a log's times keep moving while the board's own clock stands
 * still (a kernel that does not tick through suspend, say). A line given without one has no time of its own.
 */
export class LineRing {
  private readonly slots: string[]
  private readonly readAt: Array<number | undefined>
  private head = 0
  private count = 0
  /** How many lines were pushed in all: the next line's number. */
  private pushed = 0

  constructor(readonly capacity: number, lines: string[] = []) {
    this.slots = new Array(Math.max(1, capacity))
    this.readAt = new Array(Math.max(1, capacity))
    for (const line of lines.slice(-this.slots.length)) this.push(line)
  }

  push(line: string, at?: number): void {
    const size = this.slots.length
    const slot = this.count < size ? (this.head + this.count) % size : this.head
    this.slots[slot] = line
    this.readAt[slot] = at
    if (this.count < size) this.count++
    else this.head = (this.head + 1) % size
    this.pushed++
  }

  /** How many lines it holds now. */
  get length(): number { return this.count }
  /** The number of the oldest line it holds. */
  get base(): number { return this.pushed - this.count }
  /** The number the next line pushed will take. */
  get end(): number { return this.pushed }

  private slot(number: number): number | null {
    const index = number - this.base
    return index < 0 || index >= this.count ? null : (this.head + index) % this.slots.length
  }

  /** The line numbered `number`, or undefined when it is not held (gone, or not yet pushed). */
  get(number: number): string | undefined {
    const slot = this.slot(number)
    return slot === null ? undefined : this.slots[slot]
  }

  /** When the line numbered `number` was read, or undefined for one not held or given no time. */
  at(number: number): number | undefined {
    const slot = this.slot(number)
    return slot === null ? undefined : this.readAt[slot]
  }

  /** The lines numbered `from` up to `to` (not included), as far as it holds them. */
  slice(from = this.base, to = this.pushed): string[] {
    const lo = Math.max(from, this.base), hi = Math.min(to, this.pushed)
    const out: string[] = []
    for (let number = lo; number < hi; number++) out.push(this.get(number)!)
    return out
  }

  /** When each line `slice()` gives for the same range was read, aligned with it. */
  sliceAt(from = this.base, to = this.pushed): Array<number | null> {
    const lo = Math.max(from, this.base), hi = Math.min(to, this.pushed)
    const out: Array<number | null> = []
    for (let number = lo; number < hi; number++) out.push(this.at(number) ?? null)
    return out
  }
}

/**
 * The last `capacity` bytes of a console's output, numbered from the first byte ever pushed: a page that reconnects
 * says how far it read and is handed exactly the bytes after that, so a line printed twice, or one already scrolled
 * out, cannot make it repeat or miss output. Text is kept as it arrived (a chunk may split a character): only the cut
 * at the start is a boundary the caller asked for, and a cut inside a character is never made by `slice` on its own.
 */
export class ByteRing {
  private readonly parts: Buffer[] = []
  private held = 0
  /** How many bytes were pushed in all: the next byte's position. */
  private pushed = 0

  constructor(readonly capacity: number, text = '') {
    if (text) this.push(Buffer.from(text, 'utf8'))
  }

  push(data: Buffer | string): void {
    const part = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    if (!part.length) return
    this.parts.push(part)
    this.held += part.length
    this.pushed += part.length
    while (this.held > this.capacity && this.parts.length > 1) { const dropped = this.parts.shift()!; this.held -= dropped.length }
    if (this.held > this.capacity) { const only = this.parts[0]!; this.parts[0] = only.subarray(only.length - this.capacity); this.held = this.capacity }
  }

  /** The number of the oldest byte it holds. */
  get base(): number { return this.pushed - this.held }
  /** How many bytes it holds now. */
  get length(): number { return this.held }
  /** How many bytes were pushed in all. */
  get end(): number { return this.pushed }

  /** The bytes from `from` to `to` (not included), as far as it holds them. */
  slice(from = this.base, to = this.pushed): Buffer {
    const lo = Math.max(from, this.base), hi = Math.min(to, this.pushed)
    if (lo >= hi) return Buffer.alloc(0)
    const all = Buffer.concat(this.parts)
    return all.subarray(lo - this.base, hi - this.base)
  }
}
