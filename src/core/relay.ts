/**
 * Restarting boards (reset, or into the boot ROM's download mode) and working their relays and buttons one by one,
 * through the board's backend. A backend that needs a person (a reset button pressed by hand) asks through attention,
 * which the page pops up; whoever is at the board confirms.
 */
import { CHANNEL_ACTIONS, type Channel, type ChannelAction, type Notice } from './backend.ts'
import { BoardError } from './errors.ts'
import type { BoardLab } from './lab.ts'
import type { Caller } from './locks.ts'

export class Relay {
  /** What a person is asked to do on a board while boardd waits on it, and the backend's id for that ask. */
  private readonly asked = new Map<string, { message: string, request: string | null }>()

  constructor(private readonly lab: BoardLab) {}

  attention(board: string): string | null { return this.asked.get(board)?.message ?? null }

  /**
   * Every target waiting for a person right now, boards and labs alike (a lab's discovery may ask a person too), with
   * the backend's id for each ask. The page state carries it, so a page shows what a person must do without reading
   * any backend's words, and a run that reports its ask through `Progress` needs nothing else.
   */
  waiting(): Array<{ target: string, message: string, request: string | null }> {
    return [...this.asked].map(([target, ask]) => ({ target, message: ask.message, request: ask.request }))
  }

  /** The backend's id for the ask waiting on a board (null when the backend does not name its asks). */
  request(board: string): string | null { return this.asked.get(board)?.request ?? null }

  /** Ask a person to act on a board, or stop asking (null); the page is told at once, to pop up and notify. */
  attend(board: string, message: string | null, request: string | null = null) {
    const before = this.asked.get(board) ?? null
    const named = message ? request ?? before?.request ?? null : null
    if (message) this.asked.set(board, { message, request: named }); else this.asked.delete(board)
    // The same ask again (the command line and the poller both report it) is not a new one.
    if ((before?.message ?? null) === message && (before?.request ?? null) === named) return
    this.lab.kernel.emit({ type: 'attention', board, message, request: named, holder: this.lab.locks.held(board)?.holder ?? null })
    this.lab.kernel.changed(board)
  }

  /**
   * Ask a person on behalf of one run until `done`. Once the lock it runs under ends (`signal`) the ask is withdrawn and
   * the run asks nothing more, so it never touches what the next holder's run asks.
   */
  asking(board: string, signal?: AbortSignal) {
    const live = () => !signal?.aborted
    signal?.addEventListener('abort', () => this.attend(board, null), { once: true })
    return {
      notice: (message: string | null, request?: string | null) => { if (live()) this.attend(board, message, request ?? null) },
      done: () => { if (live()) this.attend(board, null) },
    }
  }

  /** `signal` stops a backend still waiting (for a person, say): the lock it runs under ended. */
  reset(target: string, caller: Caller, signal?: AbortSignal) { return this.control(target, caller, 'reset', signal) }
  /** Put a board into its boot ROM's download mode (see `RelayCapability.enterDownload`). */
  download(target: string, caller: Caller, signal?: AbortSignal) { return this.control(target, caller, 'download', signal) }
  /** The old name of `download`, for clients written before it: the same operation, the same log entry. */
  fastboot(target: string, caller: Caller, signal?: AbortSignal) { return this.download(target, caller, signal) }

  async control(target: string, caller: Caller, kind: 'reset' | 'download', signal?: AbortSignal) {
    const lease = this.lab.locks.authorize(target, caller)
    const route = this.lab.backends.route(target)
    const action = kind === 'reset' ? 'reset' : 'download'
    const detail = route.backend.relay.describe?.(route.target, action) ?? `${route.id} ${route.target.device}`
    const { notice, done } = this.asking(target, signal)
    let message: string | null = null
    try {
      if (kind === 'reset') message = (await route.backend.relay.reset(route.config, route.target, notice, signal)) ?? null
      else {
        // A backend that tells the download port only once it appears hands it back here.
        const port = await route.backend.relay.enterDownload(route.config, route.target, notice, signal)
        if (port && route.isBoard) {
          this.lab.boards.upsertChip(target, route.target.die, { download_usb_path: port })
          message = `下载口 ${port}`
        }
      }
    } catch (error) {
      this.lab.kernel.record(lease.holder, target, kind, detail, false, (error as Error).message, null, { title: kind === 'reset' ? '复位' : '进入下载模式' })
      throw error instanceof BoardError ? error : new BoardError('hardware', (error as Error).message)
    } finally {
      done()
    }
    this.lab.kernel.record(lease.holder, target, kind, detail, true, message, null, { title: kind === 'reset' ? '复位' : '进入下载模式' })
    if (route.isBoard) this.lab.boards.setMode(target, kind === 'reset' ? 'normal' : 'download')
    this.lab.kernel.changed(target)
    // A reset or a download mode is an operation like any other: one a person took the board by force for ends here.
    this.lab.locks.finishOperation(target)
  }

  /** A board's relays and buttons, as its backend's relay controller has them; none for a backend without channels. */
  async channels(board: string): Promise<{ board: string, supported: boolean, channels: Channel[] }> {
    const route = this.lab.backends.route(board)
    if (!route.backend.channels || !route.isBoard) return { board, supported: false, channels: [] }
    try { return { board, supported: true, channels: await route.backend.channels.list(route.config, route.target) } }
    catch (error) { throw new BoardError('hardware', (error as Error).message) }
  }

  /** Work one of a board's channels, under its lock: switch a relay, press or click a button. */
  async setChannel(board: string, caller: Caller, input: { channel: string, action: ChannelAction, ms?: number | null }): Promise<string> {
    const lease = this.lab.locks.authorize(board, caller)
    if (!CHANNEL_ACTIONS.includes(input.action)) throw new BoardError('invalid', `不认识的动作：${input.action}（可以：${CHANNEL_ACTIONS.join('、')}）`)
    if (!/^[A-Za-z0-9_.:/-]{1,120}$/.test(input.channel)) throw new BoardError('invalid', `通道名不合法：${input.channel}`)
    const ms = input.ms ?? null
    if (ms !== null && (!Number.isInteger(ms) || ms < 1 || ms > 600_000)) throw new BoardError('invalid', `时长不合法：${ms} ms`)
    const route = this.lab.backends.route(board)
    if (!route.backend.channels || !route.isBoard) throw new BoardError('invalid', `${board} 所在的后端 ${route.id} 不能单独控制继电器`)
    const detail = `${input.channel} ${input.action}${ms !== null ? ` ${ms}ms` : ''}`
    let message: string
    try { message = await route.backend.channels.set(route.config, route.target, input.channel, input.action, ms) }
    catch (error) {
      this.lab.kernel.record(lease.holder, board, 'relay', detail, false, (error as Error).message, null, { title: '继电器' })
      throw new BoardError('hardware', (error as Error).message)
    }
    this.lab.kernel.record(lease.holder, board, 'relay', detail, true, message, null, { title: '继电器' })
    this.lab.boards.setMode(board, 'unknown')
    this.lab.kernel.changed(board)
    this.lab.locks.finishOperation(board)
    return message
  }

  /**
   * Tell a backend that what a waiting reset asked a person for is done. Whoever is at the board may confirm. `request`
   * names the ask for a backend that ids them: the same request answered again says so instead of failing.
   */
  async confirm(board: string, actor: string, note = '', request: string | null = null): Promise<string> {
    // A lab's own asks (`lab:<id>`) are not a board's reset: what a lab asked a person for has no confirmation to
    // give the backend, so answering it says it is over and that is all.
    if (board.startsWith('lab:')) {
      if (!this.asked.has(board)) throw new BoardError('invalid', `${board} 没有在等人操作`)
      this.attend(board, null)
      this.lab.kernel.record(actor, null, 'confirm', note || null, true, '已确认', null, { title: '确认人工操作' })
      return '已确认'
    }
    const route = this.lab.backends.route(board)
    const confirm = route.backend.relay.confirm
    if (!confirm) throw new BoardError('invalid', `${board} 没有在等人操作的复位`)
    let message: string
    try { message = await confirm(route.config, route.target, note, request) }
    catch (error) {
      this.lab.kernel.record(actor, board, 'confirm', note || null, false, (error as Error).message, null, { title: '确认人工操作' })
      throw new BoardError('hardware', (error as Error).message)
    }
    this.lab.kernel.record(actor, board, 'confirm', note || null, true, message, null, { title: '确认人工操作' })
    this.lab.kernel.changed(board)
    this.lab.locks.finishOperation(board)
    return message
  }
}
