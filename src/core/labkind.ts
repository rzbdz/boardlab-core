/**
 * A lab kind: how a module offers a kind of lab people add at runtime (on the page or with the CLI) instead of naming
 * them in boardd's configuration. The core keeps the list and makes each one's backend; setting a lab up is its
 * module's own business, through its views and API.
 */
import type { Backend } from './backend.ts'

export interface LabKind {
  kind: string
  title: string
  /** One line on what a lab of this kind is. */
  about: string
  create(id: string): Backend
  /** The module offering it (its id), filled in by `Backends.offer`; null for the core's own. */
  module?: string | null
}
