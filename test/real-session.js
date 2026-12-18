import { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader,
  checkSessionLog,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { imageOffloadProjection } from '../src/compaction/image-recovery.js'

/**
 * Minimal SessionData service surface needed by an in-memory ArraySessionData.
 * State projections are optional for the pure meter fallback; tests that need
 * projection-backed reads use a real TokenMeter without registering extra
 * session state.
 */
const memoryDataService = {
  getState() { return undefined },
  getStates() { return { asOfSeq: -1, states: {}, meta: {} } },
  register() { return () => Promise.resolve() },
  read() { return undefined },
}

/** Construct a real installed DSH Session over an empty writable in-memory log. */
export function createRealSession(id = 'real-session') {
  const header = buildSessionHeader(id)
  const log = checkSessionLog(header.id, header, undefined, undefined, 'create')
  const data = new ArraySessionData(log, memoryDataService)
  return Session.fromData(data, { mode: 'create', projections: [imageOffloadProjection] })
}

/** Construct the real installed TokenMeter service with its pure replay fold. */
export function createRealTokenMeter() {
  return new TokenMeter(new Context())
}
