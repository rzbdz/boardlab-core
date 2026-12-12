/**
 * The backends boardlab fronts, by instance: this machine, a rack behind a management controller, a fleet of board
 * hosts. Each board is on one of them. Instances with access settings are configured on the page (a "lab"); a listing
 * backend lists its own boards, and boardlab keeps them in step: the list, their leases, their news and free ports.
 */
import { randomUUID } from 'node:crypto'
import type { Board, DiscoveryContext, DiscoveryMethod, DiscoveryValues, LabPorts, LabSettings, Proposal } from '../shared/types.ts'
import { DEFAULT_PACKAGES, DEVICE_PATTERN, deviceFilter, JUMP, noticing, type Backend, type BoardTarget, type BuildMethod, type LabConfig, type LabDevice, type LabFinding, type LabNews, type LabSlots, type Progress } from './backend.ts'
import { transaction } from './db.ts'
import { checkDiscoveryContext, checkedValues, chosenMethod, HOST } from './discovery.ts'
import { customValues, labConfig, missingLabels, readableValues, savedFields } from './labfields.ts'
import { Leases } from './leases.ts'
import { renameBoard } from './rename.ts'
import { BoardError, BusyError, CancelledError } from './errors.ts'
import type { BoardLab } from './lab.ts'
import type { Caller } from './locks.ts'
import { BOARD_NAME, str } from './text.ts'

export interface Instance {
  id: string
  backend: Backend
  /** Configured on the page with access settings and switched on there; the default one has none. */
  configurable: boolean
  /** The kind it was added as, at runtime (see `offer`); null for one a module registered itself. */
  kind: string | null
  /** The module that brought this backend (its id), or null for one boardd's own code registers: a page groups a module's labs under that module's section. */
  owner: string | null
}

/** Re-exported from `labkind.ts` for the callers that already name it here. */
export type { LabKind } from './labkind.ts'
import type { LabKind } from './labkind.ts'

/** A lock target as its backend addresses it, with what reaching the backend takes. */
export interface Route { id: string, backend: Backend, config: LabConfig, target: BoardTarget, isBoard: boolean }

/** Free ports heard this recently are shown without asking the backend again. */
const PORTS_FRESH_MS = 10_000
const NO_CONFIG: LabConfig = { url: '', username: '', password: '', jump: '' }

export class Backends {
  private readonly instances = new Map<string, Instance>()
  /** The instance of boards registered without a backend: this machine's. */
  defaultId = 'local'
  /** What each backend said at the last listing, a lease that could not follow, news streams, ports, discoveries. */
  private readonly devices = new Map<string, LabDevice>()
  /** Backend leases: taken, renewed and given back with each board's lock (see Leases). */
  private readonly leases: Leases
  private readonly watches = new Map<string, () => void>()
  private readonly portCache = new Map<string, { hosts: LabSlots[], at: string | null, error: string | null }>()
  private readonly portRuns = new Map<string, Promise<void>>()
  private readonly discoveries = new Map<string, { running: boolean, line: string, at: string }>()
  private readonly findingStops = new Map<string, AbortController>()

  constructor(private readonly lab: BoardLab) {
    this.leases = new Leases({ kernel: lab.kernel, locks: lab.locks, route: target => this.route(target) })
    lab.locks.addOccupant(target => this.devices.get(target)?.heldBy ?? null)
    lab.locks.addTarget(target => [...this.instances.values()].some(instance => instance.backend.lockTarget?.(target) ?? false))
    lab.locks.addFollower({ binding: true, follow: target => this.leases.follow(target) })
    // A run ended: a lease kept for one that outlived its lock is given back, and a person's forced takeover of the
    // board has had what it was taken for.
    lab.kernel.onIdle(target => { if (!lab.locks.held(target)) lab.locks.stir(target); lab.locks.finishOperation(target) })
    lab.locks.gated = target => { try { return !!this.route(target).backend.serial.gated } catch { return false } }
    lab.boards.addView((board, record) => this.view(board, record))
    lab.proposals.addOwner({ owns: proposal => typeof proposal.change.lab === 'string', resolve: (actor, proposals, decision, given) => this.resolve(actor, proposals, decision, given) })
  }
  // ---------- instances ----------
  register(id: string, backend: Backend, options: { configurable?: boolean, isDefault?: boolean, kind?: string, owner?: string | null } = {}) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) throw new Error(`backend id ${id}`)
    if (this.instances.has(id)) throw new Error(`backend ${id} is registered twice`)
    // A registration made inside a module's setup belongs to that module; the core's own has none.
    const owner = options.owner !== undefined ? options.owner : this.lab.loader.settingId
    this.instances.set(id, { id, backend, configurable: options.configurable ?? true, kind: options.kind ?? null, owner })
    if (options.isDefault) this.defaultId = id
    this.lab.track(() => this.unregister(id))
  }

  /** Take a backend away (its module is going): its boards' live data, leases, ports and news stream go with it. */
  unregister(id: string) {
    if (!this.instances.delete(id)) return
    for (const [name] of this.onLab(id)) this.devices.delete(name)
    for (const cache of [this.leases.errors, this.portCache, this.discoveries]) cache.delete(id)
    this.watches.get(id)?.(); this.watches.delete(id)
    if (this.defaultId === id) this.defaultId = [...this.instances.keys()][0] ?? null
    this.lab.kernel.changed(null)
  }

  // ---------- kinds: labs added at runtime ----------
  private readonly kinds = new Map<string, LabKind>()

  /** A kind is no longer offered (its module is going): its labs added at runtime stay stored, to return with it. */
  withdraw(kind: string) {
    this.kinds.delete(kind)
    for (const [id, instance] of [...this.instances]) if (instance.kind === kind) this.unregister(id)
  }

  /** A module offers a kind of lab; the labs of it added before are made again. */
  offer(kind: LabKind) {
    if (this.kinds.has(kind.kind)) throw new Error(`lab kind ${kind.kind} is offered twice`)
    const module = kind.module !== undefined ? kind.module : this.lab.loader.settingId
    this.kinds.set(kind.kind, { ...kind, module })
    this.lab.track(() => this.withdraw(kind.kind))
    for (const added of this.added()) if (added.kind === kind.kind && !this.instances.has(added.id)) this.register(added.id, kind.create(added.id), { kind: kind.kind, owner: module })
  }

  kindsOffered(): Array<{ kind: string, title: string, about: string, module: string | null }> {
    return [...this.kinds.values()].map(({ kind, title, about, module }) => ({ kind, title, about, module: module ?? null }))
  }

  private added(): Array<{ id: string, kind: string }> {
    try { return JSON.parse(this.lab.kernel.setting('labs.added') ?? '[]') } catch { return [] }
  }

  /** Add a lab of an offered kind; it starts switched off, for its module to set up and switch on. */
  add(actor: string, id: string, kind: string): LabSettings {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) throw new BoardError('invalid', `实验室名只能用字母、数字、横线和下划线，最长 32：${id}`)
    const offered = this.kinds.get(kind)
    if (!offered) throw new BoardError('invalid', `没有这种实验室：${kind}（有：${[...this.kinds.keys()].join('、') || '（无）'}）`)
    if (this.instances.has(id)) throw new BoardError('conflict', `已经有实验室 ${id}`)
    this.register(id, offered.create(id), { kind, owner: offered.module ?? null })
    this.lab.kernel.setSetting('labs.added', JSON.stringify([...this.added(), { id, kind }]))
    this.lab.kernel.record(actor, null, 'lab-add', `${id}（${offered.title}）`, true, null, null, { title: '添加实验室' })
    this.lab.kernel.changed(null)
    return this.labSetting(id)
  }

  /**
   * Remove a lab added at runtime: its boards go, so none may be held, and nothing may run on the lab (an install):
   * `within` names the run on the lab that is itself the removal, which a module's uninstall is.
   */
  async removeLab(actor: string, id: string, options: { within?: boolean } = {}): Promise<void> {
    const instance = this.get(id)
    if (!instance.kind) throw new BoardError('invalid', `实验室 ${id} 是在 boardd 的配置里写的，不能在这里删`)
    const busy = this.lab.kernel.occupied(`lab:${id}`)
    if (busy && !options.within) throw new BoardError('conflict', `实验室 ${id} 正在${busy.label.replace(/中$/, '')}（${busy.by}），等它结束再删`)
    const held = this.heldIn(id)
    if (held) throw new BoardError('locked', `${String(held.board)} 正被 ${String(held.holder)} 使用，放锁以后才能删实验室`)
    this.watches.get(id)?.()
    this.watches.delete(id)
    // Each board's lab lease goes back before its row does: a token left on a deleted row would be a lease nobody gives back.
    for (const name of this.onLab(id).map(([name]) => name)) await this.leases.giveBack(name)
    transaction(this.lab.kernel.db, () => {
      this.dropBoards(id, () => true)
      for (const key of ['enabled', 'url', 'username', 'password', 'jump', 'devices', 'synced_at', 'sync_ok', 'sync_message', 'verified_at', 'verify_ok', 'verify_message', ...Object.keys(this.fields(id)).filter(key => this.fields(id)[key]?.custom).map(key => `field.${key}`)]) this.settings(id).set(key, null)
      this.lab.kernel.setSetting('labs.added', JSON.stringify(this.added().filter(item => item.id !== id)))
    })
    this.instances.delete(id)
    this.lab.kernel.record(actor, null, 'lab-remove', id, true, null, null, { title: '删实验室' })
    this.lab.kernel.changed(null)
  }

  list(): Instance[] { return [...this.instances.values()] }

  get(id: string): Instance {
    const instance = this.instances.get(id)
    if (!instance) throw new BoardError('not-found', `没有实验室 ${id}`)
    return instance
  }

  private configurable(id: string): Instance {
    const instance = this.get(id)
    if (!instance.configurable) throw new BoardError('not-found', `没有实验室 ${id}`)
    return instance
  }

  private settings(id: string) { return this.lab.kernel.settings(`lab.${id}`) }

  private fields(id: string) { return this.get(id).backend.fields ?? {} }

  /** The required settings the instance is missing, by label. */
  private missing(id: string, values: Record<string, string | null>): string[] { return missingLabels(this.fields(id), values) }

  /** The values a driver's own fields have saved now, by key, as the settings hand them to the backend. */
  private custom(id: string): Record<string, string> { return customValues(this.fields(id), this.settings(id)) }

  /** What reaching an instance takes, as configured; it must be switched on. */
  config(id: string): LabConfig {
    const instance = this.get(id)
    if (!instance.configurable) return NO_CONFIG
    const get = this.settings(id).get
    if (get('enabled') !== '1') throw new BoardError('invalid', `实验室 ${id} 没有开启`)
    const url = get('url'), username = get('username'), password = get('password')
    // The driver's own fields, as saved: a lab reached with something the transport does not name reads them here.
    const fields = this.custom(id)
    const missing = this.missing(id, { url, username, password, ...fields })
    if (missing.length) throw new BoardError('invalid', `实验室 ${id} 的${missing.join('、')}没有填`)
    const jump = get('jump') ?? (url && this.fields(id).jump ? instance.backend.defaultJump?.(new URL(url)) ?? '' : '')
    return labConfig({ url: url ?? '', username: username ?? '', password: password ?? '', jump }, fields)
  }

  /** The backend a lock target is on, and how it addresses the target (one of its chips, for a board). */
  route(target: string, die?: string): Route {
    const db = this.lab.kernel.db
    const row = db.prepare('SELECT lab, lab_device, lab_token FROM boards WHERE name=?').get(target)
    if (row) {
      const id = str(row.lab) ?? this.defaultId
      const instance = this.instances.get(id)
      if (!instance) throw new BoardError('invalid', `${target} 所在的后端 ${id} 没有装上`)
      const chip = die
        ? db.prepare('SELECT die, alias, download_usb_path FROM chips WHERE board=? AND die=?').get(target, die)
        : db.prepare('SELECT die, alias, download_usb_path FROM chips WHERE board=? ORDER BY die LIMIT 1').get(target)
      return {
        id, backend: instance.backend, config: this.config(id), isBoard: true,
        // The lease is read when asked: a long run's cancel goes under the token the lab holds then (a lease follower may take a new one).
        target: { board: target, device: str(row.lab_device) ?? target, get lease() { return str(db.prepare('SELECT lab_token FROM boards WHERE name=?').get(target)?.lab_token) }, die: str(chip?.die) ?? die ?? 'die0', usbPath: str(chip?.download_usb_path), port: str(chip?.alias), gate: this.lab.locks.held(target)?.gateToken ?? null },
      }
    }
    const instance = [...this.instances.values()].find(item => item.backend.lockTarget?.(target))
    if (!instance) throw new BoardError('not-found', `没有这块板：${target}`)
    return {
      id: instance.id, backend: instance.backend, config: this.config(instance.id), isBoard: false,
      target: { board: target, device: target, lease: null, die: die ?? 'die0', usbPath: null, port: null, gate: this.lab.locks.held(target)?.gateToken ?? null },
    }
  }

  /** What a board's backend knows about it now: whether its console is up and, for a listed board, the backend's view. */
  private view(board: Board, record: { backend: string, device: string | null }) {
    const instance = this.instances.get(record.backend)
    if (!instance) return
    const device = this.devices.get(board.name)
    if (instance.backend.inventory) {
      // A listed board's console is the backend's serial reader, usable while it has the port open.
      for (const chip of board.chips) chip.online = !!device?.serialConnected
      board.lab = {
        id: instance.id, device: record.device ?? board.name, online: !!device?.online, ip: device?.ip ?? null,
        heldBy: device?.heldBy ?? null, leaseError: this.leases.errors.get(board.name) ?? null,
        leaseLapsedAt: str(this.lab.kernel.db.prepare('SELECT lab_lapsed_at FROM boards WHERE name=?').get(board.name)?.lab_lapsed_at),
        empty: !!device?.empty, slotGone: !!device?.slotGone, canRefresh: !!instance.backend.inventory.refresh && !device?.empty,
        mediaBoot: device?.mediaBoot ? { method: device.mediaBoot.method, available: device.mediaBoot.available, why: device.mediaBoot.why ?? null } : null,
        attention: this.lab.relay.attention(board.name) ?? device?.attention ?? null,
        // The host's own id for an ask it reports with the listing; one boardd saw while a reset ran carries its own.
        attentionRequest: this.lab.relay.request(board.name) ?? device?.attentionRequest ?? null,
        canConfirm: !!instance.backend.relay.confirm,
        sdks: device?.sdks ?? [], progress: this.lab.download.progress(board.name),
        canFlashPackage: !!instance.backend.builds?.flash && !device?.empty,
        packages: instance.backend.builds?.flash && !device?.empty ? instance.backend.builds.accepts ?? DEFAULT_PACKAGES : null,
        canPlan: !!instance.backend.builds?.flash && !!instance.backend.builds.plan && !device?.empty,
        // What its slot can do, as the device's own report says (a local slot's driver; a lab's reset).
        can: device?.can ?? null,
        // Kept for a page loaded before `Board.debug`: a lab reads it where it always did.
        debug: device?.debug ?? null,
      }
    } else if (instance.backend.serial.online) {
      for (const chip of board.chips) {
        chip.online = instance.backend.serial.online({ board: board.name, device: board.name, lease: null, die: chip.die, usbPath: chip.downloadUsbPath, port: chip.alias, gate: null })
      }
    }
    // What can debug it, as its backend reports it: the page's debug row reads this. A backend that lists its boards says
    // so in the listing; one that does not says so for a board of its own (`debugPath`), so a board registered by hand
    // carries a debug path too, not only a lab's.
    const backendBoard = !instance.backend.inventory || instance.backend.lockTarget?.(board.name) === true
    board.debug = device?.debug ?? (backendBoard ? instance.backend.debugPath?.(board.name) ?? null : null)
  }

  /** What the SDK builds a board's backend can boot it with, as last listed (empty: any, or unknown). */
  builds(board: string): string[] { return this.devices.get(board)?.sdks ?? [] }

  /** What a backend reports about builds; empty when it says nothing, and the core keeps the contract's own two. */
  async buildMethods(board: string, sdk: string): Promise<BuildMethod[] | null> {
    const { config, backend } = this.route(board), builds = backend.builds
    return builds?.methods ? builds.methods(config, sdk) : null
  }
  async bootOptions(board: string, sdk: string, method?: string) {
    const { config, backend } = this.route(board), builds = backend.builds
    return { breaks: builds?.breaks ? await builds.breaks(config, sdk, method) : [], variants: builds?.variants ? await builds.variants(config, sdk, method) : [] }
  }
  flashers(board: string) {
    const { config, target, backend } = this.route(board), builds = backend.builds
    return builds?.flashers ? builds.flashers(config, target) : []
  }

  /** Before a board leaves the list: a backend with a registry of its own forgets it there; boards of other listing
   *  backends follow the listing and cannot be removed by hand. The lab's lease goes back first (`giveBack`). */
  async release(actor: string, board: Board): Promise<string | null> {
    if (!board.lab) return null
    const instance = this.get(board.lab.id)
    const remove = instance.backend.inventory?.remove
    if (!remove) throw new BoardError('invalid', `${board.name} 跟着实验室 ${instance.id} 的设置走：改设备范围或关掉实验室`)
    if (board.lab.heldBy) throw new BoardError('locked', `${board.name} 现在由 ${board.lab.heldBy} 直接在实验室主机上占着（不经 boardd）：请先让那边释放`)
    try { await remove(this.config(instance.id), board.lab.device) }
    catch (error) {
      this.lab.kernel.record(actor, board.name, 'remove', instance.id, false, (error as Error).message, null, { title: '移除板子' })
      throw new BoardError('hardware', (error as Error).message)
    }
    this.devices.delete(board.name)
    return instance.id
  }
  /** A board's lab lease, given back before its row goes (removal, its lab removed or disabled). */
  giveBack(board: string): Promise<void> { return this.leases.giveBack(board) }

  // ---------- settings ----------
  labSettings(): LabSettings[] {
    return this.list().filter(instance => instance.configurable).map(({ id, backend, kind: addedAs, owner }) => {
      const { get, flag } = this.settings(id)
      const url = get('url')
      const fields = backend.fields ?? {}
      return {
        id, kind: backend.kind, addedAs, module: owner, about: backend.about ?? '', fields, canDiscover: !!backend.discovery, canRebuild: !!backend.discovery?.rebuild, canRediscover: !!backend.discovery?.rebuild && !!backend.discovery.keepsInUse, canRemove: !!backend.inventory?.remove, canListPorts: !!backend.ports, canRelay: !!backend.channels,
        hosts: [...new Set(this.onLab(id).map(([, device]) => device.host).filter((host): host is string => !!host))].sort(),
        discovery: this.discoveries.get(id) ?? null, busy: this.lab.kernel.occupied(`lab:${id}`) ?? null, enabled: get('enabled') === '1', url, username: get('username'), hasPassword: !!get('password'),
        jump: get('jump'), defaultJump: url && fields.jump ? backend.defaultJump?.(new URL(url)) ?? null : null, devices: get('devices'), values: readableValues(fields, this.settings(id)),
        verifiedAt: get('verified_at'), verifyOk: flag('verify_ok'), verifyMessage: get('verify_message'),
        syncedAt: get('synced_at'), syncOk: flag('sync_ok'), syncMessage: get('sync_message'),
      }
    })
  }

  private labSetting(id: string): LabSettings { return this.labSettings().find(lab => lab.id === id)! }

  /** A held lease on any of the instance's boards here, except those `ignore` names. */
  private heldIn(id: string, ignore: (board: string) => boolean = () => false) {
    return this.lab.kernel.db.prepare(`SELECT leases.board, leases.holder FROM leases JOIN boards ON boards.name = leases.board WHERE boards.lab=? AND leases.status='held'`).all(id)
      .find(row => !ignore(String(row.board)))
  }

  /**
   * Read the board in a slot again after someone swapped it, under its lock. The backend identifies it and updates its
   * record; a new name comes back at the next listing as the same slot's board, which keeps its lock.
   */
  async refresh(board: string, caller: Caller, options: { name?: string | null, rename?: boolean } = {}, signal?: AbortSignal): Promise<{ board: string, message: string }> {
    const lease = this.lab.locks.authorize(board, caller)
    const route = this.route(board)
    const refresh = route.backend.inventory?.refresh
    if (!refresh || !route.isBoard) throw new BoardError('invalid', `${board} 所在的后端 ${route.id} 不能重新读取板子`)
    if (this.devices.get(board)?.empty) throw new BoardError('invalid', `${board} 是空槽位，还没有登记板子：先发现它（boardlab lab discover ${route.id} --slot ${this.devices.get(board)?.slot ?? '<槽位>'}）`)
    if (options.name && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(options.name)) throw new BoardError('invalid', `板名不合法：${options.name}`)
    const detail = options.name ? `改名为 ${options.name}` : options.rename ? '按读到的型号改名' : null
    let out: { device: string, message: string }
    const { notice, done } = this.lab.relay.asking(board, signal)
    try {
      // The backend says what a person is asked to do on the progress it reports (see `Progress`); core forwards it.
      out = await refresh(route.config, route.target, options, noticing(() => {}, ask => notice(ask?.message ?? null, ask?.request ?? null)), signal)
    } catch (error) {
      this.lab.kernel.record(lease.holder, board, 'refresh', detail, false, (error as Error).message, null, { title: '重新读取' })
      throw new BoardError('hardware', (error as Error).message)
    } finally { done() }
    // The name afterwards: the one a person asked for; with `--rename`, the one the backend read the board as; else
    // the board's own. Recorded before re-reading, so the next listing finds the record by its device name too.
    const now = options.name?.trim() || (options.rename ? out.device : board)
    if (now !== board) {
      if (this.lab.boards.exists(now)) throw new BoardError('conflict', `已有板子 ${now}，${board} 没有改名`)
      this.lab.boards.rename(board, now)
      const seen = this.devices.get(board)
      if (seen) { this.devices.delete(board); this.devices.set(now, seen) }
      const failure = this.leases.errors.get(board)
      if (failure !== undefined) { this.leases.errors.delete(board); this.leases.errors.set(now, failure) }
      this.lab.kernel.changed(board)
    }
    if (route.isBoard) this.lab.kernel.db.prepare('UPDATE boards SET lab_device=? WHERE name=?').run(out.device, now)
    await this.sync(route.id).catch(() => {})
    this.lab.kernel.record(lease.holder, now, 'refresh', detail, true, out.message, null, { title: '重新读取' })
    this.lab.boards.setMode(now, 'unknown')
    this.lab.kernel.changed(now)
    return { board: now, message: out.message }
  }

  /**
   * Rename a board everywhere: the backend's own record (a lab's device and console alias, this machine's aliases),
   * boardd's board and chips, its lock, queue, actions and proposals. Only the holder may rename a held board (the lock
   * goes with it) and a busy one cannot be renamed. No lab prefix is added. See rename.ts.
   */
  rename(actor: string, board: string, to: string, caller: Caller): Promise<{ board: string, message: string }> {
    return renameBoard({
      lab: this.lab, devices: this.devices, leaseErrors: this.leases.errors, renaming: board => this.leases.renaming(board),
      route: (target, die) => this.route(target, die), sync: id => this.sync(id), giveBack: board => this.leases.giveBack(board),
    }, actor, board, to, caller)
  }

  /** Save an instance's access and whether boardd uses it. The password is write-only (omit it to keep it;
   *  `clearPassword` forgets it). Enabling checks the access and lists the boards; disabling takes them off the list,
   *  once nobody holds any. */
  async configure(actor: string, id: string, input: { enabled: boolean, url?: string | null, username?: string | null, password?: string | null, clearPassword?: boolean, jump?: string | null, devices?: string | null, fields?: Record<string, string | null> | null }): Promise<LabSettings> {
    this.configurable(id)
    const settings = this.settings(id)
    // The driver's own fields: a key it did not declare is refused, not stored for nobody to read.
    let custom: Record<string, string>
    try { custom = savedFields(this.fields(id), this.custom(id), input.fields) }
    catch (error) { throw new BoardError('invalid', `实验室 ${id}${(error as Error).message}`) }
    let url: string | null = null
    if (input.url?.trim()) {
      let parsed: URL
      try { parsed = new URL(input.url.trim()) } catch { throw new BoardError('invalid', '实验室地址不合法') }
      // http(s), ssh, or a backend's own scheme on them (`name+http:`); never file: or javascript:.
      if (!/^([a-z][a-z0-9.-]*\+)?(https?|ssh):$/.test(parsed.protocol)) throw new BoardError('invalid', '实验室地址须是 http、https 或 ssh')
      url = parsed.toString().replace(/\/$/, '')
    }
    const jump = input.jump?.trim() || null
    if (jump && !JUMP.test(jump)) throw new BoardError('invalid', `跳板机格式不对：${jump}（要写成 user@host 或 user@host:port）`)
    const devices = (input.devices ?? '').split(/[\s,]+/).filter(Boolean)
    const bad = devices.find(item => !DEVICE_PATTERN.test(item))
    if (bad) throw new BoardError('invalid', `设备范围里有不合法的名字：${bad}（只能用字母、数字、点、横线、下划线和 *）`)
    const username = input.username?.trim() || null
    const clear = input.clearPassword === true && !input.password
    const password = input.password || (clear ? null : settings.get('password'))
    const missing = this.missing(id, { url, username, password, ...custom })
    if (input.enabled && missing.length) throw new BoardError('invalid', `开启实验室要先填${missing.join('、')}`)
    if (!input.enabled) {
      const held = this.heldIn(id); if (held) throw new BoardError('locked', `${String(held.board)} 正被 ${String(held.holder)} 使用，放锁以后才能关掉实验室`)
      for (const row of this.lab.kernel.db.prepare('SELECT name FROM boards WHERE lab=? AND lab_token IS NOT NULL').all(id)) await this.leases.giveBack(String(row.name))
    }
    transaction(this.lab.kernel.db, () => {
      settings.set('enabled', input.enabled ? '1' : '0')
      settings.set('url', url)
      settings.set('username', username)
      if (input.password) settings.set('password', input.password)
      else if (clear) settings.set('password', null)
      settings.set('jump', jump)
      for (const key of Object.keys(this.fields(id)).filter(key => this.fields(id)[key]?.custom)) settings.set(`field.${key}`, custom[key] ?? null)
      settings.set('devices', devices.length ? devices.join(' ') : null)
      if (!input.enabled) this.dropBoards(id, () => true)
    })
    // The message names what changed, never a value: a `secret` one is as write-only as the password.
    const secret = Object.keys(input.fields ?? {}).filter(key => this.fields(id)[key]?.secret)
    this.lab.kernel.record(actor, null, 'lab-config', `${id}${input.enabled ? ' 开启' : ' 关闭'}`, true, input.password ? '已更新密码' : clear ? '已去掉密码' : secret.length ? `已更新${secret.map(key => this.fields(id)[key]!.label).join('、')}` : null, null, { title: '配置实验室' })
    this.lab.kernel.changed(null)
    this.follow()
    if (input.enabled) return this.test(actor, id)
    return this.labSetting(id)
  }

  /** Check an instance's access, then list its boards again. */
  async test(actor: string, id: string): Promise<LabSettings> {
    const { backend } = this.configurable(id)
    const config = this.config(id)
    const settings = this.settings(id)
    let ok = true, message: string
    try { message = backend.inventory ? await backend.inventory.verify(config) : '没有可检查的' }
    catch (error) { ok = false; message = (error as Error).message }
    settings.set('verified_at', this.lab.kernel.iso())
    settings.set('verify_ok', ok ? '1' : '0')
    settings.set('verify_message', message)
    this.lab.kernel.record(actor, null, 'lab-test', id, ok, message, null, { title: '验证实验室' })
    // A lab whose jump host is out of reach still has power and consoles.
    await this.sync(id, actor).catch(() => {})
    this.lab.kernel.changed(null)
    return this.labSetting(id)
  }
  // ---------- discovery ----------
  /** The ways an instance can find a board, as its backend reports them: core knows their shape only (see discovery.ts). */
  async discoveryMethods(id: string, context: DiscoveryContext = {}): Promise<DiscoveryMethod[]> {
    const { backend } = this.configurable(id)
    if (!backend.discovery) throw new BoardError('invalid', `实验室 ${id} 不能自己发现板子`)
    checkDiscoveryContext(context)
    return backend.discovery.methods(this.config(id), context)
  }

  /**
   * Have an instance register a board a person described, with one of its `compose` methods (a board whose roles a scan
   * cannot see: a debug path on header pins, a board with no USB). The backend builds the record from the fields; the
   * board appears in its inventory on the next sync. No confirmation: nothing on the board is touched.
   */
  async compose(actor: string, id: string, request: { method: string, values?: DiscoveryValues, host?: string | null, slot?: string | null }): Promise<{ name: string, message: string }> {
    const { backend } = this.configurable(id)
    if (!backend.discovery?.compose) throw new BoardError('invalid', `实验室 ${id} 不能手工登记板子`)
    const context = { host: request.host ?? null, slot: request.slot ?? null }
    checkDiscoveryContext(context)
    const method = chosenMethod(await backend.discovery.methods(this.config(id), context), request.method, id)
    if (!method.compose) throw new BoardError('invalid', `${method.title} 是发现方法，不是手工登记`)
    const values = checkedValues(method, request.values)
    let made: { name: string, message: string }
    try {
      made = await backend.discovery.compose(this.config(id), method.id, values, context)
    } catch (error) {
      // A register that cannot be made is recorded as the failure it was, like every other register.
      this.lab.kernel.record(actor, `${id}-${values.name ?? ''}`, 'lab-compose', method.title, false, (error as Error).message, null, { title: '手工登记板子' })
      throw error
    }
    this.lab.kernel.record(actor, `${id}-${made.name}`, 'lab-compose', method.title, true, made.message, null, { title: '手工登记板子' })
    await this.sync(id, actor).catch(() => {})
    return made
  }

  /**
   * Have an instance look for new boards with one of its reported methods. The backend looks only on what no board
   * uses yet, so boards in use are never touched and held boards do not stop it. It may reset what is plugged into
   * free lines, so it needs confirmation.
   */
  async discover(actor: string, id: string, confirmed: boolean, request: { method: string, values?: DiscoveryValues, host?: string | null, slot?: string | null }): Promise<{ message: string, proposals: number, registered: string[] }> {
    const { backend } = this.configurable(id)
    if (!backend.discovery) throw new BoardError('invalid', `实验室 ${id} 不能自己发现板子`)
    if (!confirmed) throw new BoardError('forbidden', '发现板子可能复位实验室里的板子，需要用户确认')
    const context = { host: request.host ?? null, slot: request.slot ?? null }
    checkDiscoveryContext(context)
    const discovery = backend.discovery
    const method = chosenMethod(await discovery.methods(this.config(id), context), request.method, id)
    if (method.compose) throw new BoardError('invalid', `${method.title} 是手工登记，不是发现方法（用 lab compose）`)
    const values = checkedValues(method, request.values)
    // The slots it looks in show as being discovered: the one named, else the empty ones on the host named.
    const on = this.onLab(id), where = context.slot ?? context.host
    const targets = context.slot ? on.filter(([, device]) => device.slot === context.slot).map(([name]) => name)
      : on.filter(([, device]) => device.empty && (!context.host || device.slot?.startsWith(`${context.host}/`))).map(([name]) => name)
    return this.finding(actor, id, 'lab-discover', targets, method.title, `${method.title}${where ? `（${where}）` : ''}`,
      `${id} ${method.id}${where ? ` ${where}` : ''}`,
      (progress, registered, signal) => discovery.run(this.config(id), method.id, values, context, progress, registered, signal))
  }

  /** Have an instance start one host over after it was re-cabled (`DiscoveryCapability.rebuild`). It forgets that
   *  host's boards, so nobody may hold any of them, empty slots included. `keepInUse` rediscovers instead: boards in
   *  use are kept untouched and only what moved is redone, so it runs while boards on the host are held. */
  async rebuild(actor: string, id: string, confirmed: boolean, host: string, keepInUse = false): Promise<{ message: string, proposals: number, registered: string[] }> {
    const { backend } = this.configurable(id)
    const rebuild = backend.discovery?.rebuild?.bind(backend.discovery)
    if (!rebuild) throw new BoardError('invalid', `实验室 ${id} 不能重建主机`)
    if (keepInUse && !backend.discovery?.keepsInUse) throw new BoardError('invalid', `实验室 ${id} 不能保留在用的板子重新发现，只能整台重建`)
    if (!confirmed) throw new BoardError('forbidden', keepInUse ? '重新发现会复位这台主机上没人用的板子，需要用户确认' : '重建会忘掉这台主机上的板子并复位它们，需要用户确认')
    if (!host || !HOST.test(host)) throw new BoardError('invalid', `主机名不合法：${host || '（空）'}`)
    if (!keepInUse) this.assertNoneHeld(id, name => { const slot = this.devices.get(name)?.slot; return !!slot && !slot.startsWith(`${host}/`) })
    const [start, detail] = keepInUse ? [`开始重新发现 ${host}：保留在用的板子，只重做变动的`, `${id} 重新发现 ${host}`] : [`开始重建 ${host}：按现在的接线重新发现它的板子`, `${id} 重建 ${host}`]
    const targets = this.onLab(id).filter(([name, device]) => device.slot?.startsWith(`${host}/`) && !(keepInUse && (this.lab.locks.held(name) || device.heldBy))).map(([name]) => name)
    const result = await this.finding(actor, id, 'lab-rebuild', targets, keepInUse ? '重新发现中' : '重建中', start, detail,
      (progress, registered, signal) => rebuild(this.config(id), host, progress, registered, { keepInUse }, signal))
    await this.sync(id, actor).catch(() => {})
    return result
  }

  /** The boards of instance `id` here, with what its backend said of each: a board is the lab's by its record, not by its name. */
  private onLab(id: string) {
    const mine = new Set(this.lab.kernel.db.prepare('SELECT name FROM boards WHERE lab=?').all(id).map(row => String((row as { name: unknown }).name)))
    return [...this.devices].filter(([name]) => mine.has(name))
  }

  /** Nobody holds a board of instance `id` that `ignore` does not exempt, here or in the backend. */
  private assertNoneHeld(id: string, ignore: (board: string) => boolean) {
    const held = this.heldIn(id, ignore)
    if (held) throw new BoardError('locked', `${String(held.board)} 正被 ${String(held.holder)} 使用，这会复位板子，未开始`)
    const outside = this.onLab(id).find(([name, device]) => device.heldBy && !ignore(name))
    if (outside) throw new BoardError('locked', `${outside[0]} 现在由 ${outside[1].heldBy} 直接在实验室主机上占着，这会复位板子，未开始`)
  }

  /**
   * Run a backend's search for boards (a discovery or a rebuild): one at a time per instance, its progress on the page,
   * each board it registers listed at once, and what it could not register left as proposals for a person. The boards
   * and slots it may touch (`targets`) show it as their state while it runs, and nothing else starts on them.
   */
  private async finding(actor: string, id: string, kind: string, targets: string[], label: string, start: string, detail: string,
    search: (progress: Progress, registered: (device: string) => void, signal: AbortSignal) => Promise<{ message: string, found: LabFinding[] }>) {
    if (this.discoveries.get(id)?.running) throw new BoardError('conflict', `实验室 ${id} 已经在发现板子`)
    const stop = new AbortController()
    this.findingStops.set(id, stop)
    const report = (line: string, running = true) => {
      this.discoveries.set(id, { running, line, at: this.lab.kernel.iso() })
      this.lab.kernel.changed(null)
    }
    // A search whose method asks a person says so on the progress it reports (see `Progress`); it shows on the lab,
    // as a reset's ask shows on its board.
    const progress = noticing((line: string) => report(line), ask => this.lab.relay.attend(`lab:${id}`, ask?.message ?? null, ask?.request ?? null))
    report(start)
    let result: { message: string, found: LabFinding[] }
    const registered: string[] = []
    // Each board the backend registers as it goes is listed at once, while the search goes on.
    const onRegistered = (device: string) => { registered.push(device); void this.sync(id, actor).catch(() => {}) }
    // A person's cancel and the lock's end both stop it: whichever comes first.
    const run = (line: (text: string) => void, signal: AbortSignal) => search(
      noticing(text => { report(text); line(text) }, progress.notice), onRegistered, AbortSignal.any([signal, stop.signal]))
    // A search stops when it is told to, so the boards it holds can be cancelled one by one too (`Kernel.cancel`).
    try { result = targets.length ? await this.lab.kernel.doing(targets, kind === 'lab-discover' ? 'discover' : 'rebuild', label, actor, run, { cancellable: true }) : await run(() => {}, stop.signal) }
    catch (error) {
      if (error instanceof BusyError) { report(`没开始：${error.message}`, false); this.findingStops.delete(id); throw error }
      if (stop.signal.aborted || error instanceof CancelledError) {
        report('已取消', false)
        this.lab.kernel.record(actor, null, kind, detail, false, '已取消', null, { title: label.replace(/中$/, '') })
        this.findingStops.delete(id)
        throw new CancelledError(`已取消：实验室 ${id} 的发现（已经登记和正在跑的那一步可能还会完成）`)
      }
      report(`失败：${(error as Error).message}`, false)
      this.lab.kernel.record(actor, null, kind, detail, false, (error as Error).message, null, { title: label.replace(/中$/, '') })
      this.findingStops.delete(id)
      throw new BoardError('hardware', (error as Error).message)
    } finally {
      this.findingStops.delete(id)
      // Whatever the search asked of a person is over with it.
      this.lab.relay.attend(`lab:${id}`, null)
    }
    // A new search replaces the instance's earlier proposals.
    const scanId = `lab:${id}:${randomUUID()}`
    transaction(this.lab.kernel.db, () => {
      this.lab.proposals.supersede(proposal => proposal.scanId.startsWith(`lab:${id}:`))
      for (const finding of result.found) {
        const summary = finding.summary + (finding.warnings.length ? `（注意：${finding.warnings.join('；')}）` : '')
        this.lab.proposals.add(scanId, 'new-board', null, null, summary, { lab: id, name: finding.name, finding })
      }
    })
    if (registered.length) await this.sync(id, actor).catch(() => {})
    report(result.message, false)
    this.lab.kernel.record(actor, null, kind, detail, true, result.message, null, { title: label.replace(/中$/, '') })
    this.lab.kernel.changed(null)
    return { message: result.message, proposals: result.found.length, registered }
  }

  /** A discovery or rebuild is running on instance `id`. */
  discovering(id: string): boolean { return !!this.findingStops.get(id) && !!this.discoveries.get(id)?.running }

  /**
   * Have a discovery or rebuild stop: the backend's current step is told to end (the backend's current step is stopped; the
   * host's job may still finish the step it runs). Boards it touched stop showing busy.
   */
  async cancelDiscovery(actor: string, id: string): Promise<{ message: string }> {
    this.configurable(id)
    const stop = this.findingStops.get(id)
    if (!stop || !this.discoveries.get(id)?.running) throw new BoardError('conflict', `实验室 ${id} 没有在找板子`)
    stop.abort(new CancelledError(`已取消：${actor} 取消了实验室 ${id} 的发现`))
    this.lab.kernel.record(actor, null, 'lab-discover-cancel', id, true, null, null, { title: '取消发现' })
    this.lab.kernel.changed(null)
    return { message: `让 ${id} 的发现停下：已经登记和正在进行的那一步会留着，不会影响别的板子` }
  }

  /** Proposals from a discovery: applying registers each board in its backend, under the name given or suggested. */
  private async resolve(actor: string, proposals: Proposal[], decision: 'apply' | 'reject', given: Record<string, string>) {
    const failures: string[] = []
    const touched = new Set<string>()
    for (const proposal of proposals) {
      const id = String(proposal.change.lab)
      const name = (given[proposal.id] ?? String(proposal.change.name)).trim()
      if (decision === 'apply') {
        const { backend } = this.configurable(id)
        if (!backend.discovery) throw new BoardError('invalid', `实验室 ${id} 不能登记板子`)
        if (!DEVICE_PATTERN.test(name) || name.includes('*')) throw new BoardError('invalid', `板名不合法：${name}（只能用字母、数字、点、横线和下划线）`)
        try { await backend.discovery.register(this.config(id), proposal.change.finding as LabFinding, name) }
        catch (error) {
          failures.push(`${name}：${(error as Error).message}`)
          this.lab.kernel.record(actor, `${id}-${name}`, 'proposal-apply', proposal.summary, false, (error as Error).message, null, { title: '应用建议' })
          continue
        }
        touched.add(id)
      }
      this.lab.proposals.mark(proposal.id, decision === 'apply' ? 'applied' : 'rejected')
      this.lab.kernel.record(actor, decision === 'apply' ? `${id}-${name}` : null, `proposal-${decision}`, proposal.summary, true, null, null, { title: decision === 'apply' ? '应用建议' : '拒绝建议' })
    }
    for (const id of touched) await this.sync(id, actor).catch(() => {})
    this.lab.kernel.changed(null)
    if (failures.length) throw new BoardError('hardware', `有板子没能登记：${failures.join('；')}`)
  }
  // ---------- free ports ----------
  /**
   * An instance's free ports by host: serial consoles and download ports no board uses yet. What it said last is returned
   * at once and asked again in the background when older than a few seconds (or always, with `fresh`, which then waits
   * for the answer). Each answer is announced.
   */
  async ports(id: string, options: { fresh?: boolean } = {}): Promise<LabPorts> {
    if (!this.configurable(id).backend.ports) throw new BoardError('invalid', `实验室 ${id} 不列空闲端口`)
    const known = this.portCache.get(id)
    if (options.fresh) await this.refreshPorts(id)
    else if (!known?.at || this.lab.kernel.now() - Date.parse(known.at) > PORTS_FRESH_MS) void this.refreshPorts(id)
    const now = this.portCache.get(id)
    return { hosts: now?.hosts ?? [], at: now?.at ?? null, refreshing: this.portRuns.has(id), error: now?.error ?? null }
  }

  /** Ask an instance for its free ports again; asks already under way are joined. */
  refreshPorts(id: string): Promise<void> {
    const running = this.portRuns.get(id)
    if (running) return running
    const run = (async () => {
      const previous = this.portCache.get(id)
      try { const hosts = await this.configurable(id).backend.ports!.list(this.config(id)); this.portCache.set(id, { hosts, at: this.lab.kernel.iso(), error: null }) }
      catch (error) { this.portCache.set(id, { hosts: previous?.hosts ?? [], at: previous?.at ?? null, error: (error as Error).message }) }
      finally { this.portRuns.delete(id); this.lab.kernel.emit({ type: 'lab-ports', lab: id }) }
    })()
    this.portRuns.set(id, run); this.lab.kernel.emit({ type: 'lab-ports', lab: id })
    return run
  }
  // ---------- listing and news ----------
  /** List every enabled instance's boards again; one that cannot be read keeps what it had. */
  async syncAll(): Promise<void> {
    this.follow()
    for (const lab of this.labSettings().filter(item => item.enabled)) await this.sync(lab.id).catch(() => {})
  }

  /** Follow the news of every enabled instance that has any, and stop following disabled ones (runs at every sync). */
  follow() {
    for (const lab of this.labSettings()) {
      const { backend } = this.get(lab.id), running = this.watches.get(lab.id)
      if (!lab.enabled || !backend.news) { if (running) { running(); this.watches.delete(lab.id) } continue }
      if (running) continue
      let config: LabConfig
      try { config = this.config(lab.id) } catch { continue }
      const stop = backend.news.watch(config, news => this.news(lab.id, news), () => { if (this.watches.get(lab.id) === stop) this.watches.delete(lab.id) })
      this.watches.set(lab.id, stop)
    }
  }

  /** Stop following every instance (boardd is stopping). */
  stopFollowing() { for (const stop of this.watches.values()) stop(); this.watches.clear() }

  /** News: a host's cables changed, so its free ports and boards are asked for again and the page is told. */
  private news(id: string, news: LabNews) {
    // A host announced a change (a board registered or removed, a slot came online): list the boards again.
    if (news.kind === 'hosts') return void this.sync(id).catch(() => {})
    if (this.get(id).backend.ports) void this.refreshPorts(id)
    void this.sync(id).catch(() => {})
    if (news.added.length || news.removed.length) {
      this.lab.kernel.record('boardd', null, 'lab-ports', `${id} ${news.host}`, true, [news.added.length ? `新接上 ${news.added.join(', ')}` : '', news.removed.length ? `拔掉 ${news.removed.join(', ')}` : ''].filter(Boolean).join('；'), null, { title: '接线变化' })
    }
    this.lab.kernel.emit({ type: 'lab-ports', lab: id, host: news.host, added: news.added, removed: news.removed })
  }

  /** List an instance's boards: each in its device range becomes `<instance>-<device>` here (or keeps the name it was
   *  given), with the backend's ports as its chip. Boards that left the range or the backend go, unless held. */
  async sync(id: string, actor = 'boardd'): Promise<void> {
    const { backend } = this.configurable(id)
    if (!backend.inventory) return
    const config = this.config(id)
    const settings = this.settings(id)
    const range = settings.get('devices')
    const status = (ok: boolean, message: string) => {
      settings.set('synced_at', this.lab.kernel.iso())
      settings.set('sync_ok', ok ? '1' : '0')
      settings.set('sync_message', message)
    }
    let all: LabDevice[]
    try { all = await backend.inventory.devices(config) }
    catch (error) {
      status(false, (error as Error).message)
      this.lab.kernel.changed(null)
      throw new BoardError('hardware', (error as Error).message)
    }
    const db = this.lab.kernel.db
    const devices = all.filter(device => deviceFilter(range)(device.name))
    const listing = () => JSON.stringify(db.prepare('SELECT boards.name, chips.serial_path, chips.download_usb_path FROM boards LEFT JOIN chips ON chips.board = boards.name WHERE boards.lab=? ORDER BY boards.name').all(id))
    const known = () => JSON.stringify(this.onLab(id))
    const before = listing(), beforeStatus = known()
    const seen = this.lab.kernel.iso()
    const listed = new Set<string>(), boards = new Map<LabDevice, string>(), clashes: string[] = [], moved: string[] = []
    let kept: string[] = [], gone: Array<[string, Route]> = []
    transaction(db, () => {
      for (const device of devices) {
        const name = `${id}-${device.name}`
        const address = device.address ?? device.name
        // The board this device is: by its slot (a rename cannot change that), else by device name.
        const at = (column: 'lab_slot' | 'lab_device', value: string) => {
          const rows = db.prepare(`SELECT name, lab_empty FROM boards WHERE lab=? AND ${column}=?`).all(id, value) as Array<{ name: string, lab_empty: number }>
          // Two records for one thing means a lock may be on either: say so instead of taking the first one.
          if (rows.length > 1) throw new BoardError('conflict', `${id} 里有两块板子都记着 ${column === 'lab_slot' ? '槽位' : '设备'} ${value}（${rows.map(row => row.name).join('、')}），先给其中一块改名`)
          return rows[0]
        }
        const priorSlot = device.slot ? at('lab_slot', device.slot) : undefined
        // Read from the row: the first listing after a restart has nothing in memory, and must still take the slot.
        const emptySlot = !!priorSlot && Number(priorSlot.lab_empty) === 1
        const recorded = device.slot && !emptySlot ? priorSlot : at('lab_device', address)
        // A record found by its slot is this board even when the backend calls it something else now (a person or
        // the backend renamed the device): only the device name is updated. One found by device name is kept as it
        // is, since a person may have renamed the board here.
        const kept = recorded && BOARD_NAME.test(recorded.name) ? recorded.name : null
        if (!kept && emptySlot && priorSlot && BOARD_NAME.test(name) && !this.lab.boards.exists(name)) {
          this.lab.boards.rename(priorSlot.name, name)
          db.prepare('UPDATE boards SET lab_device=? WHERE name=?').run(address, name)
          this.devices.delete(priorSlot.name); moved.push(`${priorSlot.name} → ${name}`)
        }
        const board = kept ?? name, existing = db.prepare('SELECT lab, lab_device FROM boards WHERE name=?').get(board)
        if (!BOARD_NAME.test(board) || (existing && (existing.lab !== id || (existing.lab_device !== address && !kept)))) { clashes.push(device.name); continue }
        listed.add(board); boards.set(device, board)
        if (kept) db.prepare('UPDATE boards SET lab_device=? WHERE name=?').run(address, board)
        const soc = device.soc?.toLowerCase() ?? null
        db.prepare(`INSERT INTO boards(name, product, soc, source, lab, lab_device, lab_slot, lab_empty, last_seen_at) VALUES(?,?,?,'lab',?,?,?,?,?)
          ON CONFLICT(name) DO UPDATE SET
            product=CASE WHEN boards.product_manual THEN boards.product ELSE COALESCE(excluded.product, boards.product) END,
            soc=CASE WHEN boards.product_manual THEN boards.soc ELSE COALESCE(excluded.soc, boards.soc) END,
            lab_slot=excluded.lab_slot, lab_empty=excluded.lab_empty, last_seen_at=excluded.last_seen_at`)
          .run(board, device.model, soc, id, address, device.slot ?? null, device.empty ? 1 : 0, seen)
        // A download port learned when the board last entered download mode stays until the backend names another.
        this.lab.boards.upsertChip(board, 'die0', { serial_path: device.serialPort, last_seen_at: seen, ...(device.downloadUsbPath ? { download_usb_path: device.downloadUsbPath } : {}) })
      }
      kept = this.dropBoards(id, name => !listed.has(name), gone)
    })
    for (const [name, route] of gone) await this.leases.giveBack(name, route)
    for (const [name] of this.onLab(id)) if (!listed.has(name)) this.devices.delete(name)
    for (const device of devices) {
      const name = boards.get(device) ?? `${id}-${device.name}`
      if (!listed.has(name)) continue
      const before = this.devices.get(name)?.attention ?? null
      this.devices.set(name, device)
      // A reset started outside boardd that waits for a person shows up in the listing; tell the page too.
      if ((device.attention ?? null) !== before && !this.lab.relay.attention(name)) this.lab.kernel.emit({ type: 'attention', board: name, message: device.attention ?? null, holder: this.lab.locks.held(name)?.holder ?? null })
    }
    const message = [`列出 ${listed.size} 块（实验室共 ${all.length} 台${range ? `，范围 ${range}` : ''}）`,
      moved.length && `槽位里换了板子：${moved.join(', ')}`, clashes.length && `和已有的板子重名，没有列出：${clashes.join(', ')}`,
      kept.length && `${kept.join(', ')} 已经不在范围里，有人在用，先留着`].filter(Boolean).join('；')
    status(true, message)
    if (listing() !== before) this.lab.kernel.record(actor, null, 'lab-sync', id, true, message, null, { title: '实验室板子变动' })
    if (listing() !== before || known() !== beforeStatus) this.lab.kernel.changed(null)
    // Keep backend leases alive (a run that outlived its lock keeps one), retry a failed give or take, release ids.
    for (const name of listed) {
      if (this.leases.errors.has(name) || this.route(name).target.lease || this.lab.locks.held(name) || this.lab.kernel.occupied(name)) await this.lab.locks.settle(name)
      if (!this.lab.locks.held(name) && this.lab.locks.queue(name).length) this.lab.locks.promote(name)
    }
  }

  /** Take an instance's boards `drop` names off, except held ones, which are returned. `removed` gets each name taken off with its route (lease read before the row went), whose lease the caller gives back. */
  private dropBoards(id: string, drop: (name: string) => boolean, removed?: Array<[string, Route]>): string[] {
    const held: string[] = [], rows = this.lab.kernel.db.prepare('SELECT name FROM boards WHERE lab=?').all(id)
    for (const row of rows) {
      const name = String(row.name)
      if (!drop(name)) continue
      if (this.lab.locks.held(name)) { held.push(name); continue }
      const route = removed ? (() => { try { const at = this.route(name); return { ...at, target: { ...at.target, lease: at.target.lease } } } catch { return null } })() : null
      this.lab.locks.forget(name); this.lab.boards.drop(name); this.devices.delete(name); if (route) removed!.push([name, route])
    }
    return held
  }
}
