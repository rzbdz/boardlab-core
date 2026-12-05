/**
 * `lab.reloader`: how a boardd asks for a process that loads what its configuration says now, which is what the market's
 * page reads before it tells a person "installed, applying". A boardd started on its own (from source, no supervisor)
 * has nobody to ask, so the field is absent — a module that reads it says "restart me" rather than announcing a reload
 * that will never happen. Under a supervisor the CLI wires `Boardd.reload`, and that is the same field a module sees.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoardd } from '../src/server/main.ts'
import type { CatalogEntry } from '../src/server/catalog.ts'

const dir = mkdtempSync(join(tmpdir(), 'boardlab-reload-'))

const entry: CatalogEntry = {
  id: 'thing', about: 'a module for the test',
  create: () => ({ id: 'thing', title: 'thing', setup: () => {} }),
}

describe('a boardd\'s reloader', () => {
  it('is absent when no supervisor can start a new process, rather than a function that asks nobody', async () => {
    const boardd = await startBoardd({ stateDir: dir, catalog: [entry], modules: ['thing'], port: 0, uiDir: null })
    try {
      expect(boardd.reload).toBeUndefined()
      expect(boardd.lab.reloader).toBeUndefined()
    } finally { await boardd.close() }
  })

  it('is the one the CLI wires: setting Boardd.reload sets the lab\'s field, and clearing it clears both', async () => {
    const boardd = await startBoardd({ stateDir: dir, catalog: [entry], modules: ['thing'], port: 0, uiDir: null })
    try {
      const asked: string[] = []
      boardd.reload = async why => { asked.push(why); return true }
      expect(boardd.lab.reloader).toBe(boardd.reload)
      // A module asks through the lab, which is the field a page's "apply" reads (GET /api/market's canReload).
      await expect(boardd.lab.reloader!('a module was installed')).resolves.toBe(true)
      expect(asked).toEqual(['a module was installed'])
      boardd.reload = undefined
      expect(boardd.lab.reloader).toBeUndefined()
    } finally { await boardd.close() }
  })
})
