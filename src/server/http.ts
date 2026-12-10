/**
 * The HTTP gateway: every endpoint of the lab's API, on 127.0.0.1 (and opted-in hosts) for the page and remote CLIs, and
 * on a Unix socket for local CLIs. JSON in and out, event streams as SSE, files as bytes. It also decides who is calling,
 * refuses foreign hosts and cross-site writes, serves a UI when it is given one, and runs commands older CLIs do not know.
 */
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { chmodSync, createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import type { Socket } from 'node:net'
import { userInfo } from 'node:os'
import { extname, join, sep } from 'node:path'
import { Api, EventStream, FileReply, RawReply, TextReply, type Caller, type Emit, type Endpoint } from '../core/api.ts'
import type { DescribedCommand } from '../cli/market-cli.ts'
import { BoardError } from '../core/errors.ts'
import type { BoardLab } from '../core/lab.ts'
import { RUN_ID, withRunId } from '../core/runs.ts'
import { uiRootsOf } from './markets.ts'
import { HOLDER } from '../core/text.ts'
import { API_VERSION } from '../shared/types.ts'

const STATUS: Record<BoardError['code'], number> = { 'not-found': 404, invalid: 400, locked: 423, forbidden: 403, conflict: 409, hardware: 502, cancelled: 409 }
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2' }
const HOLDER_HEADER = 'x-boards-holder'
const USER_HEADER = 'x-boards-user'
const AGENT = HOLDER

/**
 * `origins` are the addresses the page is also served at through a reverse proxy (`https://example.org`), whose
 * writes are accepted; the proxy forwards with `Host: 127.0.0.1:<port>`. `uiDir` is the UI to serve (null: none).
 * `docsDir` holds the help pages (`<name>.md`) the page and the CLI show (null: none).
 */
export interface ServeOptions {
  port: number, hosts?: string[], origins?: string[], socketPath: string, uiDir: string | null, cli?: string, stateDir?: string, docsDir?: string | null,
  /** This boardd's release, and the HTTP API version it serves (see GET /api/version). */
  version?: string, revision?: string,
  /** The SDK a market module's own command runs against (`BOARDLAB_SDK` for the CLI boardd starts), or null. */
  marketSdk?: string | null,
  /**
   * Whether this process makes the Unix socket (default): one boardd. Under a supervisor it is false — the socket is
   * shared by every worker, so a worker neither removes nor re-permissions it.
   */
  ownSocket?: boolean,
  /**
   * Listen on nothing: a supervisor owns the port and the socket and hands each connection to this process (`accept`),
   * so a worker going away never closes them.
   */
  handed?: boolean,
  /** Told of each request (method and path, never the query), for the supervisor's log of what a worker last did. */
  observe?: (method: string, path: string) => void,
  /** Where this build keeps what the page imports for a market module (`sdk.browser.js`), served at `/sdk.browser.js`. */
  sdkDir?: string | null,
  /**
   * The commands the modules loaded from markets bring (`GET /api/cli/commands`): each module's own `cli` file is the
   * code, and a CLI that has not got it lists and runs the command through this boardd.
   */
  marketCommands?: () => Promise<DescribedCommand[]>,
  /** The `cli` files of the modules loaded from markets, as `id=path` joined by the path delimiter (`BOARDLAB_MARKET_CLI`). */
  marketCli?: string,
  /** The help pages the modules loaded from markets bring, named `<module>/<page>` (`GET /api/docs`). */
  marketDocs?: () => Array<{ name: string, title: string, file: string }>,
}

/** What `serve` started: its servers, and how a supervised worker takes connections and knows when it is idle. */
export interface Serving {
  http: Server[], unix: Server
  /** Serve a connection a supervisor accepted: on the TCP side (`http`, Host checked as usual) or the Unix socket. */
  accept(kind: 'http' | 'unix', socket: Socket): void
  /** Connections open now, upgraded ones included. */
  connections(): number
  /** Stop listening, keeping every open connection. */
  stopListening(): void
  /** Close the kept-alive connections no request is using (a drained worker keeps only the ones still in use). */
  closeIdle(): void
  /**
   * End every `/api/events` stream: it only tells a page or a CLI that something changed, so a drained worker ends it
   * and the client reconnects to the worker serving now (and reads the state again) instead of keeping this one alive.
   */
  endEvents(): void
  close(): Promise<void>
}
/**
 * What the gateway's own endpoints need from how boardd runs: its own CLI (to run commands for older clients), state
 * directory, and help pages.
 */
type GatewayOptions = {
  cli?: string, stateDir?: string, docsDir?: string | null, version?: string, revision?: string,
  marketCommands?: () => Promise<DescribedCommand[]>, marketCli?: string,
  /** The SDK a market module's own command runs against, given to the CLI boardd starts as `BOARDLAB_SDK`. */
  marketSdk?: string | null,
  /** The help pages modules loaded from markets bring, by name as a view names them (`<module>/<page>`). */
  marketDocs?: () => Array<{ name: string, title: string, file: string }>,
}

export function createApi(lab: BoardLab, options: GatewayOptions = {}): (request: IncomingMessage, response: ServerResponse, caller: Caller) => Promise<void> {
  // The gateway's own endpoints, served beside the lab's; its index lists both.
  const own = new Api()
  own.add('gateway', [cliEndpoint(options), marketCommandsEndpoint(options.marketCommands), ...docsEndpoints(options.docsDir ?? null, options.marketDocs), {
    method: 'GET', path: '/api/version', about: 'boardd 的版本和它提供的 API 版本', handle: () => ({ version: options.version ?? 'dev', revision: options.revision ?? 'dev', api: API_VERSION }),
  }, {
    method: 'GET', path: '/api', about: '列出所有接口和模块（openapi：机器可读的 OpenAPI 描述）', handle: () => {
      const described = [...lab.api.list().filter(item => item.path !== '/api'), ...own.list()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
      return { endpoints: described.map(item => `${item.method} ${item.path}`), described, modules: lab.modules(), openapi: '/api/openapi.json' }
    },
  }, {
    method: 'GET', path: '/api/openapi.json', about: '所有接口的 OpenAPI 3.1 描述（给程序和爬虫读）', handle: () => openapi(lab, own, options),
  }])
  return async (request, response, caller) => {
    const url = new URL(request.url ?? '/', 'http://boardd')
    response.setHeader('Cache-Control', 'no-store')
    const found = own.match(request.method ?? 'GET', url.pathname) ?? lab.api.match(request.method ?? 'GET', url.pathname)
    if (!found) return void send(response, 404, { error: '没有这个接口' })
    const raw = (found.endpoint.body ?? (request.method === 'PUT' ? 'raw' : 'json')) === 'raw'
    const abort = new AbortController()
    response.on('close', () => { if (!response.writableFinished) abort.abort() })
    try {
      const body = !raw && request.method !== 'GET' ? await readJson(request) : {}
      // The run the client chose an id for (`x-boards-run`), so it can follow the run by that id if the connection drops.
      await withRunId(runHeader(request), async () => {
        const reply = await found.endpoint.handle({ body, query: url.searchParams, params: found.params, headers: request.headers, caller, signal: abort.signal, upload: raw ? request : null })
        await answer(response, reply, abort)
      })
    } catch (error) {
      if (raw) request.resume()
      if (error instanceof BoardError) send(response, STATUS[error.code], { error: error.message, code: error.code })
      else send(response, 500, { error: (error as Error).message })
    }
  }
}

/** Every endpoint as OpenAPI 3.1: paths, methods, what each does, and the modules as tags. */
function openapi(lab: BoardLab, own: Api, options: GatewayOptions) {
  const described = [...lab.api.list(), ...own.list()]
  const modules = new Map(lab.modules().map(module => [module.id, module.title ?? module.id]))
  const paths: Record<string, Record<string, unknown>> = {}
  for (const item of described) {
    const path = item.path.replace(/:(\w+)/g, '{$1}').replace(/\/\*$/, '/{path}')
    const parameters = [...path.matchAll(/\{(\w+)\}/g)].map(match => ({ name: match[1], in: 'path', required: true, schema: { type: 'string' } }))
    const operation = {
      summary: item.about, tags: [modules.get(item.module) ?? item.module],
      operationId: `${item.method} ${path}`.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, ''),
      ...(parameters.length ? { parameters } : {}),
      responses: { 200: { description: '成功了' }, default: { description: '出错：{error, code?}' } },
    }
    paths[path] = { ...(paths[path] ?? {}), [item.method.toLowerCase()]: operation }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'boardlab daemon', version: options.version ?? 'dev', description: '开发板的锁、复位、串口、启动和实验室接口。' },
    servers: [{ url: '.' }],
    tags: [...modules].map(([id, title]) => ({ name: title, 'x-module': id })),
    paths,
  }
}

async function answer(response: ServerResponse, reply: unknown, abort: AbortController) {
  if (reply instanceof EventStream) return stream(response, reply, abort)
  if (reply instanceof TextReply) {
    response.writeHead(200, { 'Content-Type': reply.type, ...(reply.filename ? { 'Content-Disposition': `attachment; filename="${reply.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"` } : {}) })
    return void response.end(reply.text)
  }
  if (reply instanceof RawReply) {
    response.writeHead(reply.status, reply.headers)
    if (!reply.body) return void response.end()
    // Each chunk as it comes (an event stream stays live), until the caller goes.
    try { for await (const chunk of reply.body) { if (abort.signal.aborted) break; response.write(chunk) } }
    finally { if (!response.writableEnded) response.end() }
    return
  }
  if (reply instanceof FileReply) {
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(reply.path).size) })
    return void createReadStream(reply.path).pipe(response)
  }
  send(response, 200, reply ?? { ok: true })
}

/**
 * An event stream as SSE. A caller that vanished (a proxy keeping the connection, a sleeping laptop) is noticed when it
 * cannot be written to. The keepalive is an event, not a `: comment`: a comment keeps a proxy's connection open but a
 * browser never passes it to the page, so a page could not tell a live stream from a dead one.
 */
async function stream(response: ServerResponse, reply: EventStream, abort: AbortController) {
  // A reverse proxy must pass each event on as it comes: one that buffers holds back the pings too, and a page then
  // takes a quiet stream for a dead one. `X-Accel-Buffering: no` tells nginx; `no-transform` keeps any proxy from
  // compressing it (which buffers too).
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' })
  response.write('retry: 2000\n\n')
  const ping = setInterval(() => {
    if (response.destroyed || !response.writable) return abort.abort()
    response.write(`event: ping\ndata: ${Date.now()}\n\n`)
  }, 15_000)
  const stop = () => clearInterval(ping)
  abort.signal.addEventListener('abort', stop, { once: true })
  response.on('close', stop)
  const emit: Emit = (event, data) => { if (!response.writableEnded) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
  const end = () => { stop(); if (!response.writableEnded) response.end() }
  try { await reply.start(emit, end, abort.signal) }
  catch (error) { emit('error', { message: (error as Error).message }); end() }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) { response.end(); return }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

async function readJson(request: IncomingMessage): Promise<any> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) throw new BoardError('invalid', '请求太大')
    chunks.push(chunk)
  }
  if (!size) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new BoardError('invalid', '请求不是合法 JSON') }
}

/**
 * Commands an older CLI does not know: boardd runs its own CLI with them for the caller, against itself, and streams the
 * output back, so new commands reach every client without updating it. Commands that only make sense on the caller's
 * machine (an interactive console, installing, choosing a boardd, running one) are refused.
 */
export const CLI_LOCAL_ONLY = new Set(['serve', 'install', 'remote', 'console'])
const DOC = /^[a-z0-9][a-z0-9-]{0,39}$/
/** A help page's title: its first `# ` heading, or its name. */
const docTitle = (text: string, name: string) => /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? name

/** `GET /api/docs`, `GET /api/docs/<name>`: the help pages shipped with the distribution, and those a market module brings. */
function docsEndpoints(dir: string | null, fromMarkets?: () => Array<{ name: string, title: string, file: string }>): Endpoint[] {
  const read = (name: string) => {
    const offered = fromMarkets?.().find(page => page.name === name)
    if (offered) return readFileSync(offered.file, 'utf8')
    const file = dir && DOC.test(name) ? join(dir, `${name}.md`) : null
    if (!file || !existsSync(file)) throw new BoardError('not-found', `没有帮助页 ${name}`)
    return readFileSync(file, 'utf8')
  }
  return [{
    method: 'GET', path: '/api/docs', about: '帮助页的列表（name、title）',
    handle: () => ({
      docs: [
        ...(dir && existsSync(dir) ? readdirSync(dir) : []).filter(file => file.endsWith('.md') && DOC.test(file.slice(0, -3))).sort()
          .map(file => { const name = file.slice(0, -3); return { name, title: docTitle(read(name), name) } }),
        ...(fromMarkets?.() ?? []).map(page => ({ name: page.name, title: page.title })),
      ],
    }),
  }, {
    method: 'GET', path: '/api/docs/:name', about: '一页帮助（Markdown）：name、title、text',
    handle: ({ params }) => { const name = String(params.name ?? ''), text = read(name); return { name, title: docTitle(text, name), text } },
  }]
}

/** The run id a client chose (`x-boards-run`), when it is a valid one. */
function runHeader(request: IncomingMessage): string | null { return runId(request.headers) || null }
function runId(headers: Record<string, string | string[] | undefined> | undefined): string {
  const value = headers?.['x-boards-run']
  const id = Array.isArray(value) ? value[0] : value
  return id && RUN_ID.test(id) ? id : ''
}

/** The commands the modules loaded from markets bring, for a CLI that does not have them (`GET /api/cli/commands`). */
function marketCommandsEndpoint(load?: () => Promise<DescribedCommand[]>): Endpoint {
  return {
    method: 'GET', path: '/api/cli/commands', about: '市场模块自带的 boardlab 命令（名字、用法、分组）：本机的 CLI 用它们来列 help 和转发',
    handle: async () => ({ commands: load ? await load() : [] }),
  }
}

function cliEndpoint(options: GatewayOptions): Endpoint {
  return {
    method: 'POST', path: '/api/cli', about: '用 boardd 自己的 boardlab 命令行替调用者跑命令（旧客户端不认识的命令）',
    handle: ({ body, caller, headers }) => {
      const args: unknown = body.args
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new BoardError('invalid', 'args 要是字符串数组')
      if (!options.cli || !options.stateDir) throw new BoardError('invalid', '这个 boardd 不代跑命令')
      const command = (args as string[]).find(arg => !arg.startsWith('-'))
      if (command && CLI_LOCAL_ONLY.has(command)) throw new BoardError('invalid', `boardlab ${command} 要在你自己的机器上跑，请更新本机的 boardlab`)
      if ((args as string[]).some(arg => arg === '--as' || arg.startsWith('--as=') || arg === '--state-dir' || arg.startsWith('--state-dir='))) {
        throw new BoardError('invalid', '代跑的命令以调用者的身份执行，不能带 --as 或 --state-dir')
      }
      // The caller's own lock tokens, for the command to prove a lock it holds: the CLI boardd runs has this machine's
      // state directory, not the caller's, so a lock taken on the caller's machine is otherwise invisible to it. Only
      // the caller's own holder's entries are taken — a token is proof of one person's lock, not a general key.
      const tokens: Record<string, string> = {}
      if (body.tokens && typeof body.tokens === 'object') for (const [key, value] of Object.entries(body.tokens as Record<string, unknown>)) {
        if (typeof value === 'string' && value && key.startsWith(`${caller.holder} `)) tokens[key] = value
      }
      return new EventStream((emit, end, signal) => {
        // The same Node flags as boardd itself (on some CPUs it needs --no-sparkplug to run at all).
        const child = spawn(process.execPath, [...process.execArgv, options.cli!, ...(args as string[]), ...(body.json === true ? ['--json'] : [])], {
          env: { ...process.env, BOARDS_HOLDER: caller.holder, BOARDS_STATE_DIR: options.stateDir, BOARDS_REMOTE: '', BOARDS_PROXIED: '1', BOARDS_RUN: runId(headers), ...(Object.keys(tokens).length ? { BOARDS_LOCK_TOKENS: JSON.stringify(tokens) } : {}), ...(options.marketCli ? { BOARDLAB_MARKET_CLI: options.marketCli } : {}), ...(options.marketSdk ? { BOARDLAB_SDK: options.marketSdk } : {}) },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        child.stdout.setEncoding('utf8').on('data', text => emit('out', { stream: 'stdout', text }))
        child.stderr.setEncoding('utf8').on('data', text => emit('out', { stream: 'stderr', text }))
        signal.addEventListener('abort', () => { if (child.exitCode === null) child.kill('SIGTERM') }, { once: true })
        child.on('close', (code, killed) => {
          if (killed) emit('out', { stream: 'stderr', text: `boardd 那边的命令被信号 ${killed} 结束了\n` })
          emit('exit', { code: code ?? 1, download: null })
          end()
        })
        child.on('error', error => { emit('error', { message: error.message }); end() })
      })
    },
  }
}

/**
 * The frontends boardd serves. `uiDir` is one frontend (its index.html at the top), or several: a directory with
 * `frontends.json` (`{"default": "<name>", "frontends": [{"name", "title"}]}`) and each frontend in `<name>/`. Which one
 * boardd serves is boardd's setting `ui.frontend` (`GET /api/frontends` lists them, `POST /api/frontends?name=` picks
 * one for everyone), else the default; no cookie, so it works the same behind any proxy.
 */
export interface Frontends { default: string, frontends: Array<{ name: string, title: string }> }



export function readFrontends(uiDir: string | null): Frontends | null {
  if (!uiDir) return null
  try {
    const list = JSON.parse(readFileSync(join(uiDir, 'frontends.json'), 'utf8')) as Frontends
    const usable = list.frontends.filter(item => /^[A-Za-z0-9_-]{1,40}$/.test(item.name) && existsSync(join(uiDir, item.name, 'index.html')))
    if (!usable.length) return null
    return { default: usable.some(item => item.name === list.default) ? list.default : usable[0]!.name, frontends: usable }
  } catch { return null }
}

const FRONTEND_SETTING = 'ui.frontend'

function serveStatic(uiDir: string, pathname: string, request: IncomingMessage, response: ServerResponse, roots: Record<string, string> = {}) {
  // A module from a market brings its page part as a file of its own (`/module-ui/<module>/<file>`): served from the
  // market's copy, and only from a directory that module's manifest named, so no other file there is reachable.
  const at = /^\/module-ui\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/(.+)$/.exec(pathname)
  if (at) {
    // Own property only: `roots['constructor']` is Object's, and joining it would throw in the request listener.
    if (!Object.hasOwn(roots, at[1]!)) return send(response, 404, { error: 'not found' })
    return serveInside(roots[at[1]!]!, at[2]!, request, response)
  }
  const file = pathname === '/' ? 'index.html' : pathname.slice(1)
  if (file.includes('..')) return send(response, 404, { error: 'not found' })
  return serveFile(join(uiDir, file), response, undefined, request)
}

/**
 * Serve `name` from inside `root`, and nothing else: the real file (a symlink resolved) must still be under `root`, and
 * a market's `.git` is never served — its config holds the URL and token `boardlab market add` cloned with.
 */
function serveInside(root: string, name: string, request: IncomingMessage, response: ServerResponse) {
  if (name.includes('..')) return send(response, 404, { error: 'not found' })
  let real: string, base: string
  try { real = realpathSync(join(root, name)); base = realpathSync(root) } catch { return send(response, 404, { error: 'not found' }) }
  if (real !== base && !real.startsWith(base.endsWith(sep) ? base : base + sep)) return send(response, 404, { error: 'not found' })
  if (real.split(sep).includes('.git')) return send(response, 404, { error: 'not found' })
  return serveFile(real, response, undefined, request)
}

/**
 * What a static file says about its own life, versioned by its content. A page's scripts were always fetched afresh
 * (`no-store`), so every load re-read the whole 700 KB bundle from boardd over the page's network — and the page's
 * pictures, for which the browser waits beside the rest of the drawing, re-read with them. A file whose URL the page
 * hashes (`main.js?v=<hash>`, as the frontends' build writes it) may be kept for good: its URL changes exactly when the
 * file does, so boardd's update never serves a page a stale script. Everything else (the page itself, a picture with a
 * stable name) is checked with the browser on each load — `no-cache` revalidates, an unchanged file answers 304 with no
 * bytes — and an update, which replaces the file's bytes and so its ETag, reaches the page at once.
 */
const ETAG_OF = new Map<string, { size: number, mtimeMs: number, etag: string }>()
function etagOf(path: string): { etag: string, size: number } | null {
  let stat
  try { stat = statSync(path) } catch { return null }
  if (!stat.isFile()) return null
  const had = ETAG_OF.get(path)
  if (had && had.size === stat.size && had.mtimeMs === stat.mtimeMs) return { etag: had.etag, size: stat.size }
  const etag = `"${createHash('sha1').update(readFileSync(path)).digest('hex').slice(0, 20)}"`
  ETAG_OF.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, etag })
  return { etag, size: stat.size }
}

/**
 * Serve a static file. `versioned` is whether the request's query names the file's content (a frontend's build hashes
 * `main.js`, `styles.css` and `xterm.css` into their URLs): then the file is immutable and the browser keeps it; otherwise
 * the browser revalidates, and an unchanged file is a 304 with no body. A request that already holds the file (`If-None-Match`)
 * is a 304 either way.
 */
function serveFile(path: string, response: ServerResponse, type?: string, request?: IncomingMessage) {
  if (!path || !existsSync(path)) return send(response, 404, { error: 'not found' })
  const meta = etagOf(path)
  if (!meta) return send(response, 404, { error: 'not found' })
  const versioned = /(?:^|&)v=[0-9a-f]{6,40}(?:&|$)/.test(new URL(request?.url ?? '/', 'http://boardd').search.slice(1))
  const cache = versioned ? 'public, max-age=31536000, immutable' : 'no-cache'
  const contentType = type ?? MIME[extname(path)] ?? 'application/octet-stream'
  const headers: Record<string, string> = { 'Content-Type': contentType, 'Cache-Control': cache, ETag: meta.etag }
  if (request?.headers['if-none-match'] === meta.etag) { response.writeHead(304, headers); response.end(); return }
  // The page's own text (its bundle, styles, the page itself) is served compressed to a browser that takes it: the
  // bundle is 700 KB of text, and a line of boardd's network is not a LAN. A picture is already compressed, so it goes
  // as it is. The encoder is asked for once a request needs it; an Accept-Encoding that names nothing boardd writes
  // (or names `identity`) gets the file's own bytes.
  const body = readFileSync(path)
  const gzipped = COMPRESSIBLE.test(extname(path)) && /\bgzip\b/.test(String(request?.headers['accept-encoding'] ?? '')) ? gzipSync(body) : null
  if (gzipped) { headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding' }
  response.writeHead(200, headers)
  response.end(gzipped ?? body)
}
/** The files worth compressing: text a line of boardd's network actually carries many of (a bundle, a stylesheet, a page,
 *  a source map, a market's page script). A picture or a font is compressed already. */
const COMPRESSIBLE = /^\.(?:js|mjs|css|html|map|json|svg|txt|md)$/

/** The page always listens on loopback; extra hosts (such as a Tailscale address) are opt-in. */
export async function serve(lab: BoardLab, options: ServeOptions): Promise<Serving> {
  const listFrontends = () => readFrontends(options.uiDir)
  const current = (list: Frontends) => { const chosen = lab.kernel.setting(FRONTEND_SETTING); return chosen && list.frontends.some(item => item.name === chosen) ? chosen : list.default }
  const api = createApi(lab, { cli: options.cli, stateDir: options.stateDir, docsDir: options.docsDir, version: options.version, revision: options.revision, marketCommands: options.marketCommands, marketCli: options.marketCli, marketSdk: options.marketSdk, marketDocs: options.marketDocs })
  const human = `user:${userInfo().username}`
  const hosts = [...new Set(['127.0.0.1', ...(options.hosts ?? [])])]
  const allowed = new Set([...hosts, 'localhost'].map(host => `${host}:${options.port}`))
  const origins = new Set((options.origins ?? []).map(origin => origin.replace(/\/+$/, '')))

  const events = new Set<ServerResponse>()
  const notices = (response: ServerResponse) => { events.add(response); response.once('close', () => events.delete(response)) }
  // A request is answered or refused, never fatal: whatever a path, a file or an endpoint does, boardd goes on serving.
  const guard = (what: (request: IncomingMessage, response: ServerResponse) => void) => (request: IncomingMessage, response: ServerResponse) => {
    try { what(request, response) }
    catch (error) {
      console.error(`boardd: ${request.method} ${request.url} failed: ${(error as Error)?.stack ?? error}`)
      if (!response.headersSent) send(response, 500, { error: 'internal error' })
      else response.destroy()
    }
  }
  const handle = guard((request: IncomingMessage, response: ServerResponse) => {
    // Refuse rebinding hosts and cross-site writes.
    if (!allowed.has(request.headers.host ?? '')) return send(response, 403, { error: '不接受这个地址的访问' })
    const origin = request.headers.origin
    if (request.method !== 'GET' && origin && !allowed.has(origin.replace(/^https?:\/\//, '')) && !origins.has(origin)) return send(response, 403, { error: '拒绝跨站请求' })
    const pathname = new URL(request.url ?? '/', 'http://boardd').pathname
    options.observe?.(request.method ?? 'GET', pathname)
    if (pathname === '/api/events') notices(response)
    // People on the page name themselves so several of them can queue for one board; the default is the local user.
    const name = String(request.headers[USER_HEADER] ?? '')
    const person = /^[A-Za-z0-9_.@-]{1,40}$/.test(name) ? `user:${name}` : human
    // A remote `boardlab` CLI (through a tunnel or a proxy) acts for an agent of that person: `claude:<session>` and the
    // like. It may not act as some other person.
    const agent = String(request.headers[HOLDER_HEADER] ?? '')
    if (agent && (!AGENT.test(agent) || (agent.startsWith('user:') && agent !== person))) return send(response, 403, { error: `不能以 ${agent} 的身份操作` })
    const holder = agent || person
    // Which frontends there are, which this browser has, and choosing one (it then reloads the page).
    if (pathname === '/api/frontends') {
      const list = listFrontends()
      if (request.method === 'POST') {
        const name = new URL(request.url ?? '/', 'http://boardd').searchParams.get('name') ?? ''
        if (!list?.frontends.some(item => item.name === name)) return send(response, 400, { error: `没有这个前端：${name}` })
        lab.kernel.setSetting(FRONTEND_SETTING, name)
        lab.kernel.record(holder, null, 'frontend', name, true, null, null, { title: '切换前端' })
        return send(response, 200, { current: name })
      }
      return send(response, 200, { ...(list ?? { default: null, frontends: [] }), current: list ? current(list) : null })
    }
    // What a module's part of the page imports as `boardlab/ui`: this boardd's own build of it.
    if (pathname === '/sdk.browser.js') return serveFile(join(options.sdkDir ?? '', 'sdk.browser.js'), response, 'text/javascript; charset=utf-8')
    if (pathname === '/api' || pathname.startsWith('/api/')) return void api(request, response, { holder, local: false })
    if (!options.uiDir) return send(response, 404, { error: '这个 boardd 不带网页（只有 /api）' })
    const frontends = readFrontends(options.uiDir)
    serveStatic(frontends ? join(options.uiDir, current(frontends)) : options.uiDir, pathname, request, response, uiRootsOf(lab.moduleMarkets, lab.plugins().map(plugin => plugin.id)))
  })
  const unix = createServer(guard((request: IncomingMessage, response: ServerResponse) => {
    const pathname = new URL(request.url ?? '/', 'http://boardd').pathname
    options.observe?.(request.method ?? 'GET', pathname)
    if (pathname === '/api/events') notices(response)
    const holder = String(request.headers[HOLDER_HEADER] ?? human)
    void api(request, response, { holder, local: true })
  }))

  // Every connection, counted until it closes: a drained worker exits once none is left. Requests in progress are
  // counted per connection, so the idle ones can be closed (Node's own tracking starts only on a server that listens).
  const open = new Map<Socket, { since: number, requests: number, served: boolean }>()
  const track = (socket: Socket) => { open.set(socket, { since: Date.now(), requests: 0, served: false }); socket.once('close', () => open.delete(socket)) }
  const using = (request: IncomingMessage, response: ServerResponse) => {
    const entry = open.get(request.socket as Socket)
    if (!entry) return
    entry.requests++; entry.served = true
    response.once('close', () => { entry.requests-- })
  }
  unix.on('connection', track)
  unix.on('request', using)
  const http: Server[] = []
  if (options.handed) {
    // A large file (a flash package) may take longer to send than Node's five-minute request limit.
    const server = createServer({ requestTimeout: 0 }, handle)
    server.on('connection', track)
    server.on('request', using)
    http.push(server)
  } else {
    for (const host of hosts) {
      const server = createServer({ requestTimeout: 0 }, handle)
      server.on('connection', track)
      server.on('request', using)
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port, host, resolve) })
      // Port zero asks the OS for a free port: Host validation must use the port actually assigned.
      const address = server.address()
      if (options.port === 0 && address && typeof address === 'object') allowed.add(`${host}:${address.port}`)
      http.push(server)
    }
    // Under a supervisor the socket belongs to the workers together: the supervisor made its directory and removed a
    // stale one before the first worker started it.
    const ownSocket = options.ownSocket ?? true
    if (ownSocket && existsSync(options.socketPath)) unlinkSync(options.socketPath)
    await new Promise<void>(resolve => unix.listen(options.socketPath, resolve))
    if (ownSocket) chmodSync(options.socketPath, 0o600)
  }
  const servers = [...http, unix]
  const stopListening = () => { for (const server of servers) if (server.listening) server.close() }
  const closeServer = (server: Server) => new Promise<void>(done => { server.close(() => done()) })
  return {
    http, unix, stopListening,
    // A connection just handed over has had no time to send its request yet: it is idle only after a few seconds.
    closeIdle: () => { const now = Date.now(); for (const [socket, entry] of open) if (!entry.requests && (entry.served || now - entry.since > 5_000)) socket.destroy() },
    endEvents: () => { for (const response of events) if (!response.writableEnded) response.end() },
    accept: (kind, socket) => { (kind === 'unix' ? unix : http[0]!).emit('connection', socket); socket.resume() },
    connections: () => open.size,
    close: async () => { for (const socket of open.keys()) socket.destroy(); await Promise.all(servers.map(closeServer)) },
  }
}
