/** Wire types shared by boardd, the CLI, the web UI and the DSH plugin. */

/**
 * The HTTP API's version. It goes up only for a change an older client cannot live with; boardd keeps serving older
 * clients for the versions it can, and `GET /api/version` lets a client see what it is talking to.
 */
export const API_VERSION = 1

export type LeaseStatus = 'held' | 'released' | 'stolen'
/** What a board is doing: its own system, restarting, or stopped in the boot ROM's download mode. */
export type BoardMode = 'unknown' | 'normal' | 'resetting' | 'download'
export type BoardSource = 'import' | 'scan' | 'manual' | 'lab'

export interface Lease {
  id: string
  board: string
  holder: string
  purpose: string
  startedAt: string
  status: LeaseStatus
  endedAt: string | null
  endReason: string | null
}

/** An agent asking a person to let go of a board's lock: shown on the page until the person answers or 60 s run out. */
export interface YieldRequest {
  id: string
  board: string
  /** The agent waiting for it (`claude:…`). */
  holder: string
  purpose: string
  /** The person holding the lock now. */
  owner: string
  at: string
  /** When it stops waiting, as an ISO time. */
  until: string
}

export interface Waiter { id: string, board: string, holder: string, purpose: string, queuedAt: string }

/**
 * What is being done to a board right now (reset, download mode, boot, discovery, …), from when boardd starts it
 * until it ends: every page and client sees the same in-between state, and another operation on the board waits.
 */
export interface Busy {
  /** The run's id (`Run.id`): what a client that lost its connection follows it by. Absent from an older boardd. */
  id?: string
  kind: string
  /** What a person reads: `复位中`, `发现中`. */
  label: string
  by: string
  since: string
  /** The latest progress line, while there is one. */
  line: string | null
  /**
   * Whether it can be stopped (`POST /api/cancel`): the backend doing it says it honours a cancel. A run that cannot
   * be stopped halfway (writing a backend's settings, say) is not.
   */
  cancellable: boolean
}

/**
 * How a run ended: `interrupted` when boardd restarted while it ran and could not follow it to its end (its backend may
 * still be running it).
 */
export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'

/** One run boardd did to boards (`Busy` while it runs), as its database keeps it. */
export interface Run {
  id: string
  boards: string[]
  kind: string
  label: string
  by: string
  since: string
  /** The latest progress line it showed. */
  line: string | null
  status: RunStatus
  /** Why it failed, was cancelled or interrupted; what it said when it succeeded. */
  message: string | null
  endedAt: string | null
}

export interface Chip {
  board: string
  die: string
  serialPath: string | null
  baud: number
  alias: string | null
  downloadUsbPath: string | null
  usbId: string | null
  lastSeenAt: string | null
  /** The backend has a live connection to this port. */
  online: boolean
  /** Why the backend's input gate does not follow the board's lock, when it does not. */
  gateError: string | null
}

export interface Board {
  name: string
  slot: number | null
  serial: string | null
  product: string | null
  baseMac: string | null
  soc: string | null
  notes: string | null
  source: BoardSource
  mode: BoardMode
  chips: Chip[]
  lease: Lease | null
  waiters: Waiter[]
  /**
   * A person stepping in on the board for one operation, beside its lock's holder (it is not taken from them): the
   * person's holder name, or null. Ends by itself when the operation does.
   */
  stepping?: string | null
  /** What boardd is doing to it right now. */
  busy: Busy | null
  /** The board's current or last run, with how it ended: kept after it ends and across a restart of boardd. */
  run?: Run | null
  lastSeenAt: string | null
  /** The backend instance the board is on: `local` (this machine), or a lab's id. */
  backend: string
  /**
   * The slot it sits in, a second name for it: `slot:5` on this machine, `<lab>/<host>/s3` in a lab. Any command takes
   * it in place of the board's name (`<host>/s3` when no other lab has that host), and a board swapped into the slot
   * keeps the slot's lock, queue and history.
   */
  slotRef: string | null
  /** What the slot this board sits in is called there (`s3`, `5`), as its backend names it; null for a board with no slot. */
  slotLabel?: string | null
  /** Set for a board a backend lists itself (a lab): which lab, its own name for the board, and what it says now. */
  lab: BoardInLab | null
  /**
   * What can debug it, as its backend reports it: the provider's own name, its title and what it offers. A lab lists it
   * with the board (also in `lab.debug`, for an older page); a backend that does not list its boards reports it here
   * too, so every board can carry a debug path, not only a lab's.
   */
  debug?: { provider: string, title?: string, kinds: string[] } | null
}

export interface BoardInLab {
  id: string
  device: string
  /** The lab sees the board's own system running, as of its last listing. */
  online: boolean
  ip: string | null
  /** Someone holds the board in the lab itself, outside boardd; locking waits until they let go. */
  heldBy: string | null
  /** Why the lab's own lease does not follow the board's lock, when it does not. */
  leaseError: string | null
  /**
   * When the lab's own lease (its TTL is the lab's business) ran out while boardd was away and was taken again: the lock
   * is boardd's, but the board may have been driven outside it between then and the renewal. Set once per lock, cleared
   * when the lock ends.
   */
  leaseLapsedAt: string | null
  /** A person is asked to act on the board (press RESET, …); `boards confirm` tells the lab it is done. */
  attention: string | null
  /** The lab's own id for that ask: `confirm` sends it back, so a click after the lab saw the result is harmless. */
  attentionRequest: string | null
  canConfirm: boolean
  /** A slot in the lab with no board registered yet: only its console is there (discover or bind the board). */
  empty: boolean
  /** Its slot's console is gone (adapter unplugged or moved): if the host was re-cabled, rebuild it. */
  slotGone: boolean
  /** The lab can read the board in its slot again after a swap (`boardlab refresh`). */
  canRefresh: boolean
  /**
   * Whether a reset boots the board's own media: `reset` when its download mode is not strapped, the name of the
   * lab's way around the strap when it has one, or null with `why` when a reset leaves it in download mode.
   */
  mediaBoot: { method: string | null, available: boolean, why: string | null } | null
  /** SDKs the lab can boot the board with (`boardlab boot --sdk`), and the line a running one last reported. */
  sdks: string[]
  progress: string | null
  /** The lab can flash the board with a package from a link or a file sent to boardd (`boardlab flash <board> <url|file>`). */
  canFlashPackage: boolean
  /** Which packages it can flash (link schemes, file name endings; none listed is any), when it can. */
  packages: { schemes: string[], suffixes: string[] } | null
  /** The lab can say what a package would write before it flashes it (`boardlab flash --plan`). */
  canPlan?: boolean
  /** The lab can debug it (see `debug`): the provider's name, its title and what it offers. */
  debug?: { provider: string, title?: string, kinds: string[] } | null
  /**
   * What its slot can be asked for, as the backend that drives the slot reports it (see `LabDevice.can`): `reset`
   * and `download`; null when it does not say. What a page gates the buttons by, beside `empty`.
   */
  can?: { reset: boolean, download: boolean } | null
}

/** A remote lab boardd can use. Its boards are listed from the lab once it is enabled; its password is write-only. */
/** One of a lab's access settings as its driver uses it. */
export interface LabField {
  label: string
  placeholder: string | null
  required: boolean
  /**
   * A field the backend itself defines, not one of the transport's own (`url`, `username`, `password`, `jump`): its
   * value is put in `LabConfig.fields` under its key. A lab that is reached with something the transport does not name
   * says so here, and the settings page draws it like the rest. Mark it `secret` when it is a password-like value: then
   * it is saved and handed to the backend like the rest, but never read back to a page (like `password`).
   */
  custom?: boolean
  /** A custom field whose value is write-only: omitted from `LabSettings.values`, and saved without retyping keeps it. */
  secret?: boolean
}
/** The access settings a lab's driver uses, by key; keys it leaves out are hidden. */
export type LabFields = Partial<Record<'url' | 'username' | 'password' | 'jump', LabField>> & Record<string, LabField | undefined>

export interface LabSettings {
  id: string
  kind: string
  /** The kind it was added as at runtime (it can be removed); null for one boardd's configuration names. */
  addedAs: string | null
  /**
   * The module that brought this lab (its id), or null for one boardd's own code registered: the page groups a
   * module's labs under that module's own settings section, instead of giving each lab a section of its own.
   */
  module: string | null
  /** What is being done to the lab itself right now (its module installing it, say): `Kernel.doing` on `lab:<id>`. */
  busy: Busy | null
  /** What using the lab involves, from its driver. */
  about: string
  fields: LabFields
  /** The values of the driver's own fields (`custom` ones), as last saved; a password-like one is not read back. */
  values?: Record<string, string>
  /** The lab can look for new boards itself (`discoverLab`), and forget boards (`removeBoard`). */
  canDiscover: boolean
  /** It can start a host's wiring over after re-cabling (forget its boards and slots, find them all again). */
  canRebuild: boolean
  /** It can rediscover a host: keep the boards in use, forget the ones whose console is gone, search the free consoles. */
  canRediscover: boolean
  canRemove: boolean
  /** The lab can say which of its ports no board uses yet (`labSlots`): what a registration method's choices come from. */
  canListPorts: boolean
  /** The lab's relay controller works a board's relays and buttons one by one (`/api/relay`). */
  canRelay: boolean
  /** The lab's machines its boards are on, as of its last listing. */
  hosts: string[]
  /** The latest line of a discovery that is running, or how the last one ended. */
  discovery: { running: boolean, line: string, at: string } | null
  enabled: boolean
  url: string | null
  username: string | null
  hasPassword: boolean
  /** The jump host as set, and the one used when it is not. */
  jump: string | null
  defaultJump: string | null
  /** Which of the lab's boards to list: names or `*` patterns; empty lists them all. */
  devices: string | null
  verifiedAt: string | null
  verifyOk: boolean | null
  verifyMessage: string | null
  syncedAt: string | null
  syncOk: boolean | null
  syncMessage: string | null
}

export interface Action {
  id: number
  at: string
  actor: string
  board: string | null
  kind: string
  /**
   * What to call it to a person, in the words of whoever recorded it: the core says its own operations in Chinese, and
   * a module (or a backend through a module) gives the title of a kind only it records (`ha-config`, `slot-save`…). A
   * reader shows it as it is, and never has a table of another layer's kinds.
   */
  title?: string | null
  detail: string | null
  ok: boolean
  message: string | null
  /** The action's own payload (a flash's package, say), for a client to re-open what it was; null when it has none. */
  data?: Record<string, unknown> | null
}

/** A firmware file boardd can load: one a release ships in firmware/, or one a module brings. */
export interface Firmware { soc: string, purpose: string, path: string, sha256: string, note: string | null }

/** A proposed inventory change supplied by a distribution module. */
export type ProposalKind = string
export interface Proposal {
  id: string
  scanId: string
  kind: ProposalKind
  board: string | null
  slot: number | null
  summary: string
  change: Record<string, unknown>
  status: 'pending' | 'applied' | 'rejected'
}

/** A module boardd has loaded. */
export interface ModuleInfo { id: string, title: string }

/**
 * A module as boardd loaded it: what it is, what it needs and offers, and whether it runs. A module whose services
 * nobody provides is `pending`, with `why` naming what it waits for; one that failed to set up is `failed`, with what
 * went wrong. Listed for people and agents: `boardlab module list`.
 */
export interface PluginInfo {
  id: string
  title: string
  /** One line on what it is. */
  about: string
  /** Free text for search: `content`, `backend`, a vendor's name… */
  tags: string[]
  /** Services it needs before it can run. */
  inject: string[]
  /** Services it offers. */
  provide: string[]
  status: 'active' | 'pending' | 'failed' | 'stopped'
  /** Why it is not active, or null. */
  why: string | null
}

/**
 * boardd found its database damaged when it started and put a copy in its place (or, with no good copy, started empty):
 * what changed after that copy is gone. Reported in the state until someone acknowledges it.
 */
export interface DatabaseRestore {
  /** When boardd found the file damaged. */
  at: string
  /** The copy it put in its place, or null when no copy was good and it started with an empty database. */
  backup: string | null
  /** Where the damaged file was moved. */
  aside: string
  /** What the check said of it. */
  reason: string
}

/** The whole picture. Modules add their own fields through the generic state-extension hook. */
/** One thing waiting for a person: a board (`<name>`) or a lab (`lab:<id>`), what to do, and the backend's id for it. */
export interface Attention { target: string, message: string, request: string | null }

export interface State {
  boards: Board[]
  labs: LabSettings[]
  firmware: Firmware[]
  proposals: Proposal[]
  modules: ModuleInfo[]
  /**
   * Every module boardd was given, including one that is waiting or failed (see `PluginInfo`). Optional: a boardd older
   * than the plugin runtime does not send it, and a page reads `modules` as it always did.
   */
  plugins?: PluginInfo[]
  you: string
  now: string
  /** Agents waiting for a person to let go of a board they are using. */
  yields: YieldRequest[]
  /**
   * What waits for a person right now, as its backend reported it: a board whose reset button must be pressed, or a
   * lab whose search asks one to act. A page shows these and answers them (`api/confirm`), reading no backend's words.
   */
  attention?: Attention[]
  /** A restore of boardd's database nobody has acknowledged yet (`POST /api/database/acknowledge`), or null. */
  restored?: DatabaseRestore | null
  /** The image markets set up (see `Market`). */
  markets: Market[]
  /**
   * Modules the configuration asked for that could not be loaded: a market entry that does not export a module, one
   * whose dependency is not selected, or a market manifest that names a file it does not carry. A module that fails to
   * import never becomes a plugin, so `plugins` cannot say it; this can. Optional: an older boardd does not send it.
   */
  loadProblems?: LoadProblem[]
}

/** A module the configuration asked for and boardd could not bring up, and why (see `State.loadProblems`). */
export interface LoadProblem {
  /** The module's id, when the manifest offered one (`<market>/<id>` is what `problem` starts with otherwise). */
  id: string | null
  /** The market it was to come from, or null for a problem in a manifest itself. */
  market: string | null
  problem: string
}

/**
 * An image market: somewhere a module reads flashable images from (a repository, directories on a server), set up
 * with what its driver needs. Its driver says what it is; where it reads from is configuration.
 */
export interface Market {
  id: string
  /** The driver's kind, and its title and one line on it. */
  kind: string
  kindTitle: string
  about: string
  /** The name this market goes by on the page. */
  title: string
  /** Who set it up (a module's id, `site`), for people to know where to change it. */
  source: string
}

/** One entry of a market's folder: a folder to open, or an image. `path` is the market's own, `/`-separated. */
export interface MarketEntry {
  path: string
  name: string
  kind: 'folder' | 'image'
  /** The SoC the market files it under, when it knows; null for one it does not (shown for every SoC). */
  soc: string | null
  size?: number | null
  sha256?: string | null
  /** ISO time it was last changed, when the market knows. */
  modified?: string | null
  /** The market's own words on it (`构建 20261116`), shown beside the name. */
  note?: string | null
  /**
   * Where the market wants it in its folder, for entries that are places it was set up with rather than things it
   * found (a configured directory): lower first, before any entry without one; the rest stay newest first.
   */
  order?: number | null
  /** In a listing for a board: why that board's backend cannot take this image, or null when it can. */
  refused?: string | null
}

/** A market folder as boardd lists it: newest first, with when it was read (a minute's cache; `refresh` reads again). */
export interface MarketListing { market: string, path: string, entries: MarketEntry[], readAt: string }

/**
 * A market searched: the images whose name has `text`, wherever they are in it, and nothing else — a folder leads to
 * them by its path. `by` says how it was searched: `folders` read the tree, `index` asked the market's own index; for
 * `folders`, `folders` is how many were read, and for `index`, how many images were found. `partial` says the search
 * stopped short, so an image may be missing.
 */
export interface MarketSearch { market: string, text: string, entries: MarketEntry[], folders: number, by: 'folders' | 'index', partial: boolean, readAt: string }

/**
 * A board an image could be flashed onto: whether it is the caller's already (`mine`), free to lock, or why not. Only
 * boards whose backend takes the image and whose SoC is the image's (or either is unknown) are listed.
 */
export interface MarketTarget { board: string, soc: string | null, mine: boolean, free: boolean, why: string | null }

/** One partition a package writes (or could): where it goes on its medium, and the image it is written from. */
export interface FlashPartition {
  name: string
  /** Bytes from the start of the medium, and the partition's size; null where the table leaves it open (the rest). */
  offset: number | null
  size: number | null
  /** The file in the package it is written from, and that file's size; null for a partition the package does not write. */
  image: string | null
  payload: number | null
  /** It can be chosen on its own (`FlashPackage.partitions`). */
  selectable: boolean
  /**
   * The boot chain's own partition (the vendor's layout may keep it out of a person's usual view): written like any
   * other, and as choosable, but a page says so — a person replacing `rootfs` alone is not usually touching it.
   */
  system?: boolean
}

/** A medium a package lays out (a flash, a disk), in the backend's own words. `kind` groups media (`nor`, `emmc`, and
 * whatever else a backend names) so a page can name the kinds it knows without reading a backend's label; a kind it
 * does not know is shown as it is. */
export interface FlashMedium { id: string, label: string, size: number | null, kind?: string, partitions: FlashPartition[] }

/**
 * What a package would write, as its board's backend reads it. `partial`: the backend can write only some partitions;
 * `notes`: what the reader should know (which layout is written, a choice a person makes by partition, say), in the
 * backend's words.
 */
export interface FlashPlan { package: string, media: FlashMedium[], partial: boolean, notes: string[] }

/**
 * A way a board's backend starts it from a named build (an SDK), as the backend reports it: its id (what `--method`
 * names), what it is called, whether it can do it now and why not, and whether it writes the board's storage.
 */
export interface BuildMethod {
  id: string
  title: string
  about?: string | null
  ready: boolean
  why?: string | null
  writes?: boolean
}

/** A relay, button or line wired to a board, as its backend's relay controller names it (`<board>/power`). */
export interface Channel {
  id: string
  /** Its role on the board (`reset`, `power`, `boot`). */
  label: string
  /** What kind of thing it is, in its controller's words (`relay`, `button`, a line). */
  kind: string
  /** As the controller reads it now (`on`, `off`, `pressed`, …), when it can. */
  state: string | null
  /** What can be done to it: `on`, `off`, `toggle`, `pulse` (relays), `press`, `release`, `click` (buttons). */
  actions: string[]
}
export interface BoardChannels { board: string, supported: boolean, channels: Channel[] }

export interface BoardDetail { board: Board, actions: Action[], leases: Lease[] }

/** One way to debug a board, as its backend reports it (see `core/debug.ts` for the contract). */
export interface DebugPath {
  provider: string
  title?: string
  about?: string
  /** What it offers: `halt`, `run`, `reset`, `step`, `regs`, `trace`, `gdb`, `write`. */
  kinds: string[]
  running: boolean
  endpoint?: string | null
  state?: Array<{ label: string, value: string }>
}
/** What a debug action answered: a line for people and, when it has them, label/value pairs (registers, a state). */
export interface DebugResult { message: string, data?: Array<{ label: string, value: string }> }

/** Opaque input-gate capability supplied by a backend; boardd uses it for its own input. */
export interface LockResult { lease: Lease | null, token: string | null, gateToken: string | null, queued: { position: number } | null }
/** What a sent line did: the console's output, whether `--wait` matched, and the ending that went after the text. */
export interface SendResult { output: string, matched: boolean, eol?: string }

/**
 * Lines of a log, each with its number and its position (both parallel to `lines`). Lines are numbered in order from
 * `base` (0 when absent): the log keeps `total` of them, `base` to `base + total - 1`, so a page can be as long as the
 * log and read only the lines in view. A position is the backend's own name for a line, kept as long as the line is
 * (a number may move when the oldest lines go). A search gives the numbers of its matches in `hits`; a window says
 * whether the log goes on before and after it, and `snapped` when what `at` named was gone and the nearest line was taken.
 */
export interface LogRange {
  lines: string[], matched: number, truncated: boolean
  positions?: string[], numbers?: number[]
  total?: number, base?: number
  hits?: number[], hitsTruncated?: boolean
  at?: string | null, moreBefore?: boolean, moreAfter?: boolean, snapped?: boolean
  /** The boot lines a search asked for (`LogQuery.marks`), in line order. */
  marks?: BootLine[], marksTruncated?: boolean
}
/** One kind of line that opens a boot stage. `stage` orders them within one boot: a lower stage starts a boot. */
export interface BootMark {
  id: string
  /** What a person reads: `U-Boot SPL`, `Linux`. */
  title: string
  pattern: string
  /** `i`: case-blind. */
  flags?: '' | 'i'
  /** Where in a boot this stage comes: 0 for the SoC's boot ROM, higher for each later stage. */
  stage: number
  /**
   * Which kind of stage, for a page to tint it by: the SoC's boot ROM (`rom`, a backend reports its SoC's), the first
   * loader (`spl`), resident firmware (`firmware`: OpenSBI, EDK2), the boot loader (`loader`) and the kernel.
   */
  tone: 'rom' | 'spl' | 'firmware' | 'loader' | 'kernel'
}

/** A boot line found in a log: its line number, which mark, and the line (cut short). */
export interface BootLine { line: number, id: string, text: string }

/** A log as boardd answers: a `LogRange`, and whether it came from the backend's log or the console's buffer. */
export interface LogResult extends LogRange { source: 'backend' | 'buffer' }

/**
 * A console's latest lines (`GET /api/log`), as `/api/console` hands them over: what the board wrote, in order, each
 * with the time the host received it (`times`: milliseconds since the epoch, `null` for a line the console took in
 * before it started watching and nothing timed; `entries` the two together, line by line). `base` is the number of the
 * first line here, so a caller reads one by number with `logs --line`; `total` is how many the console holds for the
 * range asked.
 */
export interface ConsoleTail {
  lines: string[]
  times: Array<number | null>
  entries: Array<{ line: string, at: number | null }>
  base: number
  total: number
}

/** Events pushed on /api/events. Console bytes use /api/console. */
export type CoreEvent =
  | { type: 'changed', board: string | null }
  /** A board is now called something else: anything that kept its name to itself follows. */
  | { type: 'renamed', from: string, to: string }
  | { type: 'lease-stolen', board: string, from: string, by: string, reason: string }
  | { type: 'lease-granted', board: string, holder: string }
  /** A lab's free ports were asked for again, or changed. */
  | { type: 'lab-ports', lab: string, host?: string, added?: string[], removed?: string[] }
  /** A person is asked to act on a board (press RESET, …), or no longer is (message null). */
  | { type: 'attention', board: string, message: string | null, request?: string | null, holder: string | null }
  /** A board's backend lease went back, and the backend ended these sessions with it (a console, a debug server). */
  | { type: 'sessions-stopped', board: string, sessions: string[] }

/** Modules may define additional event names and payloads without changing core. */
export type BoardEvent = CoreEvent | ({ type: string } & Record<string, unknown>)

/** A lab host's ports that no board uses yet. */
export interface LabSlots { host: string, consoles: Array<{ id: string, label: string }>, usb: Array<{ id: string, label: string }> }

/** One input a backend's discovery method needs; a choice's options are the backend's own. */
export interface DiscoveryField {
  id: string
  label: string
  kind: 'text' | 'choice'
  placeholder?: string | null
  initial?: string | null
  required?: boolean
  note?: string | null
  options?: Array<{ value: string, label: string }>
}

/** A way a backend can find a board, reported by the backend: text and fields travel with it, core does not know it. */
export interface DiscoveryMethod {
  id: string
  title: string
  about: string
  fields?: DiscoveryField[]
  /**
   * A board a person describes rather than one a scan found: its roles are neither USB nor a cabled console (a debug
   * path bit-banged on header pins, say), so the backend's `compose` registers it from the fields. A page lists it
   * with the ways to add a board instead of with the scans, and need not ask anyone to confirm a hardware reset.
   */
  compose?: boolean
}

/** What the page knows when it asks for methods: one host, or one empty slot on it. */
export interface DiscoveryContext { host?: string | null, slot?: string | null }

/** A method's field values, by field id. */
export type DiscoveryValues = Record<string, string>

/** A lab's free ports as boardd last heard them: shown at once, refreshed in the background. */
export interface LabPorts { hosts: LabSlots[], at: string | null, refreshing: boolean, error: string | null }

/**
 * What an action's kind is called to a person when whoever recorded it gave no `title` of its own. The core names the
 * kinds it records; a kind recorded by a module (or by a backend through a module) carries the module's own `title`,
 * and a reader shows a kind it has no name for as the kind itself. So a page and the CLI show a module's action in the
 * module's words, and neither carries a table of another layer's words.
 */
export const CORE_ACTIONS: Record<string, string> = {
  lock: '拿锁', unlock: '放锁', queue: '排队', unqueue: '退出排队', steal: '抢锁', 'take-over': '接管一次操作', 'take-over-end': '接管结束',
  yield: '让给 AI', 'yield-request': '请求让出', reset: '复位', download: '进入下载模式', fastboot: '进入下载模式',
  send: '串口输入', 'console-input': '串口交互', stage: '加载镜像', boot: '内存启动', flash: '刷机',
  'flash-package': '刷机包', add: '登记板子', remove: '移除板子', edit: '编辑板子', note: '改备注', rename: '改名',
  confirm: '确认人工操作', cancel: '取消操作', relay: '继电器', refresh: '重新读取', debug: '调试',
  'lab-add': '添加实验室', 'lab-remove': '删实验室', 'lab-config': '配置实验室', 'lab-test': '验证实验室',
  'lab-sync': '实验室板子变动', 'lab-lease': '实验室租约', 'lab-discover': '发现板子', 'lab-discover-cancel': '取消发现',
  'lab-rebuild': '重建主机', 'lab-ports': '接线变化', 'lab-compose': '手工登记板子', 'lab-slot': '槽位换板',
  'proposal-apply': '应用建议', 'proposal-reject': '拒绝建议', file: '文件', frontend: '切换前端',
}

/** What to call an action: its own title when whoever recorded it gave one, else the core's name, else its kind. */
export function actionTitle(action: { kind: string, title?: string | null }): string {
  return action.title?.trim() || CORE_ACTIONS[action.kind] || action.kind
}
