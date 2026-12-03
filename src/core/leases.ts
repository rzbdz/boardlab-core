/**
 * The backend leases boardd holds, by board. A lease is the backend's own idea of who may drive a board; it must follow
 * boardd's lock — taken for the holder while the board is locked (and renewed at every sync), given back when it is
 * free — and it must not be lost when the backend cannot be reached. A give that fails keeps its token, so the next
 * sync tries again; a board leaving the list gives its lease back before its row goes. Failures are kept per board for
 * the page to show.
 *
 * A lease is renewed by handing the backend the token boardd holds, and the backend answers with the token of the lease
 * it keeps: the same one when it still had it. A different one means the lease ran out while boardd was away (the
 * backend's TTL is its own business, and core does not know it), and boardd says so on the board until the holder lets
 * it go — somebody else may have driven the board in between.
 *
 * Nothing here knows a backend: it reaches one through `Route` (its lease capability, config and target).
 */
import type { Route } from './backends.ts'
import type { Kernel } from './kernel.ts'
import type { Locks } from './locks.ts'

/** What a board must be, and must not be, for its lease: its lock, what runs on it, and the lab holding it outside. */
export interface LeaseHost {
  kernel: Kernel
  locks: Locks
  /** A target's route, or a throw when it has none (a board that just left the list). */
  route(target: string): Route
}

/** `Backends`' lease side, over one `LeaseHost`. */
export class Leases {
  /** The last lease failure per board, read by the page (`Backends.view`) and kept by renames. */
  readonly errors = new Map<string, string>()
  /** Boards whose next take is boardd's own doing (a rename dropped the lease): not a lapse when it changes the token. */
  private readonly own = new Set<string>()

  constructor(private readonly host: LeaseHost) {
    // A lock that ends takes its holder's question with it (`lab_lapsed_at` in `Boards`): the next holder starts fresh.
    host.locks.onEnd(target => { host.kernel.db.prepare('UPDATE boards SET lab_lapsed_at=NULL WHERE name=?').run(target) })
  }

  /**
   * A board that leaves the list (removed, its lab removed or disabled): give the lab's lease back here. Deleting the
   * row with a token still on it would lose a lease the backend holds (a give that failed while the host was away keeps
   * its token for the next sync) with nobody left to give it back. A failed give is recorded and left to the lab's own
   * expiry; the token goes with the row. `given` is the route of a row already gone, read before it went.
   */
  async giveBack(board: string, given?: Route): Promise<void> {
    const { kernel, locks, route: at } = this.host
    let route: Route
    try { route = given ?? at(board) } catch { return }
    const token = route.target.lease
    if (!token || !route.backend.lease || !route.isBoard) return
    try {
      const out = await route.backend.lease.give(route.config, route.target.device, token)
      if (out && Array.isArray(out.sessions) && out.sessions.length) locks.stoppedSessions(board, out.sessions.map(String))
    } catch (error) { kernel.record('boardd', board, 'lab-lease', route.id, false, `离开列表前没有还回租约：${(error as Error).message}`, null, { title: '实验室租约' }) }
  }

  /** Make a board's backend lease follow its lock: held for the holder (renewed, renamed on handover or steal) while
   *  locked, given back when free. A run that outlives the lock (a flash) keeps the lease until it ends. Failures are
   *  kept and shown; the return is why it could not, or null. */
  async follow(board: string): Promise<string | null> {
    const { kernel, locks, route: at } = this.host
    let route: Route
    try { route = at(board) } catch { return null }
    const lease = route.backend.lease
    if (!lease || !route.isBoard) return null
    const token = route.target.lease
    const held = locks.held(board)
    const running = held || !token ? null : kernel.occupied(board)
    const before = this.errors.get(board) ?? null
    let error: string | null = null
    if (held || running) {
      const who = held ? { holder: `boardlab:${held.holder}`, purpose: held.purpose } : { holder: `boardlab:${running!.by}`, purpose: running!.label }
      try {
        let next: string
        // A lease the backend no longer has cannot be renewed: boardd takes it again, with no token.
        try { next = await lease.take(route.config, route.target.device, { ...who, token }) }
        catch (failure) { if (!token) throw failure; next = await lease.take(route.config, route.target.device, { ...who, token: null }) }
        if (next !== token) {
          kernel.db.prepare('UPDATE boards SET lab_token=? WHERE name=?').run(next, board)
          // A rename may drop the lease before this takes one back: that token change is boardd's own doing.
          if (token && !this.own.has(board)) this.lapsed(board, route)
        }
      } catch (failure) { error = (failure as Error).message }
      // A take, whether it worked or not, settles what a rename owed: a later change really is the lease running out.
      this.own.delete(board)
    } else if (token) {
      // A failed give keeps the token for the next sync, or the lab's lease is left held with nobody to release it.
      try {
        const out = await lease.give(route.config, route.target.device, token)
        // What the backend stopped with the lease (a console, a debug server): the board's lock's end tells the person.
        if (out && Array.isArray(out.sessions) && out.sessions.length) locks.stoppedSessions(board, out.sessions.map(String))
        kernel.db.prepare('UPDATE boards SET lab_token=NULL, lab_lapsed_at=NULL WHERE name=?').run(board)
      } catch (failure) { error = (failure as Error).message }
    }
    if (error) this.errors.set(board, error); else this.errors.delete(board)
    if (error !== before) {
      if (error) kernel.record('boardd', board, 'lab-lease', route.id, false, error, null, { title: '实验室租约' })
      kernel.changed(board)
    }
    return error
  }

  /**
   * The backend answered the renewal with another token: it did not have the lease boardd gave it, so the lease ran out
   * while boardd was away (and nothing renewed it), and the board may have been driven outside the lock in between.
   * Said once per lock, on the board, until it ends.
   */
  private lapsed(board: string, route: Route) {
    const { kernel } = this.host
    // A host that announces changes makes each sync a fresh take look like a change of token: said once per lock.
    if (kernel.db.prepare('UPDATE boards SET lab_lapsed_at=? WHERE name=? AND lab_lapsed_at IS NULL').run(kernel.iso(), board).changes === 0) return
    kernel.record('boardd', board, 'lab-lease', route.id, false, '实验室的租约在 boardd 不在这段时间里过期过，已经重新拿到：中途可能有别人用过这块板', null, { title: '实验室租约' })
    kernel.changed(board)
  }

  /** The backend is about to rename the board, and may drop the lease with it (a host that leases by name): a token
   *  boardd gets back afterwards is the rename's doing, not a lease that lapsed. */
  renaming(board: string) { this.own.add(board) }
}
