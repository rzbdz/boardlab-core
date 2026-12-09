/** A session on a board's serial console, whichever backend carries it (a local reader here, a lab's reader elsewhere). */
export interface ConsoleHello {
  alias: string, device: string | null, baud: number, transport: string
  /**
   * How this backend prefixes a line of history or output with the time it was read, as a regular expression source
   * whose first group is the time (`^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\] `, say: what a page shows at the line's start,
   * and where a log's time range reads the time it filters by). A backend that stamps nothing leaves it out. The page
   * knows no backend's format: it is the backend's own.
   */
  stamp?: string
}

export interface ConsoleSession {
  hello: ConsoleHello
  /** Recent output from before the session opened, a line each. */
  history: string[]
  /**
   * When each line of `history` was read (milliseconds since the epoch), aligned with it, where the backend knows: a
   * backlog read back from a log the backend keeps carries the time it received each line, and a line it cannot date is
   * `null`. Absent when the backend keeps none — the console then times the backlog when it takes it in.
   */
  historyAt?: Array<number | null>
  send(data: string | Uint8Array): void
  onOutput(listener: (data: Buffer) => void): () => void
  onClose(listener: (reason: string) => void): void
  close(): void
}

/**
 * A viewer's place in a console's output, for resuming a connection rather than finding where it left off in the text
 * it shows: `epoch` names the console's watch (a place in another one names nothing), and `at` counts its output from
 * the first byte it took in. A page that read up to `at` is handed only the bytes after it.
 */
export interface ConsolePlace { epoch: string, at: number }

/** A watched console as a viewer sees it: its place at the moment it attached, and what output it is given from then. */
export interface ConsoleView extends ConsoleSession {
  /** The output's place: the place a viewer resumes from when its connection drops. */
  place: ConsolePlace
  /**
   * The lines after `place`, and the last one if it is still being written (an empty array for no output since), with
   * the place they end at (`place`, the watch's own, for a call with none). A place of another watch, or one the watch
   * no longer holds (a console that printed more than it keeps), is answered with what it does hold, from its oldest
   * line, and `lost` says about how many lines could not be filled in. No place at all is a connection arriving fresh:
   * the newest output, as far back as the watch holds it. `times` gives when each line was read (milliseconds since the
   * epoch), aligned with `lines`; a line the watch holds no time for has `null`.
   */
  from(place: ConsolePlace | null): { lines: string[], times: Array<number | null>, place: ConsolePlace, lost: number | null }
}
