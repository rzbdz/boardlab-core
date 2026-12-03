/**
 * A lab's access settings: the transport's own four (`url`, `username`, `password`, `jump`) and whatever else its driver
 * declares (`custom`), saved in boardd's settings under `lab.<id>` and handed to the backend as one `LabConfig`.
 */
import type { LabFields } from '../shared/types.ts'
import type { LabConfig } from './backend.ts'

/** One lab's saved settings, by key, as boardd's settings store holds them. */
export type Store = { get(key: string): string | null }

/** The values of the fields a driver declares itself, by key, as saved. */
export function customValues(fields: LabFields, store: Store): Record<string, string> {
  const values: Record<string, string> = {}
  for (const [key, field] of Object.entries(fields)) {
    if (!field?.custom) continue
    const value = store.get(`field.${key}`)
    if (value !== null) values[key] = value
  }
  return values
}

/** Those of them a page may read back: a `secret` one is write-only and left out (`hasPassword`-style). */
export function readableValues(fields: LabFields, store: Store): Record<string, string> {
  const values = customValues(fields, store)
  for (const [key, field] of Object.entries(fields)) if (field?.secret) delete values[key]
  return values
}

/** What reaching a lab takes, built from its saved settings; `custom` ones are passed only when some are set. */
export function labConfig(saved: LabConfig, fields: Record<string, string>): LabConfig {
  return { ...saved, ...(Object.keys(fields).length ? { fields } : {}) }
}

/**
 * The values a save leaves the driver's own fields with: a key it did not declare is refused (not stored for nobody to
 * read); null forgets a value, and an empty string on a `secret` one is a form saved without retyping it, so it keeps
 * what it had, like the password.
 */
export function savedFields(fields: LabFields, saved: Record<string, string>, input: Record<string, string | null> | null | undefined): Record<string, string> {
  const declared = Object.keys(fields).filter(key => fields[key]?.custom)
  const unknown = Object.keys(input ?? {}).find(key => !declared.includes(key))
  if (unknown) throw new Error(`没有 ${unknown} 这个设置`)
  const values = { ...saved }
  for (const [key, value] of Object.entries(input ?? {})) {
    if (value === null) delete values[key]
    else if (value === '') { if (!fields[key]?.secret) delete values[key] }
    else values[key] = value
  }
  return values
}

/** The required settings still missing, by label: the transport's four and the driver's own are checked alike. */
export function missingLabels(fields: LabFields, values: Record<string, string | null>): string[] {
  return Object.entries(fields).filter(([key, field]) => field?.required && !values[key]).map(([, field]) => field!.label)
}
