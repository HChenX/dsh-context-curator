import test from 'node:test'
import assert from 'node:assert/strict'
import { planClear, shortPath, stableKey } from '../plan-clear.js'

const RULES = {
  minResultChars: 400,
  maxReplacementsPerPass: 40,
  staleRead: true,
  duplicateCalls: true,
  stalePolls: true,
  excludeTools: [],
  duplicateTools: ['read', 'grep', 'glob'],
  pollTools: ['job_output', 'job_list', 'schedule_list', 'schedule_view'],
}

function result(seq, name, args, chars, extra = {}) {
  return { seq, callId: `c${seq}`, name, args, chars, isError: false, hasNonText: false, turn: 1, ...extra }
}

const RESULTS = [
  result(1, 'read', { file_path: 'src/a.ts' }, 5000),
  result(2, 'read', { file_path: 'src/a.ts' }, 6000),
  result(3, 'read', { file_path: 'src/b.ts' }, 100),
  result(4, 'edit', { file_path: 'src/a.ts' }, 2000),
  result(5, 'grep', { pattern: 'x', path: 'src' }, 3000),
  result(6, 'grep', { pattern: 'x', path: 'src' }, 3000),
  result(7, 'job_output', { job_id: '1' }, 3000),
  result(8, 'job_output', { job_id: '1' }, 3000),
]

test('older reads are superseded by later accesses of the same path', () => {
  const plan = planClear({ results: RESULTS, rules: RULES, currentTurn: 2 })
  const bySeq = new Map(plan.map(item => [item.seq, item]))
  assert.equal(bySeq.get(1)?.reason, 'superseded-read')
  assert.match(bySeq.get(1).replacement, /later read at seq 2/)
  assert.equal(bySeq.get(2)?.reason, 'superseded-read')
  assert.match(bySeq.get(2).replacement, /later edit at seq 4/)
  assert.equal(bySeq.has(3), false, 'small results stay untouched')
})

test('duplicate read-only calls and stale polls collapse to the latest', () => {
  const plan = planClear({ results: RESULTS, rules: RULES, currentTurn: 2 })
  const bySeq = new Map(plan.map(item => [item.seq, item]))
  assert.equal(bySeq.get(5)?.reason, 'duplicate-call')
  assert.equal(bySeq.get(7)?.reason, 'stale-poll')
  assert.equal(bySeq.has(6), false)
  assert.equal(bySeq.has(8), false)
  for (const item of plan) assert.ok(item.replacement.length < item.charsBefore)
})

test('the current turn is never cleared', () => {
  const plan = planClear({ results: RESULTS, rules: RULES, currentTurn: 1 })
  assert.equal(plan.length, 0)
})

test('errors and rich results are skipped', () => {
  const results = [
    result(1, 'read', { file_path: 'a' }, 5000, { isError: true }),
    result(2, 'read', { file_path: 'a' }, 5000, { hasNonText: true }),
    result(3, 'read', { file_path: 'a' }, 5000),
  ]
  const plan = planClear({ results, rules: RULES, currentTurn: 2 })
  assert.equal(plan.length, 0)
})

test('outputs of different jobs are never treated as stale copies', () => {
  const results = [
    result(1, 'job_output', { job_id: 'job-a' }, 5000),
    result(2, 'job_output', { job_id: 'job-b' }, 5000),
    result(3, 'job_output', { job_id: 'job-a' }, 5000),
  ]
  const plan = planClear({ results, rules: RULES, currentTurn: 2 })
  const bySeq = new Map(plan.map(item => [item.seq, item]))
  assert.equal(bySeq.get(1)?.reason, 'stale-poll', 'the older output of job A is stale')
  assert.match(bySeq.get(1).replacement, /latest at seq 3/)
  assert.equal(bySeq.has(2), false, "job B's only output stays")
  assert.equal(bySeq.has(3), false)
})

test('replacement count is capped', () => {
  const plan = planClear({ results: RESULTS, rules: { ...RULES, maxReplacementsPerPass: 2 }, currentTurn: 2 })
  assert.equal(plan.length, 2)
  assert.deepEqual(plan.map(item => item.seq), [1, 2])
})

test('path and key helpers are stable', () => {
  assert.match(shortPath('C:\\work\\deep\\src\\a.ts', 20), /a\.ts$/)
  assert.equal(stableKey({ b: 1, a: 2 }), stableKey({ a: 2, b: 1 }))
})
