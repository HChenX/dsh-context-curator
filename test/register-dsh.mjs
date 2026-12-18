/**
 * Test-only resolver for the installed DSH host packages. A profile install
 * gets this mapping from DSH itself; the source checkout has no node_modules
 * on purpose. Point DSH_ROOT at the installed package in CI.
 */
import { register } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Tests must never fall back to an operator's real ~/.dsh state. Resolve all
// default DSH_HOME paths into a throwaway directory for this test process.
const testHome = mkdtempSync(path.join(os.tmpdir(), 'curator-test-home-'))
process.env.DSH_HOME = testHome
process.on('exit', () => {
  try { rmSync(testHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* temp */ }
})

register('./dsh-hooks.mjs', import.meta.url)
