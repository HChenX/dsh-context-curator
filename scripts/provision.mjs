#!/usr/bin/env node
/** Durable attach/detach/status for a local DSH profile composition. */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { detachProfile, inspectProfile, profileDirectory, provisionProfile } from '../src/runtime/provisioning.js'

function usage() {
  console.log('Usage: node scripts/provision.mjs <attach|detach|status> --profile <name> [--dsh-home <dir>]')
  console.log('Attach persistently replaces shipped compaction providers with the curator in one profile.')
  console.log('It refuses a hand-edited cordis.patch.yml and requires restarting DSH before use.')
}

const args = process.argv.slice(2)
const command = args[0]
const option = name => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const profile = option('--profile')
const dshHome = option('--dsh-home') ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
if (!profile) {
  usage()
  process.exitCode = command === undefined ? 0 : 2
} else {
  const directory = profileDirectory(dshHome, profile)
  try {
    if (command === 'status') {
      console.log(JSON.stringify(inspectProfile(directory), null, 2))
    } else if (command === 'attach' || command === 'detach') {
      if (!existsSync(directory)) throw new Error(`profile does not exist: ${directory}`)
      if (command === 'detach') {
        console.log(JSON.stringify(detachProfile(directory), null, 2))
      } else {
        if (!existsSync(path.join(directory, 'node_modules', '@hchenx', 'dsh-context-curator'))) {
          throw new Error('install @hchenx/dsh-context-curator into this profile before attaching it')
        }
        const dump = spawnSync('dsh', ['--profile', profile, '--dump-default-config'], {
          encoding: 'utf8',
          env: { ...process.env, DSH_HOME: dshHome },
          shell: process.platform === 'win32',
        })
        if (dump.status !== 0) {
          throw new Error(`dsh --dump-default-config failed: ${(dump.stderr || dump.stdout || '').trim().slice(0, 500)}`)
        }
        const result = provisionProfile(directory, dump.stdout)
        console.log(JSON.stringify({ profile, ...result, restartRequired: true }, null, 2))
      }
    } else {
      usage()
      process.exitCode = 2
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
