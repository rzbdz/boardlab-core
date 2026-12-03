/**
 * Debugging a board: its path as its backend reports it, the session under the board's lock, and the session's bytes.
 * One set of endpoints for every backend that offers `debug` (see `debug.ts`), so the page and the CLI work the same on
 * any of them, and the endpoints a backend gets are the ones the contract promises.
 */
import { RawReply, required, type Endpoint } from './api.ts'
import type { ConsoleSession } from './console.ts'
import type { DebugCapability, DebugPath } from './debug.ts'
import { BoardError } from './errors.ts'
import type { BoardLab } from './lab.ts'

export function debugEndpoints(lab: BoardLab): Endpoint[] {
  const token = (body: any) => typeof body?.token === 'string' ? body.token : null
  const routeOf = (name: string) => {
    const route = lab.backends.route(name)
    const debug = route.backend.debug
    if (!debug) throw new BoardError('invalid', `${name} 所在的后端不提供调试`)
    return { route, debug }
  }
  /**
   * The boards with a session this core started that has not been stopped since. The session lives in the backend
   * (a process, a unit, a pair of pins held), so nothing in boardd sees it end by itself; a lock ending is what ends
   * it, as the endpoint's own description says.
   */
  const live = new Set<string>()
  const end = async (board: string) => {
    if (!live.delete(board)) return
    try { const { route, debug } = routeOf(board); await debug.stop(route.config, route.target) }
    catch { /* the board may be gone from its backend; the session is as stopped as it can be */ }
  }
  lab.locks.onEnd(board => { void end(board) })
  const streamOf = (body: any) => {
    const name = lab.boards.resolve(required(body.board, 'board'))
    const { route, debug } = routeOf(name)
    if (!debug.stream) throw new BoardError('invalid', `${name} 的调试口没有可以看的输出`)
    return { name, route, debug: debug as DebugCapability & { stream: NonNullable<DebugCapability['stream']> } }
  }
  return [
    {
      method: 'POST', path: '/api/debug',
      about: '一块板子的调试：action=path（它有什么）|start|stop，或它提供的动作（halt、run、reset、step、regs 等）；除 path 外要拿着板子的锁，会话跟着锁走，锁一释放就停',
      handle: async ({ body, caller }) => {
        const name = lab.boards.resolve(required(body.board, 'board'))
        const { route, debug } = routeOf(name)
        const action = String(body.action ?? 'path')
        // Reading the path changes nothing on the board; everything else runs under its lock, shown on the board.
        if (action === 'path') return { debug: await debug.path(route.config, route.target) }
        // The kinds a path reports are what it can run: a name the backend never offered is a mistake, not a run that
        // fails somewhere on the board (the provider would refuse it, with its own wording and after the lock was taken).
        if (!['start', 'stop'].includes(action)) {
          const path = await debug.path(route.config, route.target).catch(() => null)
          if (path && !path.kinds.includes(action)) throw new BoardError('invalid', `${name} 的调试口没有 ${action}：它提供 ${path.kinds.join(', ') || '没有动作'}`)
        }
        const held = lab.locks.authorize(name, { holder: caller.holder, token: token(body) })
        // A cancel stops the start or the action where the backend can (a console reader, a fetched list): the run's
        // signal goes into it, so one that hangs is not left holding the board busy until the lock ends it.
        const run = (signal: AbortSignal) => {
          if (action === 'start') return debug.start(route.config, route.target, signal)
          if (action === 'stop') return debug.stop(route.config, route.target).then(message => ({ message }))
          // A cancel is the stop the contract already promises: a backend whose action is one call that cannot be taken
          // back stops it there and throws the cancellation, as a lock's end already stops the session the same way.
          const taken = new AbortController()
          const end = () => taken.abort(signal.reason)
          if (signal.aborted) end(); else signal.addEventListener('abort', end, { once: true })
          return debug.action(route.config, route.target, action, taken.signal)
            .finally(() => signal.removeEventListener('abort', end))
        }
        // A session follows the lock: once started it is stopped when the lock ends, and stopping it ends that.
        const result = await lab.kernel.doing<DebugPath | { message: string }>([name], 'debug', `调试：${action}`, caller.holder, (_line, signal) => run(signal), { lease: held.id, cancellable: true })
        if (action === 'start') live.add(name)
        if (action === 'stop') live.delete(name)
        lab.kernel.record(caller.holder, name, 'debug', action, true, null, null, { title: '调试' })
        return { debug: result }
      },
    },
    {
      method: 'GET', path: '/api/debug/stream', about: '调试会话的字节（链路输出）：会话的水流，按到达转发（base64 的 data 帧）；会话不在时是一句带原因的失败',
      handle: async ({ query, signal }) => {
        const name = lab.boards.resolve(required(query.get('board'), 'board'))
        const { route, debug } = routeOf(name)
        const open = debug.stream
        if (!open) throw new BoardError('invalid', `${name} 的调试口没有可以看的输出`)
        // Opened before the reply starts: a session that cannot be opened is a failure with its reason, rather than
        // error text arriving as bytes a viewer would print as if the board had said it (and a 200 that never ends).
        let session: ConsoleSession
        try {
          session = await open.call(debug, route.config, route.target)
        } catch (error) {
          throw new BoardError('invalid', `打不开 ${name} 的调试输出：${(error as Error).message}`)
        }
        const queue: Buffer[] = []
        let wake: (() => void) | null = null
        let ended = false
        const off = session.onOutput(data => { queue.push(Buffer.from(data)); wake?.(); wake = null })
        session.onClose(() => { ended = true; wake?.(); wake = null })
        const events = (async function* () {
          try {
            while (!signal.aborted && !ended) {
              while (queue.length) yield `data: ${queue.shift()!.toString('base64')}\n\n`
              if (ended) break
              await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 15_000) })
              if (!queue.length && !ended) yield ': ping\n\n'
            }
          } finally { off(); session.close() }
        })()
        return new RawReply(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }, events)
      },
    },
    {
      method: 'POST', path: '/api/debug/input', about: '往调试会话写字节（base64 的 data），要拿着板子的锁',
      handle: async ({ body, caller }) => {
        const { name, route, debug } = streamOf(body)
        lab.locks.authorize(name, { holder: caller.holder, token: token(body) })
        const session = await debug.stream(route.config, route.target)
        try { session.send(Buffer.from(String(body.data ?? ''), 'base64')) } finally { session.close() }
        return { ok: true }
      },
    },
  ]
}
