/**
 * The plugin runtime: what a module is, and what happens when it is set up and taken down.
 *
 * A module is one thing — a set of callbacks on the lab's extension points — and nothing more. A module that adds
 * nothing but data (a set of build recipes, a list of hosts) and one that adds a whole backend have the same shape: a
 * function that receives the lab and a context, and registers through that context. What tells them apart is `tags`,
 * for people and for a market's search; nothing in the runtime acts on it.
 *
 * Two rules make a plugin safe to add and to remove:
 *
 * - **Every side effect is undoable.** A registration that goes through the context (`ctx.effect`, `ctx.on`,
 *   `ctx.provide`, and the `ctx.*` registration helpers) keeps how to undo it. Taking a plugin down runs those in
 *   reverse, so its endpoints, views, subscriptions, timers and child processes go with it.
 * - **What it needs is declared, not assumed.** `inject` names the services a plugin needs. Boardd sets a plugin up
 *   only when they are all provided and reports it pending until then; when one goes away, the plugins that injected
 *   it are taken down first, then the one that provided it.
 *
 * The shape is cordis's effect/coeffect split (arXiv:2608.25512), kept to the part boardlab needs: no proxies, no
 * lookup by call stack, no hot module replacement. A service is a value a module holds; a restart is a stop and a
 * start.
 */

/** Undo one registration. Running one twice does nothing the second time. */
export type Dispose = () => void | Promise<void>

/** What a module's setup is given besides the lab. */
export interface PluginContext {
  /** The module's id. */
  readonly id: string
  /** The settings of its entry in boardd's `modules` map, as its catalog entry (or its market) made them. */
  readonly config: Record<string, unknown>
  /** boardd's state directory: where it keeps what outlives a run (its database, files, its own keys). */
  readonly stateDir: string
  /**
   * boardd's configuration file (boardd.json), for a module that changes which modules boardd loads: the market's page
   * installs and uninstalls from it. Null when boardd runs without one (a test, an embedder).
   */
  readonly configFile: string | null
  /**
   * The ids this distribution brings (its catalog). A module that edits which modules boardd loads reads them to know
   * what a configuration naming no module means — boardd's own rule is that it means all of these — and to refuse a
   * market's copy of one: boardd would not start with it selected. Empty when boardd runs without a catalog.
   */
  readonly catalog: string[]
  /**
   * The release boardd serves: which boardlab this module runs in. A module that says where it raised something (a
   * card's footer, a report) names it, and one from a market has no catalog entry to be told through.
   */
  readonly release: { version: string, revision: string }
  /**
   * A file shipped with this release, by its path in the distribution (a bundled tool, a site's tree), or null. A
   * module that installs something from the release it runs in (the CLI, on another machine) needs to find it, and a
   * module from a market has no catalog entry to be given it through. Null when boardd runs without a release tree.
   */
  shipped(path: string): string | null
  /**
   * boardd's timing settings (`timing` in its configuration), for a module that takes some (how long a scan may take):
   * the same ones a distribution's catalog entry is made with.
   */
  readonly timing: Record<string, unknown>
  /** Register a side effect, and the way to undo it (returned by what you register, or returned here). */
  effect(run: () => Dispose | void): Dispose
  /** Listen to an event of the lab; the listener is removed when the plugin is taken down. */
  on(event: string, listener: (payload: unknown) => void): Dispose
  /** Offer a service by name; other modules reach it with `lab.service(name)`. */
  provide<T>(name: string, service: T): T
  /** A service another plugin provides — by convention its API under its id. */
  service<T>(name: string): T
  /** A line in boardd's log, with the module's id in front. */
  log(line: string): void
}

/** A module as boardd loads it: what a catalog entry makes, with its settings already applied. */
export interface Module<Api = unknown> {
  /** Short and stable: other modules name it in `requires`/`inject`, configuration in its module list. */
  id: string
  title: string
  /** One line on what it is, for `boardlab module list`. */
  about?: string
  /**
   * The ids this module had before, oldest last. A lab configured by an old id keeps working: boardd moves the stored
   * kind to `id` before it offers any kind. Only the ids a stored `labs.added` can hold belong here.
   */
  was?: string[]
  /** For search: `content`, `backend`, `own`, a vendor's name… Free text, nothing acts on it. */
  tags?: string[]
  /** Modules that must be set up first, by id. Kept for modules written before `inject`. */
  requires?: string[]
  /** Services it needs before it can be set up (a module's API is its id). */
  inject?: string[]
  /** Services it offers, besides its own API (the same as `ctx.provide` inside `setup`). */
  provide?: string[]
  setup(lab: unknown, ctx: PluginContext): Api
}

/** One module the loader was given, and whether it runs. */
export interface PluginState {
  id: string
  title: string
  about: string
  tags: string[]
  inject: string[]
  provide: string[]
  status: 'active' | 'pending' | 'failed' | 'stopped'
  /** Why it is not active: a service nobody offers, or what went wrong setting it up. */
  why: string | null
}

interface Entry {
  module: Module
  ctx: Context
  api: unknown
  status: PluginState['status']
  why: string | null
}

/** The lab's extension points, as the loader registers and unregisters them. */
export interface Registry {
  endpoint(module: string, endpoint: unknown): Dispose
  view(view: unknown): Dispose
  lockTarget(exists: (target: string) => boolean): Dispose
  lockOccupant(occupant: (target: string) => string | null): Dispose
  lockFollower(follower: unknown): Dispose
  state(part: (you: string) => Record<string, unknown>): Dispose
  history(part: (limit: number) => Record<string, unknown>): Dispose
  service(service: () => Dispose | void): Dispose
  backend(id: string, backend: unknown, options?: { configurable?: boolean, isDefault?: boolean, kind?: string, owner?: string | null }): Dispose
  labKind(kind: unknown): Dispose
  event(event: string, listener: (payload: unknown) => void): Dispose
}

class Context implements PluginContext {
  readonly undo: Dispose[] = []
  /** The service names this module offered, so they are freed with it. */
  readonly provided: string[] = []
  private spent = false

  constructor(readonly id: string, readonly config: Record<string, unknown>, readonly stateDir: string, private readonly loader: Loader) {}
  get configFile(): string | null { return this.loader.options.configFile ?? null }
  get catalog(): string[] { return this.loader.options.catalog ?? [] }
  get release(): { version: string, revision: string } { return this.loader.options.release ?? { version: 'dev', revision: 'dev' } }
  shipped(path: string): string | null { return this.loader.options.shipped?.(path) ?? null }
  get timing(): Record<string, unknown> { return this.loader.options.timing ?? {} }

  /**
   * Take on an undo: with the effect running now (a nested effect belongs to it), or else with the module. `undo` runs
   * at most once; calling it by hand removes it from whichever list it is in.
   */
  private own(undo: Dispose): Dispose {
    const list = this.loader.inEffect ?? this.undo
    let done = false
    const once: Dispose = () => {
      if (done) return
      done = true
      const at = list.indexOf(once)
      if (at >= 0) list.splice(at, 1)
      return undo()
    }
    list.push(once)
    return once
  }

  /** Take on an undo the lab recorded while this context's module was being set up (a direct registration). */
  adopt(undo: Dispose) { this.own(undo) }

  /**
   * Run `run` as one undoable step. What it registers on the lab is undone with it, and so is whatever it returns: a
   * plugin can hand back its undo, or just call `lab.…` and let the lab's own undo be kept for it.
   *
   * What the body registers is undone newest first, then the undo it returned: a body usually opens something first and
   * returns the way to close it, so whatever it set up inside goes before the thing it opened for them.
   */
  effect(run: () => Dispose | void): Dispose {
    if (this.spent) throw new Error(`plugin ${this.id} is not running`)
    const collected: Dispose[] = []
    let given: Dispose | void
    try { given = this.loader.within(run, collected) }
    catch (error) {
      // A body that throws leaves nothing behind: what it registered before throwing is undone now, then the error goes on.
      for (const undo of collected.splice(0).reverse()) { try { const result = undo(); if (result instanceof Promise) result.catch(() => {}) } catch {} }
      throw error
    }
    if (!collected.length && typeof given !== 'function') throw new Error(`plugin ${this.id}: an effect must register something, to undo it later`)
    // Sequential even when an undo is a promise, so an undo that needs the one before it to finish runs after it. One
    // failing undo never stops the rest; the first failure is rethrown once all have run.
    return this.own(async () => {
      let first: unknown = null
      for (const undo of collected.splice(0).reverse()) { try { await undo() } catch (error) { first ??= error } }
      if (typeof given === 'function') { try { await given() } catch (error) { first ??= error } }
      if (first !== null) throw first
    })
  }

  /** Undo everything this plugin registered, newest first; a failing undo never stops the others. */
  async take() {
    if (this.spent) return
    this.spent = true
    for (const undo of this.undo.splice(0).reverse()) {
      try { await undo() } catch (error) { this.loader.report(this.id, error) }
    }
  }

  /**
   * Undo everything this plugin registered, as far as it goes before the first undo that returns a promise: a setup
   * that threw must leave nothing visible to the module set up next, and most undos are synchronous.
   */
  discard() {
    if (this.spent) return
    this.spent = true
    for (const undo of this.undo.splice(0).reverse()) {
      try { const result = undo(); if (result instanceof Promise) result.catch(error => this.loader.report(this.id, error)) } catch (error) { this.loader.report(this.id, error) }
    }
  }

  on(event: string, listener: (payload: unknown) => void): Dispose { return this.effect(() => this.loader.registry.event(event, listener)) }

  provide<T>(name: string, service: T): T {
    if (this.loader.services.has(name)) throw new Error(`service ${name} is provided twice (${this.id})`)
    this.own(() => { this.loader.services.delete(name) })
    this.provided.push(name)
    this.loader.services.set(name, service)
    return service
  }

  service<T>(name: string): T {
    const found = this.loader.services.get(name)
    if (found === undefined) throw new Error(`service ${name} is not provided (needed by ${this.id})`)
    return found as T
  }

  log(line: string) { this.loader.log(this.id, line) }
}

export interface LoaderOptions {
  /** What a module's setup is given: the lab it plugs into. */
  lab: unknown
  /** boardd's state directory, given to every module's context. */
  stateDir: string
  /** boardd's configuration file, for a module that changes which modules boardd loads. */
  configFile?: string | null
  /** The ids this distribution brings, for a module that edits which modules boardd loads (see PluginContext.catalog). */
  catalog?: string[]
  /** The release boardd serves (see PluginContext.release). */
  release?: { version: string, revision: string }
  /** A file shipped with the release (see PluginContext.shipped). */
  shipped?: (path: string) => string | null
  /** boardd's timing settings (see PluginContext.timing). */
  timing?: Record<string, unknown>
  /** How boardd asks for a process that loads what its configuration says now (see BoardLab.reloader). */
  reloader?: (why: string) => Promise<boolean>
  registry: Registry
  /** Where a module's own log lines go. */
  log?: (id: string, line: string) => void
  /** Where a failed setup or undo is reported. */
  report?: (id: string, error: unknown) => void
}

export class Loader {
  readonly services = new Map<string, unknown>()
  readonly options: LoaderOptions
  private readonly entries = new Map<string, Entry>()
  private readonly order: string[] = []
  /** The module being set up right now, if any: what a direct `lab.…` registration is recorded with. */
  private setting: Context | null = null
  /** Its id: what a module's own state is filed under while it is being set up, and never again after. */
  get settingId(): string | null { return this.setting?.id ?? null }

  /**
   * The effects running right now, outermost first: what is registered inside one belongs to it, not to the module, so
   * a nested effect is undone with the effect it was opened in.
   */
  private readonly effects: Dispose[][] = []
  /** The effect running right now, for a nested one to join (see `Context.own`). */
  get inEffect(): Dispose[] | null { return this.effects[0] ?? null }

  /** Record an undo: with the effect running now, or else with the module being set up (see `plugin-registry.ts`). */
  record(undo: Dispose) {
    if (this.effects[0]) this.effects[0].push(undo)
    else this.setting?.adopt(undo)
  }

  /** Run `run`, collecting what it registers on the lab into `collected`. */
  within<T>(run: () => T, collected: Dispose[]): T {
    this.effects.unshift(collected)
    try { return run() } finally { this.effects.shift() }
  }

  constructor(options: LoaderOptions) { this.options = options }

  get registry(): Registry { return this.options.registry }
  log(id: string, line: string) { this.options.log?.(id, line) }
  report(id: string, error: unknown) { if (this.options.report) this.options.report(id, error); else throw error }

  has(id: string): boolean { return this.entries.get(id)?.status === 'active' }

  /** A service by name: a module's API is one, under its id. */
  service<T>(name: string): T {
    const found = this.services.get(name)
    if (found === undefined) throw new Error(`service ${name} is not provided`)
    return found as T
  }

  /** A running module's API. */
  api<T>(id: string): T {
    const entry = this.entries.get(id)
    if (!entry || entry.status !== 'active') throw new Error(`module ${id} is not loaded`)
    return entry.api as T
  }

  /** The services a module needs that nobody offers now. */
  missing(id: string): string[] {
    const entry = this.entries.get(id)
    if (!entry) return []
    const modules = (entry.module.requires ?? []).filter(id => !this.has(id))
    return [...modules, ...(entry.module.inject ?? []).filter(name => !this.services.has(name))]
  }

  /**
   * Set a module up. Its `requires` and `inject` must be offered already (the caller orders them; boardd reports a
   * module whose services are missing as pending). Its registrations go through the context, so `remove` undoes them.
   */
  add(module: Module, config: Record<string, unknown> = {}): unknown {
    if (this.entries.has(module.id)) throw new Error(`module ${module.id} is loaded twice`)
    const missing = [...(module.requires ?? []).filter(id => !this.has(id)), ...(module.inject ?? []).filter(name => !this.services.has(name))]
    const ctx = new Context(module.id, config, this.options.stateDir, this)
    if (missing.length) {
      this.entries.set(module.id, { module, ctx, api: undefined, status: 'pending', why: `needs ${missing.join(', ')}` })
      this.order.push(module.id)
      return undefined
    }
    try {
      const api = this.setup(module, ctx)
      this.entries.set(module.id, { module, ctx, api, status: 'active', why: null })
      this.order.push(module.id)
      // What was waiting for a service this one provides runs now.
      this.resume()
      return api
    } catch (error) {
      // A setup that throws halfway leaves nothing: everything it registered before throwing is undone now, so a
      // module listed as failed is one whose endpoints, backends and services are gone too.
      ctx.discard()
      this.entries.set(module.id, { module, ctx, api: undefined, status: 'failed', why: (error as Error).message })
      this.order.push(module.id)
      this.report(module.id, error)
      return undefined
    }
  }

  /** Run a module's setup with its context current, and offer what it provides (its API under its id, and `provide`). */
  private setup(module: Module, ctx: Context): unknown {
    const outer = this.setting
    this.setting = ctx
    let api: unknown
    try { api = module.setup(this.options.lab, ctx) } finally { this.setting = outer }
    if (api !== undefined && !this.services.has(module.id)) ctx.provide(module.id, api)
    for (const name of module.provide ?? []) if (!this.services.has(name)) ctx.provide(name, api)
    return api
  }

  /** Modules that name `service` in `inject` (a provider may be taken down only after them). */
  private dependentsOf(service: string): string[] {
    return [...this.entries.values()]
      .filter(entry => entry.status === 'active' && (entry.module.inject ?? []).includes(service))
      .map(entry => entry.module.id)
  }

  /** Take a module down: the modules that inject a service it provides, then it. Undoes its registrations in reverse. */
  async remove(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    // Only the services it actually offered decide who has to go first. A name in `provide` that was already taken is
    // not its to withdraw, so a module that declares a service it did not get does not tear down its real provider's users.
    for (const name of entry.ctx.provided) {
      for (const dependent of this.dependentsOf(name)) if (dependent !== id) await this.remove(dependent)
    }
    await entry.ctx.take()
    this.services.delete(id)
    this.entries.delete(id)
    const at = this.order.indexOf(id)
    if (at >= 0) this.order.splice(at, 1)
  }

  /** Take every module down, newest first (boardd stopping). */
  async stop(): Promise<void> {
    for (const id of [...this.order].reverse()) await this.remove(id)
  }

  /** A module that was pending may be set up now (a service it needed arrived): try it again. */
  resume(): void {
    for (const state of this.list()) {
      if (state.status !== 'pending') continue
      const entry = this.entries.get(state.id)!
      if (this.missing(state.id).length) continue
      try {
        entry.api = this.setup(entry.module, entry.ctx)
        entry.status = 'active'
        entry.why = null
      } catch (error) {
        entry.ctx.discard()
        entry.status = 'failed'
        entry.why = (error as Error).message
        this.report(entry.module.id, error)
      }
    }
  }

  list(): PluginState[] {
    return this.order.flatMap(id => {
      const entry = this.entries.get(id)
      if (!entry) return []
      const module = entry.module
      return [{
        id: module.id, title: module.title, about: module.about ?? '', tags: module.tags ?? [],
        inject: module.inject ?? [], provide: module.provide ?? [], status: entry.status, why: entry.why,
      }]
    })
  }
}
