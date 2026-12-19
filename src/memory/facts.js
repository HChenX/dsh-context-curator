/**
 * Pure fact semantics and explicit operator operations.
 *
 * Model output can only create unverified candidates. Promotion, pinning,
 * supersession and deletion are explicit operations recorded in the journal
 * audit trail. This module has no DSH imports so the offline operator CLI and
 * the runtime share exactly the same rules.
 */

import { createHash } from 'node:crypto'

const MAX_AUDIT = 2_000
/*
 * Conservatively recognise language that can be proven to be a standing user
 * constraint. This is deliberately not a general natural-language classifier:
 * ambiguous, illustrative, quoted, reported, title-like or descriptive text
 * stays an ordinary request (or an explicit operator-promoted candidate).
 * The structures below are proof patterns, not growing lists of modal words.
 */
// Match apostrophes only at token boundaries so contractions such as don't,
// it's and can't are never mistaken for quoted spans.
const QUOTED_SPAN = /(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|`[^`\n]*`/g
// CommonMark-style fenced code blocks may use any run of at least three
// backticks or tildes. Only a closing run of the same character that is at
// least as long closes the block, so a shorter inner fence (for example ```
// inside a ```` block) is content, not an early terminator. An unclosed fence
// is data through the end of the message. The legacy paired regex below still
// handles inline-style paired triple fences for backwards compatibility; an
// unpaired inline run is ordinary text, never an unclosed block fence.
const FENCE_OPENING = /^( {0,3})(`{3,}|~{3,})(.*)$/
const FENCE_CLOSING = /^( {0,3})(`{3,}|~{3,})[ \t]*$/
const FENCED_CODE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g
// Only a matching closing tag closes a data block. An unclosed data block is
// data through the end of the message as well.
const DATA_BLOCK = /<(context-ledger|compacted-summary|context-memory-unavailable)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi
const UNCLOSED_DATA_BLOCK = /<(?:context-ledger|compacted-summary|context-memory-unavailable)(?:\s[^>]*)?>[\s\S]*$/i
const ATTACHMENT_MARKER = /\[(?:image|file)\s+[^\]]*;?\s*attachment\s+[^\]]*\]/gi

// Reused only after an unambiguous standing/prohibition lead or scope marker.
// Unknown or descriptive verbs remain ordinary requests.
const EN_IMPERATIVE_VERBS = new Set([
  'accept', 'add', 'allow', 'answer', 'ask', 'avoid', 'backup', 'be', 'break', 'check', 'cite', 'clean', 'clear', 'close',
  'commit', 'complete', 'consider', 'continue', 'copy', 'count', 'create', 'delete', 'disable', 'display',
  'do', 'document', 'enable', 'ensure', 'escape', 'exclude', 'exit', 'explain', 'export', 'fail', 'filter', 'finish',
  'follow', 'forbid', 'format', 'get', 'give', 'hide', 'honor', 'honour', 'ignore', 'import', 'include',
  'install', 'invoke', 'keep', 'limit', 'load', 'log', 'maintain', 'make', 'measure', 'migrate', 'move',
  'name', 'omit', 'open', 'pass', 'prefer', 'preserve', 'print', 'prohibit', 'protect', 'push', 'put', 'quote',
  'read', 'record', 'reject', 'remember', 'remove', 'rename', 'replace', 'report', 'require', 'reset', 'respect',
  'respond', 'restore', 'return', 'run', 'sanitize', 'save', 'send', 'set', 'show', 'sort', 'skip', 'start', 'stop',
  'store', 'take', 'tell', 'test', 'track', 'treat', 'truncate', 'update', 'upgrade', 'use', 'validate',
  'verify', 'wait', 'write',
])
const EN_DIRECTIVE_LEAD_PATTERNS = [
  /^(?:please|just|simply|also|then)\b[\s,]*/i,
  /^(?:from now on|from this point (?:on|forward)|going forward|henceforth)\b[\s,]*/i,
  /^(?:remember|be sure|make sure|ensure|try)\s+(?:to|you|that you)\b[\s,]*/i,
  /^(?:you|we)\s+(?:must|should|shall|need\s+to|have\s+to|are\s+to|ought\s+to)\b[\s,]*/i,
  /^(?:i|we)\s+(?:want|need|expect|require|ask)\s+you\s+to\b[\s,]*/i,
  /^(?:i'd|i would)\s+like\s+you\s+to\b[\s,]*/i,
  /^(?:do not|don't)\s+forget\s+to\b[\s,]*/i,
]
const EN_SCOPE_PREFIX = /^(?:from now on|from this point (?:on|forward)|going forward|henceforth|for the long term|for all future|in (?:all|every) future)\b[\s,]*/i
const EN_DURATION_SCOPE = /\b(?:for|over)\s+(?:\d+|[a-z]+)\+?\s+(?:years?|months?)\b/i
const EN_CONDITIONAL_PREFIX = /^(?:if|unless|when|whenever|while|suppose|assuming|as long as)\b/i

const ZH_POLITE_PREFIX = /^(?:请(?:你|您)?(?:务必|一定|必须|确保|保证|记得|记住)?|您请|务必|一定|必须|千万要?|一定要|记住)/
const ZH_SCOPE_PREFIX = /^(?:从此以后|从今以后|从今往后|今后都?|以后都?|往后|长期)/
const ZH_LINK_PREFIX = /^(?:并且|并|而且|同时|另外|然后|还有)/
const ZH_SUBJECT_MODAL = /^(?:你们|你|您)(?:要|必须|需要)/
const ZH_STANDING_MARKER = /^(?:永远|始终|永久|一律|每次都?)(?:要|必须)?/
const ZH_ACTION_PREFIX = /^(?:不要|不得|禁止|避免|切勿|勿|保留|保持|使用|采用|遵守|执行|确保|保证|记住|记得|记录|保存|删除|移除|修改|更新|运行|测试|提交|推送|添加|增加|写|读|用|检查|验证|优先|选择|开启|关闭|启用|禁用|维护|坚持|处理|报告|引用)/

/**
 * Remove CommonMark-style fenced code blocks, honouring variable fence
 * lengths. Lines are scanned instead of matched with a non-greedy regex so an
 * inner ``` inside a ```` block cannot close the outer fence. An opener with
 * no matching closing fence removes everything through the end of the text.
 */
function stripFencedBlocks(text) {
  const lines = String(text).split(/\r\n?|\n/)
  const kept = []
  for (let index = 0; index < lines.length; index += 1) {
    const opening = FENCE_OPENING.exec(lines[index])
    if (opening === null) {
      kept.push(lines[index])
      continue
    }
    const marker = opening[2]
    const character = marker[0]
    // CommonMark: a backtick fence's info string may not contain a backtick.
    // Such a line is ordinary inline-code text, not a block opener.
    if (character === '`' && opening[3].includes('`')) {
      kept.push(lines[index])
      continue
    }
    let closing = -1
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = FENCE_CLOSING.exec(lines[next])
      if (candidate !== null && candidate[2][0] === character
        && candidate[2].length >= marker.length) {
        closing = next
        break
      }
    }
    // Unclosed fence: everything from the opener to the end is code/data.
    if (closing === -1) return kept.join('\n')
    index = closing
  }
  return kept.join('\n')
}

/** CommonMark indentation columns, expanding tabs to the next 4-column stop. */
function indentationColumns(line) {
  let columns = 0
  for (const character of line) {
    if (character === ' ') columns += 1
    else if (character === '\t') columns += 4 - (columns % 4)
    else break
  }
  return columns
}

function sanitizeUserText(text) {
  return stripFencedBlocks(String(text ?? '').replace(/\r\n?/g, '\n'))
    .replace(FENCED_CODE, ' ')
    .replace(DATA_BLOCK, ' ')
    .replace(UNCLOSED_DATA_BLOCK, ' ')
    .replace(QUOTED_SPAN, ' ')
    .replace(ATTACHMENT_MARKER, ' ')
    .split(/\r?\n/)
    .filter(line => !/^\s*>/.test(line))
    // Markdown indented code blocks are pasted data, even without a fence,
    // and are never promoted to standing instructions. Indentation is measured
    // in columns with CommonMark tab stops (a tab advances to the next
    // multiple of four), so " \t" and "  \t" are four-column indentation.
    .filter(line => indentationColumns(line) < 4)
    .join('\n')
    .replace(/\bnever[\s-]*mind\b/gi, ' ')
    .trim()
}

function stripEnglishDirectiveLeads(text) {
  let rest = text.trim()
  let changed = true
  while (changed && rest.length > 0) {
    changed = false
    for (const pattern of EN_DIRECTIVE_LEAD_PATTERNS) {
      const next = rest.replace(pattern, '')
      if (next !== rest) {
        rest = next.replace(/^[\s,]+/, '')
        changed = true
      }
    }
  }
  return rest
}

function isPlausibleStandingVerb(token) {
  if (typeof token !== 'string' || token.length === 0) return false
  // Capitalised words after always/never are titles/proper nouns in practice
  // ("Never Enough", "Always Alice"); only a lower-case known imperative is
  // accepted. Inflected descriptions ("runs", "fails") are not in this set.
  if (/^[A-Z]/.test(token)) return false
  return EN_IMPERATIVE_VERBS.has(token.toLowerCase())
}

function isEnglishDirectiveClause(clause) {
  const value = clause.trim().replace(/^[\s,;:]+/, '')
  if (value.length === 0) return false
  if (hasEnglishStandingCommand(value)) return true
  const rest = stripEnglishDirectiveLeads(value)
  if (rest.length === 0) return false
  if (/^(?:do not|don['’]t)\s+[A-Za-z]/i.test(rest)) return true
  const first = /^([A-Za-z][A-Za-z'’-]*)/.exec(rest)?.[1]
  return first !== undefined && EN_IMPERATIVE_VERBS.has(first.toLowerCase())
}

function isEnglishDirectiveLead(lead) {
  if (lead.length === 0) return true
  if (stripEnglishDirectiveLeads(lead).length === 0) return true
  const coordinated = /^(.+?)[\s,]+(?:and|but|then)$/i.exec(lead.trim())
  return coordinated !== null && isEnglishDirectiveClause(coordinated[1])
}

function englishSegments(text) {
  const segments = []
  for (const sentence of text.split(/[.!?;\n]+/)) {
    for (const part of sentence.split(/\s+but\s+/i)) {
      const trimmed = part.trim()
      if (trimmed.length > 0) segments.push(trimmed)
    }
  }
  return segments
}

function hasEnglishStandingCommand(segment) {
  const standing = /\b(always|never)\b/gi
  let match
  while ((match = standing.exec(segment)) !== null) {
    const lead = segment.slice(0, match.index).replace(/\s+/g, ' ').trim()
    if (!isEnglishDirectiveLead(lead)) continue
    let after = segment.slice(match.index + match[0].length)
    after = after.replace(/^[\s,]+/, '')
    // "Never, ever delete..." / "Never ever delete..." both remain commands.
    if (/^ever\b/i.test(after)) after = after.replace(/^ever\b[\s,]*/i, '')
    const next = /^([A-Za-z][A-Za-z'’-]*)/.exec(after)
    if (next === null || !isPlausibleStandingVerb(next[1])) continue
    return true
  }
  const prohibition = /\b(?:do\s+not|don['’]t)\s+ever\b/gi
  while ((match = prohibition.exec(segment)) !== null) {
    const lead = segment.slice(0, match.index).replace(/\s+/g, ' ').trim()
    if (!isEnglishDirectiveLead(lead)) continue
    const next = /^\s*([A-Za-z][A-Za-z'’-]*)/.exec(segment.slice(match.index + match[0].length))
    if (next === null || !isPlausibleStandingVerb(next[1])) continue
    return true
  }
  return false
}

function hasEnglishScopedDirective(text) {
  const trimmed = text.trim()
  const declaration = /^\s*(?:this|here)\s+is\s+(?:a|an|my|our)?\s*(?:standing|permanent|long-term)\s+(?:rule|instruction|policy|constraint|requirement)\s*[:：-]?\s*/i.exec(trimmed)
  if (declaration !== null) {
    const rest = trimmed.slice(declaration[0].length)
    if (isEnglishDirectiveClause(rest)) return true
  }
  if (EN_CONDITIONAL_PREFIX.test(trimmed)) return false
  const scoped = EN_SCOPE_PREFIX.exec(trimmed)
  if (scoped !== null && isEnglishDirectiveClause(trimmed.slice(scoped[0].length))) return true
  if (EN_DURATION_SCOPE.test(trimmed) && isEnglishDirectiveClause(trimmed)) return true
  return false
}

function hasChineseStandingCommand(text) {
  for (const rawClause of text.split(/[。！？；;!?\n]+/)) {
    let rest = rawClause.trim()
    if (rest.length === 0) continue
    let sawScope = false
    let changed = true
    while (changed && rest.length > 0) {
      changed = false
      for (const [pattern, isScope] of [
        [ZH_POLITE_PREFIX, false],
        [ZH_SUBJECT_MODAL, false],
        [ZH_SCOPE_PREFIX, true],
        [ZH_LINK_PREFIX, false],
      ]) {
        const next = rest.replace(pattern, '')
        if (next !== rest) {
          rest = next.replace(/^[\s，,：:、]+/, '')
          if (isScope) sawScope = true
          changed = true
        }
      }
    }
    const marker = ZH_STANDING_MARKER.exec(rest)
    if (marker !== null) {
      rest = rest.slice(marker[0].length).replace(/^[\s，,：:、]+/, '')
    } else if (sawScope) {
      // "以后都使用..." is a scoped imperative; require an explicit action
      // prefix rather than accepting any trailing noun/description.
    } else {
      continue
    }
    if (rest.length === 0 || /^[，,。.!！?？;；:：、]/.test(rest)) continue
    if (/^(?:我|你|他|她|它|我们|你们|他们|她们|这|那|这个|那个|服务|系统|程序|工具)/.test(rest)) continue
    if (!ZH_ACTION_PREFIX.test(rest)) continue
    return true
  }
  return false
}

export function digestFact(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 20)
}

/**
 * Deterministic, intentionally conservative extraction rule for user
 * messages. Only a provable standing user constraint becomes long-term
 * memory; quoted/reported/title/descriptive text and uncertain natural
 * language stay ordinary requests (or explicit operator-promoted
 * candidates). Ambiguity is a request, never a guessed directive.
 */
export function classifyUserText(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) return { kind: 'request', constraint: false, reason: 'empty' }
  // Reported diagnostics, quoted snippets, code fences, context blocks and
  // attachment marker text are data, not the user adopting their wording as a
  // permanent instruction.
  // Preserve leading indentation for the code-block classifier; `value` is
  // trimmed only for the empty check above. sanitizeUserText trims its result.
  const normalized = sanitizeUserText(String(text ?? ''))
  if (normalized.length === 0) {
    return { kind: 'request', constraint: false, reason: 'quoted-or-data-only' }
  }
  const constraint = englishSegments(normalized).some(segment => (
    hasEnglishStandingCommand(segment) || hasEnglishScopedDirective(segment)
  ))
    || hasChineseStandingCommand(normalized)
  return constraint
    ? { kind: 'directive', constraint: true, reason: 'explicit-standing-language' }
    : { kind: 'request', constraint: false, reason: 'ordinary-request' }
}

function appendAudit(journal, operation, options = {}) {
  if (!Array.isArray(journal.audit)) journal.audit = []
  // The audit list is capped at MAX_AUDIT, so its length alone is not
  // monotonic: after trimming, `audit.length + 1` would reissue ids that
  // already exist. The dropped counter carries the trimmed prefix, so
  // dropped + length + 1 stays unique for the journal's lifetime.
  const dropped = Number.isSafeInteger(journal.auditDropped) && journal.auditDropped >= 0
    ? journal.auditDropped
    : 0
  const record = {
    id: `A-${dropped + journal.audit.length + 1}-${digestFact(`${Date.now()}-${Math.random()}`)}`,
    at: new Date().toISOString(),
    actor: options.actor ?? 'user',
    op: operation.op,
    factId: operation.factId ?? operation.id ?? null,
    reason: typeof operation.reason === 'string' ? operation.reason.slice(0, 500) : undefined,
    before: operation.before,
    after: operation.after,
  }
  journal.audit.push(record)
  if (journal.audit.length > MAX_AUDIT) {
    journal.auditDropped = dropped + (journal.audit.length - MAX_AUDIT)
    journal.audit = journal.audit.slice(-MAX_AUDIT)
  }
  journal.updatedAt = new Date().toISOString()
  return record
}

function requireEntry(journal, id, allowDeleted = false) {
  const index = journal.entries.findIndex(item => item.id === id)
  if (index === -1) throw Object.assign(new Error(`context-curator: unknown fact ${String(id)}`), { code: 'FACT_NOT_FOUND' })
  const entry = journal.entries[index]
  if (!allowDeleted && (entry.status === 'deleted' || entry.status === 'superseded')) {
    throw Object.assign(new Error(`context-curator: fact ${id} is ${entry.status}`), { code: 'FACT_RETIRED' })
  }
  return { index, entry }
}

const REPLACEMENT_AUTHORITIES = new Set(['user', 'operator'])

/**
 * A replacement selected by id must be a current, active directive whose
 * authority is user or operator. Observed evidence (files, errors, todos,
 * goals and other tool records) can never stand in for a binding directive, a
 * model candidate or legacy/unverified record can never retire a real user
 * directive, and archived/deleted/superseded records cannot silently return.
 */
function requireReplacement(journal, id, oldId) {
  const { entry } = requireEntry(journal, id, true)
  if (entry.id === oldId) {
    throw Object.assign(new Error('context-curator: a fact cannot supersede itself'), { code: 'INVALID_FACT_OPERATION' })
  }
  if (entry.status === 'deleted' || entry.status === 'superseded') {
    throw Object.assign(new Error(`context-curator: replacement fact ${id} is ${entry.status}`), { code: 'FACT_RETIRED' })
  }
  if (entry.kind === 'candidate' || entry.status === 'candidate'
    || entry.authority === 'candidate' || entry.authority === 'unverified'
    || entry.origin === 'unverified' || entry.origin === 'model-checkpoint') {
    throw Object.assign(
      new Error(`context-curator: replacement fact ${id} is an unverified or candidate record and cannot supersede another fact`),
      { code: 'FACT_NOT_VERIFIED' },
    )
  }
  if (entry.status !== 'active') {
    throw Object.assign(
      new Error(`context-curator: replacement fact ${id} is ${String(entry.status ?? 'not active')}; only an active fact can replace another fact`),
      { code: 'FACT_NOT_ACTIVE' },
    )
  }
  if (entry.kind !== 'directive') {
    throw Object.assign(
      new Error(`context-curator: replacement fact ${id} is a ${String(entry.kind)}; only an active directive with user or operator authority can supersede another fact`),
      { code: 'FACT_NOT_VERIFIED' },
    )
  }
  if (!REPLACEMENT_AUTHORITIES.has(entry.authority)) {
    throw Object.assign(
      new Error(`context-curator: replacement fact ${id} has authority ${String(entry.authority)}; only an active directive with user or operator authority can supersede another fact`),
      { code: 'FACT_NOT_VERIFIED' },
    )
  }
  if (entry.authority === 'user' && entry.origin !== 'user') {
    throw Object.assign(
      new Error(`context-curator: replacement fact ${id} claims user authority without user origin`),
      { code: 'FACT_NOT_VERIFIED' },
    )
  }
  return entry
}

function summaryOf(entry) {
  return entry === undefined ? undefined : {
    kind: entry.kind,
    authority: entry.authority,
    origin: entry.origin,
    status: entry.status,
    pinned: entry.pinned === true,
    revision: entry.revision,
  }
}

function touch(entry) {
  entry.revision = Number(entry.revision ?? 1) + 1
  entry.updatedAt = new Date().toISOString()
}

/**
 * Record-shaped summary for an operation that changed nothing durable. It is
 * explicitly marked as NOT persisted: no audit id is allocated and nothing is
 * appended to journal.audit, so the operator-facing caller (which prints the
 * returned record) never mistakes it for a stored audit entry.
 */
function transientRecord(op, entry, reason, actor, at) {
  return {
    id: null,
    at,
    actor: actor === 'model' ? 'model' : actor,
    op,
    factId: entry.id,
    reason,
    before: summaryOf(entry),
    after: summaryOf(entry),
    persisted: false,
  }
}

/** Apply one explicit fact operation to a journal clone. */
export function applyFactOperation(input, operation, options = {}) {
  if (input === null || typeof input !== 'object' || !Array.isArray(input.entries)) {
    throw Object.assign(new Error('context-curator: malformed memory journal'), { code: 'STATE_CORRUPT' })
  }
  if (operation === null || typeof operation !== 'object' || typeof operation.op !== 'string') {
    throw Object.assign(new Error('context-curator: invalid memory operation'), { code: 'INVALID_FACT_OPERATION' })
  }
  const journal = structuredClone(input)
  if (!Array.isArray(journal.audit)) journal.audit = []
  const actor = options.actor ?? 'operator'
  const now = new Date().toISOString()
  const previousGeneration = Number.isSafeInteger(journal.generation) && journal.generation >= 0
    ? journal.generation
    : 0

  if (operation.op === 'candidate') {
    const text = typeof operation.text === 'string' ? operation.text.trim() : ''
    if (text.length === 0) throw Object.assign(new Error('context-curator: candidate text is empty'), { code: 'INVALID_FACT_OPERATION' })
    const id = `C-${digestFact(`candidate\u0000${text}`)}`
    const existing = journal.entries.find(item => item.id === id)
    if (existing !== undefined) {
      if (existing.status === 'deleted') throw Object.assign(new Error('context-curator: a deleted candidate cannot be resurrected'), { code: 'FACT_RETIRED' })
      // Re-observing an identical candidate changes nothing durable. Keep the
      // generation stable so it cannot invalidate an unrelated operator
      // expectedGeneration, and report `changed: false` so the caller can skip
      // rewriting the journal entirely. The audit record must not be allocated
      // here: the journal is never written, so such a record would describe an
      // entry that does not exist and consume an id a later real operation owns.
      return {
        journal: input,
        record: transientRecord('candidate', existing, 'duplicate candidate', actor, now),
        changed: false,
      }
    }
    const created = {
      id,
      kind: 'candidate',
      text,
      origin: 'model',
      authority: 'candidate',
      status: 'candidate',
      pinned: false,
      protected: false,
      revision: 1,
      sourceSeq: Number.isSafeInteger(operation.sourceSeq) ? operation.sourceSeq : null,
      updatedAt: now,
    }
    journal.entries.push(created)
    journal.generation = previousGeneration + 1
    return {
      journal,
      record: appendAudit(journal, { op: 'candidate', factId: id, after: summaryOf(created) }, { actor: actor === 'model' ? 'model' : actor }),
      changed: true,
    }
  }

  // A repeated pin or a second forget of an already deleted fact changes no
  // durable state. Such a call must not bump the generation or rewrite the
  // journal, and its summary is not part of the audit trail.
  if (operation.op === 'forget' || operation.op === 'delete') {
    const { entry } = requireEntry(journal, operation.id, true)
    if (entry.status === 'deleted') {
      return {
        journal: input,
        record: transientRecord('forget', entry, 'already deleted', options.actor ?? actor, now),
        changed: false,
      }
    }
  } else if (operation.op === 'pin' || operation.op === 'unpin') {
    const { entry } = requireEntry(journal, operation.id)
    const desired = operation.op === 'pin'
    // Re-pinning an archived fact is a real change (it becomes current again);
    // only an already-current target state is a no-op.
    if (entry.pinned === desired && !(desired && entry.status === 'archived')) {
      return {
        journal: input,
        record: transientRecord(
          operation.op,
          entry,
          desired ? 'already pinned' : 'already unpinned',
          options.actor ?? actor,
          now,
        ),
        changed: false,
      }
    }
  }

  journal.generation = previousGeneration + 1

  if (operation.op === 'promote') {
    const { entry } = requireEntry(journal, operation.id)
    if (entry.kind !== 'candidate' || entry.origin !== 'model' || entry.authority !== 'candidate') {
      throw Object.assign(new Error('context-curator: only an unverified model candidate can be promoted'), { code: 'INVALID_FACT_OPERATION' })
    }
    const before = summaryOf(entry)
    entry.kind = 'directive'
    // Promotion adopts a model suggestion through an operator decision. Keep
    // the real model origin and operator authority; only an actual user
    // message can produce user authority.
    entry.origin = 'model'
    entry.authority = 'operator'
    entry.status = 'active'
    entry.protected = true
    entry.pinned = operation.pinned === true
    entry.promotedFrom = 'model-candidate'
    entry.adopted = true
    entry.adoptedBy = actor
    entry.promotedAt = now
    touch(entry)
    return { journal, record: appendAudit(journal, { op: 'promote', factId: entry.id, before, after: summaryOf(entry), reason: operation.reason }, { actor, ...options }) }
  }

  if (operation.op === 'pin' || operation.op === 'unpin') {
    const { entry } = requireEntry(journal, operation.id)
    const before = summaryOf(entry)
    entry.pinned = operation.op === 'pin'
    // Pinning makes the fact current again only if it was merely archived;
    // deleted/superseded facts are rejected by requireEntry above.
    if (operation.op === 'pin' && entry.status === 'archived') entry.status = 'active'
    touch(entry)
    return { journal, record: appendAudit(journal, { op: operation.op, factId: entry.id, before, after: summaryOf(entry), reason: operation.reason }, { actor, ...options }) }
  }

  if (operation.op === 'forget' || operation.op === 'delete') {
    const { entry } = requireEntry(journal, operation.id, true)
    const before = summaryOf(entry)
    entry.status = 'deleted'
    entry.pinned = false
    entry.protected = false
    entry.deletedAt = now
    touch(entry)
    return { journal, record: appendAudit(journal, { op: 'forget', factId: entry.id, before, after: summaryOf(entry), reason: operation.reason }, { actor, ...options }) }
  }

  if (operation.op === 'supersede') {
    const { entry: old } = requireEntry(journal, operation.id)
    const beforeOld = summaryOf(old)
    let replacement
    if (typeof operation.replacementText === 'string' && operation.replacementText.trim().length > 0) {
      const text = operation.replacementText.trim()
      const id = `S-${digestFact(`directive\u0000${text}`)}`
      replacement = journal.entries.find(item => item.id === id)
      if (replacement !== undefined && replacement.id !== old.id) {
        if (replacement.status === 'deleted' || replacement.status === 'superseded') {
          throw Object.assign(
            new Error(`context-curator: replacement fact is ${replacement.status}`),
            { code: 'FACT_RETIRED' },
          )
        }
        replacement.status = 'active'
      } else if (replacement !== undefined) {
        // Text supersede can resolve to the fact being superseded itself when
        // an operator replacement reuses its own text. Never push a duplicate
        // id with a second, active status.
        throw Object.assign(
          new Error('context-curator: a fact cannot supersede itself'),
          { code: 'INVALID_FACT_OPERATION' },
        )
      } else {
        replacement = {
          id,
          kind: 'directive',
          text,
          origin: 'operator',
          authority: 'operator',
          status: 'active',
          pinned: old.pinned === true,
          protected: true,
          revision: 1,
          sourceSeq: Number.isSafeInteger(operation.sourceSeq) ? operation.sourceSeq : old.sourceSeq ?? null,
          updatedAt: now,
        }
        journal.entries.push(replacement)
      }
      touch(replacement)
    } else if (typeof operation.replacementId === 'string') {
      replacement = requireReplacement(journal, operation.replacementId, old.id)
    } else {
      throw Object.assign(new Error('context-curator: supersede needs replacementId or replacementText'), { code: 'INVALID_FACT_OPERATION' })
    }
    old.status = 'superseded'
    old.supersededBy = replacement.id
    old.pinned = false
    old.protected = false
    touch(old)
    return {
      journal,
      record: appendAudit(journal, {
        op: 'supersede',
        factId: old.id,
        before: beforeOld,
        after: { ...summaryOf(old), replacementId: replacement.id },
        reason: operation.reason,
      }, { actor, ...options }),
    }
  }

  throw Object.assign(new Error(`context-curator: unknown memory operation ${String(operation.op)}`), { code: 'INVALID_FACT_OPERATION' })
}
