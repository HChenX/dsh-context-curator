/**
 * Test-only resolver for the installed DSH host packages. A profile install
 * gets this mapping from DSH itself; the source checkout has no node_modules
 * on purpose. Point DSH_ROOT at the installed package in CI.
 */
import { register } from 'node:module'

register('./dsh-hooks.mjs', import.meta.url)
