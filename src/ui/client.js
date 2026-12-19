/**
 * Browser half of the plugin detail page.
 *
 * The form is registered at `plugins.bundle.config` for this package, so it
 * appears directly on the plugin's top-level detail page rather than behind a
 * component row. `ctx.configForms.get` binds the single runtime row's Config;
 * every value is volatile and the runtime sees the change without a restart.
 *
 * Visible text goes through the Client locale service; the Host still owns
 * validation, but the form mirrors the schema ranges so a typo is caught before
 * a round trip and a rejected write is reported instead of silently ignored.
 * The toolbar can clear every override, export the current effective values as
 * versioned JSON, or import a JSON document from the clipboard or a file; the
 * same form writes are used so imported values are live immediately.
 *
 * `dsh-client-modules` attaches this file to the Loader row whose specifier is
 * the bare package name, so the runtime row uses that package root.
 */
window.__ModuleLoader__.load({
  id: '@hchenx/dsh-context-curator',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Package identity key for the bundle-level settings contribution. */
    const BUNDLE_KEY = '@hchenx/dsh-context-curator'
    /** Settings namespace of the single runtime row: its Loader entry id. */
    const NAMESPACE = 'curator-runtime'
    /** Client locale namespace owned by this bundle. */
    const LOCALE_NS = 'dsh-context-curator'

    const field = (section, key, kind, extra = {}) => ({
      section,
      key,
      kind,
      labelKey: `field.${key}.label`,
      ...extra,
    })

    const FIELDS = [
      field('section.runtime', 'clearEnabled', 'boolean', { hintKey: 'field.clearEnabled.hint' }),
      field('section.runtime', 'memoryEnabled', 'boolean'),
      field('section.runtime', 'focusEnabled', 'boolean'),
      field('section.ratio', 'triggerPercent', 'number', {
        min: 1, max: 100, hintKey: 'field.triggerPercent.hint',
      }),
      field('section.ratio', 'targetPercent', 'number', { min: 1, max: 100, hintKey: 'field.targetPercent.hint' }),
      field('section.ratio', 'retainPercent', 'number', { min: 1, max: 100, hintKey: 'field.retainPercent.hint' }),
      field('section.ratio', 'minShadowPercent', 'number', { min: 1, max: 100, hintKey: 'field.minShadowPercent.hint' }),
      field('section.summary', 'summaryLanguage', 'select', {
        options: [
          ['auto', 'option.summaryLanguage.auto'],
          ['zh', 'option.summaryLanguage.zh'],
          ['en', 'option.summaryLanguage.en'],
        ],
      }),
    ]

    // Values a cleared override reverts to with the empty runtime row.
    const SCHEMA_DEFAULTS = Object.freeze({
      clearEnabled: false,
      memoryEnabled: true,
      focusEnabled: true,
      triggerPercent: 20,
      targetPercent: 12,
      retainPercent: 4,
      minShadowPercent: 8,
      summaryLanguage: 'en',
    })

    /**
     * Host parity for the memory switch.
     *
     * `src/runtime/config.js` enables durable memory only for an explicit
     * boolean `true` (`config.memory?.enabled === true`). The form must judge
     * the same rule everywhere it decides the memory reserve: the budget
     * pre-check, model-policy import validation and the import default. Mixing
     * `!== false` here with `=== true` there let one view believe memory was on
     * while the Host treated it as off, which changes the checkpoint reserve and
     * therefore whether a write is accepted.
     */
    function memoryEnabledOf(value) {
      return value?.memoryEnabled === true
    }

    /**
     * Bound on the accepted-value history kept per field. Publications may
     * arrive out of order, so a few accepted values must be remembered; a whole
     * edit session must not be.
     */
    const MAX_OWN_VALUES = 8

    const EN = {
      'summary': 'Budget factors and switches. Defaults apply unless a per-model policy overrides them.',
      'loading': 'Reading settings…',
      'unavailable': 'This settings page is unavailable: the Host did not serve the curator-runtime namespace, or the stored values do not match the current schema. Edit the profile cordis.patch.yml directly to recover.',
      'note': 'Changes apply from the next transaction; an in-flight checkpoint keeps its snapshot. Defaults are quality-first: keep the working context out of the long-context degradation range, then avoid unnecessary rewrites. Percentages are shares of the full model context window. Trigger must fit after output reservation and the 5% safety margin; target includes the checkpoint and must fit recent work plus its reserve.',
      'reset': 'Reset',
      'resetField': 'Clear the {field} override',
      'resetAll': 'Reset all',
      'resetAllDone': 'All overrides cleared; fields return to schema defaults.',
      'exportJson': 'Export JSON',
      'exportDone': 'Settings exported as JSON.',
      'exportFallback': 'JSON is in the import box; copy it from there.',
      'importJson': 'Import JSON',
      'importHint': 'Paste exported JSON or choose a .json file. Recognized fields apply immediately; unknown fields are ignored.',
      'importPlaceholder': '{ "values": { "triggerPercent": 60 } }',
      'chooseFile': 'Choose file',
      'applyImport': 'Apply import',
      'importDone': 'Applied {count} setting(s); changes are live.',
      'importJsonError': 'Import failed: invalid JSON.',
      'importShapeError': 'Import failed: expected an object or an object with a "values" object.',
      'importEmptyError': 'Import failed: no recognized curator settings fields.',
      'importTypeError': 'Import failed: "{field}" has the wrong type.',
      'importRangeError': 'Import failed: "{field}" must be between {min} and {max}.',
      'importIntegerError': 'Import failed: "{field}" must be a whole number.',
      'importOptionError': 'Import failed: "{field}" is not an allowed option.',
      'importPoliciesError': 'Import failed: "modelPolicies" must be an array of valid route policies with complete factor sets and consistent budget relationships.',
      'importFileError': 'Could not read the selected file.',
      'atomicUnavailable': 'This Host does not support atomic multi-field saves. The change was not written.',
      'writeFailed': 'Could not save “{field}”: {reason}',
      'writeBatchFailed': 'Could not save {count} settings as one atomic change: {reason}',
      'rejected': 'the Host rejected this value; check the allowed range',
      'outOfRange': 'Enter a whole number between {min} and {max}',
      'section.runtime': 'Runtime',
      'section.ratio': 'Budget factors',
      'section.summary': 'Summary',
      'field.clearEnabled.label': 'Clear stale tool results',
      'field.clearEnabled.hint': 'Each clearing pass invalidates the prefix cache once',
      'field.memoryEnabled.label': 'Keep key memory',
      'field.focusEnabled.label': 'Show the context card',
      'field.triggerPercent.label': 'Trigger (% of context window)',
      'field.triggerPercent.hint': 'Quality-first trigger: start a checkpoint when measured context reaches this share of the full window.',
      'field.targetPercent.label': 'Target after checkpoint (% of window)',
      'field.targetPercent.hint': 'Budget target for measured context after compaction, including system, tool and checkpoint overhead. A single indivisible message can leave it slightly above target; a lower target leaves more room for new turns.',
      'field.retainPercent.label': 'Recent work kept verbatim (%)',
      'field.retainPercent.hint': 'Minimum recent tokens never summarized; it must fit inside the target with the checkpoint reserve.',
      'field.minShadowPercent.label': 'Smallest span to rewrite (%)',
      'field.minShadowPercent.hint': 'A checkpoint must remove at least this share, which prevents frequent small rewrites; it must fit between the target and trigger.',
      'field.summaryLanguage.label': 'Summary language',
      'option.summaryLanguage.auto': 'Auto',
      'option.summaryLanguage.zh': 'Chinese',
      'option.summaryLanguage.en': 'English',
      'warning.targetAboveTrigger': 'Target {target}% must be below trigger {trigger}%.',
      'warning.retainAboveTarget': 'Recent work {retain}% must be below target {target}%.',
      'warning.checkpointAboveTarget': 'Recent work {retain}% plus the {budget}% checkpoint reserve must fit inside target {target}%.',
      'warning.shadowAboveGap': 'Smallest span {shadow}% must not exceed the trigger-to-target gap {gap}%.',
      'warning.triggerAboveAdmission': 'Trigger {trigger}% leaves no room after the output reservation and the 5% safety margin.',
      'warning.factorBudget': 'These factor shares do not produce a feasible budget for the Host.',
      'exportFailed': 'Could not export settings: {reason}',
    }

    const ZH = {
      'summary': '预算比例和开关。默认值生效，除非被按模型策略覆盖。',
      'loading': '正在读取设置…',
      'unavailable': '该设置页暂时不可用：Host 没有提供 curator-runtime 命名空间，或已存的值不符合当前 schema；可直接编辑 profile 的 cordis.patch.yml 修正。',
      'note': '修改从下一次事务起生效；进行中的压缩继续使用开始时的快照。默认策略以模型质量优先：避开长上下文的性能衰减区间，再尽量减少不必要的重写。百分比按完整模型上下文窗口计算。触发点必须落在输出预留和 5% 安全余量之内；目标包含检查点，且必须容纳最近保留内容与检查点预留。',
      'reset': '重置',
      'resetField': '清除「{field}」的覆盖值',
      'resetAll': '重置全部',
      'resetAllDone': '已清除全部覆盖值，字段恢复为默认设置。',
      'exportJson': '导出 JSON',
      'exportDone': '设置已导出为 JSON。',
      'exportFallback': 'JSON 已放入导入框，可从那里复制保存。',
      'importJson': '导入 JSON',
      'importHint': '粘贴导出的 JSON，或选择 .json 文件。识别到的字段立即生效；未知字段会被忽略。',
      'importPlaceholder': '{ "values": { "triggerPercent": 60 } }',
      'chooseFile': '选择文件',
      'applyImport': '应用导入',
      'importDone': '已导入 {count} 项设置，立即生效。',
      'importJsonError': '导入失败：不是有效的 JSON。',
      'importShapeError': '导入失败：需要 JSON 对象，或包含 values 对象的 JSON 对象。',
      'importEmptyError': '导入失败：没有识别到 curator 设置字段。',
      'importTypeError': '导入失败：「{field}」的类型不正确。',
      'importRangeError': '导入失败：「{field}」必须在 {min} 到 {max} 之间。',
      'importIntegerError': '导入失败：「{field}」必须是整数。',
      'importOptionError': '导入失败：「{field}」不是允许的选项。',
      'importFileError': '无法读取所选文件。',
      'atomicUnavailable': '当前 Host 不支持多字段原子保存，本次修改未写入。',
      'writeFailed': '「{field}」没有保存：{reason}',
      'writeBatchFailed': '无法原子保存 {count} 项设置：{reason}',
      'rejected': 'Host 拒绝了这次修改；请检查允许范围',
      'outOfRange': '请输入 {min} 到 {max} 之间的整数',
      'section.runtime': '运行',
      'section.ratio': '预算比例',
      'section.summary': '摘要',
      'field.clearEnabled.label': '清理过期的工具结果',
      'field.clearEnabled.hint': '每次清理都会让前缀缓存失效一次',
      'field.memoryEnabled.label': '保留关键记忆',
      'field.focusEnabled.label': '显示上下文提示卡',
      'field.triggerPercent.label': '触发点（占上下文窗口 %）',
      'field.triggerPercent.hint': '质量优先触发点：实测上下文达到完整窗口的这个比例时开始整理。',
      'field.targetPercent.label': '整理后目标（占窗口 %）',
      'field.targetPercent.hint': '压缩后实测上下文的目标值，包含 system、工具和检查点开销；单条不可拆分的消息可能让实际值略高于目标。目标越低，下次整理前可容纳的新对话越多。',
      'field.retainPercent.label': '最近内容原样保留量（%）',
      'field.retainPercent.hint': '至少原样保留的最近内容；加上检查点预留后必须仍落在目标内。',
      'field.minShadowPercent.label': '最小整理比例（%）',
      'field.minShadowPercent.hint': '一次整理至少移除的比例，避免频繁的小规模重写；不得超过触发点与目标之间的差值。',
      'field.summaryLanguage.label': '摘要语言',
      'option.summaryLanguage.auto': '自动',
      'option.summaryLanguage.zh': '中文',
      'option.summaryLanguage.en': 'English',
      'warning.targetAboveTrigger': '目标 {target}% 必须低于触发点 {trigger}%。',
      'warning.retainAboveTarget': '最近内容保留量 {retain}% 必须低于目标 {target}%。',
      'warning.checkpointAboveTarget': '最近内容 {retain}% 加上 {budget}% 检查点预留后，必须仍落在目标 {target}% 内。',
      'warning.shadowAboveGap': '最小整理比例 {shadow}% 不能大于触发点与目标的差值 {gap}%。',
      'warning.triggerAboveAdmission': '触发点 {trigger}% 太大：扣除输出预留和 5% 安全余量后没有可用预算。',
      'warning.factorBudget': '这组比例在 Host 侧无法得到可行的预算。',
      'exportFailed': '导出设置失败：{reason}',
      'importPoliciesError': '导入失败："modelPolicies" 必须是有效的路由策略数组，比例因子必须完整成组且预算关系一致。',
    }

    // The Host decides a factor combination on concrete token budgets, not on
    // percentages: src/compaction/policy.js `checkpointBudgetTokens` adds token
    // floors (summary 128, memory 384) and a capped framing overhead, and
    // src/runtime/config.js `contextWindowFeasibility`/`factorProblem` reject a
    // combination only when it fails both the common 32768-token reference
    // window and a large-window horizon. Mirroring only the percentage shares
    // let the form pre-check pass a combination the Host refused, with no
    // warning anywhere. These constants and helpers mirror the Host arithmetic
    // so the pre-check and the Host agree.
    const REFERENCE_CONTEXT_WINDOW = 32768
    const FEASIBILITY_HORIZON = 4_194_304
    const SAFETY_RATIO = 0.05
    const CHECKPOINT_OVERHEAD_CAP = 256

    /** Mirror of the Host's `checkpointBudgetTokens` reserve. */
    function checkpointReserveTokens(targetTokens, memoryEnabled) {
      const target = Number.isFinite(targetTokens) && targetTokens > 0 ? Math.floor(targetTokens) : 0
      const summaryTokens = Math.max(128, Math.floor(target * 0.08))
      const memoryTokens = Math.max(384, Math.floor(target * 0.03))
      const overheadTokens = Math.min(CHECKPOINT_OVERHEAD_CAP, Math.floor(target * 0.02))
      return summaryTokens + (memoryEnabled === true ? memoryTokens : 0) + overheadTokens
    }

    /**
     * Mirror of `contextWindowFeasibility` for one window: the same issue codes
     * in the same order, including the token-granularity floors.
     */
    function windowIssues(factors, contextWindow, memoryEnabled) {
      const pct = percent => Math.floor(contextWindow * percent / 100)
      const trigger = pct(factors.triggerPercent)
      const target = pct(factors.targetPercent)
      const retain = pct(factors.retainPercent)
      const shadow = pct(factors.minShadowPercent)
      const admission = contextWindow - Math.floor(contextWindow * SAFETY_RATIO)
      const reserve = checkpointReserveTokens(target, memoryEnabled)
      const issues = []
      if (admission <= 0) issues.push('admission-exhausted')
      else if (trigger <= target || target <= retain) issues.push('factor-order')
      else if (trigger > admission) issues.push('trigger-admission')
      if (issues.length === 0 && shadow > trigger - target) issues.push('min-shadow')
      if (issues.length === 0 && retain + reserve > target) issues.push('checkpoint-budget')
      return { issues, target, retain, reserve }
    }

    /**
     * Mirror of the Host's static `factorProblem`: a combination is impossible
     * only when it fails both windows, so one that merely needs a bigger model
     * stays saveable. Returns undefined exactly when the Host accepts.
     */
    function factorBudgetProblem(factors, memoryEnabled) {
      if (factors.targetPercent >= factors.triggerPercent) return { code: 'target-above-trigger' }
      if (factors.retainPercent >= factors.targetPercent) return { code: 'retain-above-target' }
      if (factors.minShadowPercent > factors.triggerPercent - factors.targetPercent) {
        return { code: 'shadow-above-gap' }
      }
      const reference = windowIssues(factors, REFERENCE_CONTEXT_WINDOW, memoryEnabled)
      if (reference.issues.length === 0) return undefined
      const horizon = windowIssues(factors, FEASIBILITY_HORIZON, memoryEnabled)
      if (horizon.issues.length === 0) return undefined
      const codes = new Set([...reference.issues, ...horizon.issues])
      if (codes.has('checkpoint-budget')) {
        return {
          code: 'checkpoint-above-target',
          reserve: reference.reserve,
          target: reference.target,
          retain: reference.retain,
        }
      }
      if (codes.has('min-shadow')) return { code: 'shadow-above-gap' }
      if (codes.has('trigger-admission') || codes.has('admission-exhausted')) {
        return { code: 'trigger-above-admission' }
      }
      return { code: 'factor-order' }
    }

    /** Settings combinations worth surfacing before a write reaches the engine. */
    function warningsFor(value, t) {
      const warnings = []
      const trigger = typeof value.triggerPercent === 'number' ? value.triggerPercent : 0
      const target = typeof value.targetPercent === 'number' ? value.targetPercent : 0
      const retain = typeof value.retainPercent === 'number' ? value.retainPercent : 0
      const shadow = typeof value.minShadowPercent === 'number' ? value.minShadowPercent : 0
      if (trigger > 0 && trigger <= target) {
        warnings.push(t('warning.targetAboveTrigger', { trigger, target }))
      }
      if (retain >= target && target > 0) {
        warnings.push(t('warning.retainAboveTarget', { retain, target }))
      }
      if (shadow > 0 && trigger > target && shadow > trigger - target) {
        warnings.push(t('warning.shadowAboveGap', { shadow, gap: trigger - target }))
      }
      // The concrete token budget only decides combinations the percentage
      // checks above leave open. Report the Host's own reason instead of
      // silently allowing a write the Host will refuse.
      if (warnings.length > 0) return warnings
      if (!(trigger > 0 && target > 0 && retain > 0 && shadow > 0)) return warnings
      const problem = factorBudgetProblem(
        { triggerPercent: trigger, targetPercent: target, retainPercent: retain, minShadowPercent: shadow },
        memoryEnabledOf(value),
      )
      if (problem === undefined) return warnings
      if (problem.code === 'checkpoint-above-target') {
        warnings.push(t('warning.checkpointAboveTarget', {
          retain,
          target,
          // The reserve as a share of the reference window keeps the
          // percentage-shaped message while the decision stays token-exact.
          budget: Math.ceil(problem.reserve * 100 / REFERENCE_CONTEXT_WINDOW),
        }))
      } else if (problem.code === 'trigger-above-admission') {
        warnings.push(t('warning.triggerAboveAdmission', { trigger }))
      } else if (problem.code === 'shadow-above-gap') {
        warnings.push(t('warning.shadowAboveGap', { shadow, gap: trigger - target }))
      } else {
        warnings.push(t('warning.factorBudget'))
      }
      return warnings
    }

    function validModelPolicies(value, memoryEnabled = false) {
      if (!Array.isArray(value)) return false
      const factors = ['triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent']
      const allowed = new Set(['provider', 'model', ...factors])
      const seen = new Set()
      for (const policy of value) {
        if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) return false
        if (Object.keys(policy).some(key => !allowed.has(key))) return false
        if (typeof policy.provider !== 'string' || policy.provider.length === 0
          || typeof policy.model !== 'string' || policy.model.length === 0) return false
        const route = `${policy.provider}\u0000${policy.model}`
        if (seen.has(route)) return false
        seen.add(route)
        if (factors.some(key => policy[key] !== undefined)) {
          if (!factors.every(key => Number.isSafeInteger(policy[key]) && policy[key] >= 1 && policy[key] <= 100)) return false
          // The Host validates one policy exactly like the top-level factors
          // (`resolveTarget` -> `factorProblem`), including the token floors.
          if (factorBudgetProblem({
            triggerPercent: policy.triggerPercent,
            targetPercent: policy.targetPercent,
            retainPercent: policy.retainPercent,
            minShadowPercent: policy.minShadowPercent,
          }, memoryEnabled === true) !== undefined) return false
        }
      }
      return true
    }

    /** @type {Map<string, object>} */
    const FIELD_BY_KEY = new Map(FIELDS.map(item => [item.key, item]))

    function importFailure(code, key, params = {}) {
      return { ok: false, error: { code, key, params } }
    }

    function validateImportedField(def, value) {
      if (def.kind === 'boolean') {
        return typeof value === 'boolean' ? undefined : 'type'
      }
      if (def.kind === 'select') {
        return def.options.some(([key]) => key === value) ? undefined : 'option'
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'type'
      if (!Number.isInteger(value)) return 'integer'
      if ((def.min !== undefined && value < def.min) || (def.max !== undefined && value > def.max)) {
        return 'range'
      }
      return undefined
    }

    /** Resolve one field key to its localized label for error messages. */
    function fieldLabel(key, t) {
      const def = FIELD_BY_KEY.get(key)
      return def === undefined ? key : t(def.labelKey)
    }

    /**
     * A one-field batch (a single imported setting) names that field. A larger
     * atomic batch has no single culprit, so it reports the whole batch instead
     * of blaming an undefined field.
     */
    function batchFailureMessage(actions, reason, t) {
      if (actions.length === 1) {
        return t('writeFailed', { field: fieldLabel(actions[0].field, t), reason })
      }
      return t('writeBatchFailed', { count: actions.length, reason })
    }

    /**
     * Overlay writes the Host already accepted but whose snapshot publication
     * has not arrived yet.
     *
     * Each entry keeps the accepted value, the snapshot value observed when it
     * was created, and `own`: the values this page has had accepted for that
     * field since. An entry is dropped as soon as the snapshot reflects the
     * accepted value, and also when the snapshot moves to a value nobody here
     * wrote: another tab, profile or writer won, so overlaying the old value
     * would show, export and relation-check a value the Host no longer has.
     * The snapshot stays authoritative.
     *
     * `own` closes a gap in that rule. Two quick edits both get accepted before
     * either publication lands, so the second entry observed the pre-write
     * snapshot, not the first accepted value. When the first write's publication
     * then arrives, the snapshot moves to a value this page accepted, not to a
     * third-party value; dropping the newer overlay there would discard the
     * latest accepted value and export/预检 a state older than the Host's.
     */
    function pendingValueMatches(current, entry) {
      if (Object.is(current, entry)) return true
      if (current === null || entry === null || typeof current !== 'object' || typeof entry !== 'object') return false
      try {
        return JSON.stringify(current) === JSON.stringify(entry)
      } catch {
        return false
      }
    }

    /** Normalize one pending entry; a bare value carries no observation. */
    function pendingEntryOf(entry) {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        && Object.prototype.hasOwnProperty.call(entry, 'value')
        && Object.prototype.hasOwnProperty.call(entry, 'observed')) {
        return entry
      }
      return { value: entry, observed: undefined }
    }

    /**
     * Values this page has had accepted for one pending entry's field, newest
     * last and including the entry's own value. Bounded so a long edit session
     * cannot grow the overlay record without limit; the oldest accepted values
     * fall off first.
     */
    function ownValuesOf(entry) {
      const normalized = pendingEntryOf(entry)
      const own = Array.isArray(normalized.own) ? normalized.own : []
      const values = [...own, normalized.value].filter(value => value !== undefined)
      return values.length <= MAX_OWN_VALUES ? values : values.slice(-MAX_OWN_VALUES)
    }

    /**
     * Build the pending entry for one accepted write. Earlier accepted values
     * for the same field are carried forward so a publication of any of them is
     * recognized as this page's own write.
     */
    function acceptedEntryOf(value, observed, previous) {
      const previousEntry = previous === undefined ? { value: undefined, observed: undefined } : pendingEntryOf(previous)
      return { value, observed, own: ownValuesOf({ ...previousEntry, value }) }
    }

    function reconcilePending(snapshotValue, pending) {
      const remaining = {}
      let value = snapshotValue
      for (const [key, raw] of Object.entries(pending)) {
        const entry = pendingEntryOf(raw)
        const current = snapshotValue?.[key]
        // Published: the snapshot now carries the value we accepted.
        if (pendingValueMatches(current, entry.value)) continue
        // Our own earlier write published first: that is not another writer
        // winning, so the newest accepted overlay must survive.
        const ownPublished = ownValuesOf(entry).some(candidate => pendingValueMatches(current, candidate))
        // Superseded: the snapshot moved away from both the value we accepted
        // and the value we observed before writing, so someone else won.
        if (!ownPublished && entry.observed !== undefined && !pendingValueMatches(current, entry.observed)) continue
        remaining[key] = entry
        if (value === snapshotValue) value = { ...snapshotValue }
        value[key] = entry.value
      }
      return { value, pending: remaining }
    }

    /**
     * Serialize async form operations. Each relation pre-check then runs after
     * the previous write settled, against the latest accepted snapshot (plus
     * any accepted-but-not-yet-published writes), never the render-time copy.
     */
    function createSerialQueue() {
      let tail = Promise.resolve()
      return (task) => {
        const run = tail.then(task, task)
        tail = run.then(() => undefined, () => undefined)
        return run
      }
    }

    /**
     * Parse an export document (or a bare values object).
     * @param {string} text
     * @returns {{ ok: true, values: Record<string, unknown>, unknown: string[] } | { ok: false, error: object }}
     */
    function parseSettingsDocument(text, defaultMemoryEnabled = false) {
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        return importFailure('json')
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return importFailure('shape')
      }
      const source = Object.prototype.hasOwnProperty.call(parsed, 'values') ? parsed.values : parsed
      if (source === null || typeof source !== 'object' || Array.isArray(source)) {
        return importFailure('shape')
      }

      const values = {}
      const unknown = []
      // Same rule as the Host: only an explicit boolean `true` enables memory.
      // A document without the field is judged against the caller's default
      // (the live form value when the form imports its own export).
      const memoryEnabled = typeof source.memoryEnabled === 'boolean'
        ? memoryEnabledOf(source)
        : defaultMemoryEnabled === true
      for (const [key, value] of Object.entries(source)) {
        if (key === 'modelPolicies') {
          if (!validModelPolicies(value, memoryEnabled)) return importFailure('policies')
          values[key] = value
          continue
        }
        const def = FIELD_BY_KEY.get(key)
        if (def === undefined) {
          unknown.push(key)
          continue
        }
        const problem = validateImportedField(def, value)
        if (problem === 'type') return importFailure('type', key)
        if (problem === 'integer') return importFailure('integer', key)
        if (problem === 'range') return importFailure('range', key, { min: def.min ?? 0, max: def.max ?? 0 })
        if (problem === 'option') return importFailure('option', key)
        values[key] = value
      }
      if (Object.keys(values).length === 0) return importFailure('empty')
      return { ok: true, values, unknown }
    }

    /** Build the portable export document from the current effective values. */
    function serializeSettingsDocument(value) {
      const values = {}
      for (const def of FIELDS) {
        if (value[def.key] !== undefined) values[def.key] = value[def.key]
      }
      if (Array.isArray(value.modelPolicies) && value.modelPolicies.length > 0) {
        values.modelPolicies = value.modelPolicies
      }
      return {
        format: 'dsh-context-curator/settings',
        version: 1,
        namespace: NAMESPACE,
        exportedAt: new Date().toISOString(),
        values,
      }
    }

    /** Trigger a browser download; returns false when the environment has no DOM. */
    function downloadJson(text, filename) {
      try {
        if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
          return false
        }
        const blob = new Blob([text], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = filename
        document.body?.appendChild(anchor)
        anchor.click()
        anchor.remove()
        setTimeout(() => URL.revokeObjectURL(url), 0)
        return true
      } catch {
        return false
      }
    }

    const styles = {
      wrap: { display: 'grid', gap: 18, padding: '4px 0 8px' },
      section: { display: 'grid', gap: 8 },
      heading: { margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '6px 0' },
      text: { display: 'grid', gap: 2, minWidth: 0 },
      label: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      control: { display: 'flex', alignItems: 'center', gap: 8 },
      input: {
        width: 160, boxSizing: 'border-box', padding: '4px 8px', fontSize: 13,
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      reset: {
        width: 26, height: 26, padding: 0, fontSize: 14, lineHeight: 1,
        color: 'var(--dsw-alias-label-secondary)', background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, cursor: 'pointer',
      },
      note: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' },
      warnings: {
        margin: 0, padding: '8px 12px', listStyle: 'disc', paddingLeft: 28,
        fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)',
        background: 'var(--dsw-alias-bg-layer-1)', borderRadius: 6,
      },
      toolbar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
      action: {
        padding: '5px 10px', fontSize: 13, lineHeight: 1.4, cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      resetAll: {
        padding: '5px 10px', fontSize: 13, lineHeight: 1.4, cursor: 'pointer',
        color: 'var(--dsw-alias-state-warn-primary)', background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      importBox: {
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-1)', padding: '8px 12px',
      },
      importSummary: {
        cursor: 'pointer', fontSize: 13, color: 'var(--dsw-alias-label-primary)',
      },
      importPanel: { display: 'grid', gap: 8, paddingTop: 8 },
      importActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
      textarea: {
        width: '100%', minHeight: 120, boxSizing: 'border-box', padding: '8px 10px',
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 12,
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, resize: 'vertical',
      },
      fileLabel: {
        display: 'inline-flex', alignItems: 'center', padding: '5px 10px', cursor: 'pointer',
        fontSize: 13, color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      fileInput: { display: 'none' },
      importMessage: {
        margin: 0, padding: '6px 10px', fontSize: 12, borderRadius: 6,
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      importError: {
        margin: 0, padding: '6px 10px', fontSize: 12, borderRadius: 6,
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
    }

    function NumberField({ value, disabled, step, min, max, id, label, describedBy, invalid, onCommit, onReject }) {
      const [text, setText] = React.useState(String(value ?? ''))
      const controlled = String(value ?? '')
      // Latest controlled value and draft, readable after an async commit.
      const controlledRef = React.useRef(controlled)
      controlledRef.current = controlled
      const draftRef = React.useRef(text)
      draftRef.current = text
      React.useEffect(() => { setText(String(value ?? '')) }, [value])
      const commit = async () => {
        const attempted = text
        if (attempted.trim().length === 0) {
          setText(controlledRef.current)
          return
        }
        const number = Number(attempted)
        if (!Number.isFinite(number)
          || !Number.isInteger(number)
          || (min !== undefined && number < min)
          || (max !== undefined && number > max)) {
          setText(controlledRef.current)
          onReject?.()
          return
        }
        if (number === value) {
          setText(controlled)
          return
        }
        // A parent-level relation pre-check, a Host refusal, or a transport
        // failure must not leave the draft showing a number that was never
        // saved. The parent's write reports its outcome; only a confirmed
        // acceptance leaves the draft in place.
        let accepted = false
        try {
          accepted = (await onCommit(number)) === true
        } catch {
          accepted = false
        }
        // Do not clobber a newer draft typed while this commit was awaiting.
        if (!accepted && draftRef.current === attempted) setText(controlledRef.current)
      }
      return h('input', {
        id,
        type: 'number',
        step: step ?? 1,
        min,
        max,
        value: text,
        disabled,
        'aria-label': label,
        'aria-describedby': describedBy,
        'aria-invalid': invalid ? true : undefined,
        style: styles.input,
        onChange: (event) => setText(event.target.value),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter' && typeof event.currentTarget?.blur === 'function') event.currentTarget.blur()
        },
      })
    }

    function SelectField({ value, disabled, options, id, label, describedBy, invalid, t, onCommit }) {
      return h('select', {
        id,
        value,
        disabled,
        'aria-label': label,
        'aria-describedby': describedBy,
        'aria-invalid': invalid ? true : undefined,
        style: styles.input,
        onChange: (event) => onCommit(event.target.value),
      }, options.map(([key, labelKey]) => h('option', { key, value: key }, t(labelKey))))
    }

    /**
     * One settings form over the shared Host entry form.
     * @param props - the slot's owner props; `view` selects the summary line.
      * @param form - `ctx.configForms.get('curator-runtime')` controller.
     * @param t - Client locale translate function for this bundle.
     */
    function SettingsForm(props, form, t) {
      const subscribe = React.useCallback((notify) => form.subscribe(notify), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      // Read the form through React's external-store subscription. It re-reads
      // the snapshot after subscribing, so a notification that arrives between
      // the initial render and the subscription cannot be lost.
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot)
      const [writeError, setWriteError] = React.useState(undefined)
      const [busy, setBusy] = React.useState(undefined)
      const [importText, setImportText] = React.useState('')
      const [importMessage, setImportMessage] = React.useState(undefined)
      // Bumped after an accepted write so the controls re-render from the
      // accepted overlay instead of waiting for the Host publication. Without
      // it a checkbox or select snapped back to the published value and the
      // user clicked again, producing a duplicate write.
      const [, bumpOverlay] = React.useState(0)
      const queueRef = React.useRef(null)
      if (queueRef.current === null) queueRef.current = createSerialQueue()
      // Writes the Host accepted whose snapshot publication is still in flight.
      // Relation checks overlay them so quick consecutive edits are never
      // judged against an outdated combination of fields.
      const pendingRef = React.useRef({})

      if (props.view === 'summary') return t('summary')

      if (snapshot.status === 'loading') return h('p', { style: styles.note }, t('loading'))
      if (snapshot.status === 'unavailable' || snapshot.value === undefined) {
        return h('p', { style: styles.error }, t('unavailable'))
      }

      const value = snapshot.value
      const readOnly = snapshot.writable === false
      // Read-only snapshots still allow local export; only writing is disabled.
      const disabled = readOnly || busy !== undefined
      // What the controls show: the published snapshot plus every accepted,
      // not-yet-published write. Rendering the raw snapshot hid an accepted
      // value until its publication arrived, so the control visibly bounced
      // back and the user repeated the edit. Projection never mutates the
      // pending map; the write/export paths prune it in `liveForm`.
      const shown = reconcilePending(value, pendingRef.current).value
      const rejectedRelation = (candidate) => warningsFor(candidate, t)
      const reasonOf = error => error instanceof Error ? error.message : String(error)
      const liveForm = () => {
        const live = form.getSnapshot()
        const liveValue = live?.value !== undefined ? live.value : value
        const liveBase = live?.base !== undefined ? live.base : snapshot.base
        const reconciled = reconcilePending(liveValue, pendingRef.current)
        pendingRef.current = reconciled.pending
        return { value: reconciled.value, base: liveBase }
      }
      // The published snapshot value for one field, i.e. the value a new
      // pending overlay would mask until its own publication arrives.
      const observedValue = (field) => {
        const published = form.getSnapshot()?.value ?? value
        return published?.[field]
      }
      const rememberPending = (actions, base, observed) => {
        for (const action of actions) {
          const previous = pendingRef.current[action.field]
          pendingRef.current[action.field] = acceptedEntryOf(
            action.op === 'unset'
              ? (base?.[action.field] ?? SCHEMA_DEFAULTS[action.field])
              : action.value,
            observed[action.field],
            previous,
          )
        }
      }
      const write = (field, next, label) => {
        setWriteError(undefined)
        return queueRef.current(async () => {
          setWriteError(undefined)
          const live = liveForm()
          const relation = rejectedRelation({ ...live.value, [field]: next })
          if (relation.length > 0) {
            setWriteError({ field, message: relation.join(' ') })
            return false
          }
          const hadPrevious = Object.prototype.hasOwnProperty.call(pendingRef.current, field)
          const previous = pendingRef.current[field]
          const observed = observedValue(field)
          try {
            const accepted = await form.set(field, next)
            if (!accepted) {
              setWriteError({ field, message: t('writeFailed', { field: label, reason: t('rejected') }) })
              return false
            }
            pendingRef.current[field] = acceptedEntryOf(next, observed, previous)
            bumpOverlay(revision => revision + 1)
            return true
          } catch (error) {
            if (hadPrevious) pendingRef.current[field] = previous
            else delete pendingRef.current[field]
            setWriteError({ field, message: t('writeFailed', { field: label, reason: reasonOf(error) }) })
            return false
          }
        })
      }
      const reset = (field, label) => {
        setWriteError(undefined)
        return queueRef.current(async () => {
          setWriteError(undefined)
          const live = liveForm()
          const restored = live.base?.[field] ?? SCHEMA_DEFAULTS[field]
          const relation = rejectedRelation({ ...live.value, [field]: restored })
          if (relation.length > 0) {
            setWriteError({ field, message: relation.join(' ') })
            return false
          }
          const hadPrevious = Object.prototype.hasOwnProperty.call(pendingRef.current, field)
          const previous = pendingRef.current[field]
          const observed = observedValue(field)
          try {
            const accepted = await form.unset(field)
            if (!accepted) {
              setWriteError({ field, message: t('writeFailed', { field: label, reason: t('rejected') }) })
              return false
            }
            pendingRef.current[field] = acceptedEntryOf(restored, observed, previous)
            bumpOverlay(revision => revision + 1)
            return true
          } catch (error) {
            if (hadPrevious) pendingRef.current[field] = previous
            else delete pendingRef.current[field]
            setWriteError({ field, message: t('writeFailed', { field: label, reason: reasonOf(error) }) })
            return false
          }
        })
      }

      const labelFor = key => fieldLabel(key, t)

      const importErrorMessage = (error) => {
        const field = error.key === undefined ? '' : labelFor(error.key)
        if (error.code === 'json') return t('importJsonError')
        if (error.code === 'shape') return t('importShapeError')
        if (error.code === 'empty') return t('importEmptyError')
        if (error.code === 'type') return t('importTypeError', { field })
        if (error.code === 'integer') return t('importIntegerError', { field })
        if (error.code === 'range') {
          return t('importRangeError', { field, min: error.params?.min, max: error.params?.max })
        }
        if (error.code === 'option') return t('importOptionError', { field })
        if (error.code === 'policies') return t('importPoliciesError')
        return t('importShapeError')
      }

      const applyBatch = async (actions, successText) => {
        setBusy('write')
        setWriteError(undefined)
        setImportMessage(undefined)
        try {
          return await queueRef.current(async () => {
            // Check the combination against the form's current effective
            // snapshot after any earlier queued edits settled.
            const live = liveForm()
            const candidate = { ...live.value }
            for (const action of actions) {
              candidate[action.field] = action.op === 'unset'
                ? (live.base?.[action.field] ?? SCHEMA_DEFAULTS[action.field])
                : action.value
            }
            const relation = rejectedRelation(candidate)
            if (relation.length > 0) {
              setImportMessage({ kind: 'error', text: relation.join(' ') })
              return false
            }
            if (typeof form.mutate !== 'function') {
              // A sequence of single-field writes can leave a partial import after
              // a failure. Never claim atomicity without the Host's multi-operation
              // mutate API.
              setImportMessage({ kind: 'error', text: t('atomicUnavailable') })
              return false
            }
            const previous = {}
            for (const action of actions) {
              previous[action.field] = Object.prototype.hasOwnProperty.call(pendingRef.current, action.field)
                ? pendingRef.current[action.field]
                : undefined
            }
            const rollbackPending = () => {
              for (const action of actions) {
                const entry = previous[action.field]
                if (entry === undefined) delete pendingRef.current[action.field]
                else pendingRef.current[action.field] = entry
              }
            }
            // Observed before the Host accepts the batch: the published values
            // this overlay would mask until the batch publication arrives.
            const observed = {}
            for (const action of actions) observed[action.field] = observedValue(action.field)
            try {
              const operations = actions.map(action => action.op === 'unset'
                ? { op: 'unset', path: [action.field] }
                : { op: 'set', path: [action.field], value: action.value })
              const accepted = await form.mutate(operations)
              if (!accepted) {
                rollbackPending()
                setImportMessage({ kind: 'error', text: batchFailureMessage(actions, t('rejected'), t) })
                return false
              }
              rememberPending(actions, live.base, observed)
              bumpOverlay(revision => revision + 1)
              setImportMessage({ kind: 'success', text: successText })
              return true
            } catch (error) {
              rollbackPending()
              setImportMessage({ kind: 'error', text: batchFailureMessage(actions, reasonOf(error), t) })
              return false
            }
          })
        } finally {
          setBusy(undefined)
        }
      }

      const resetAll = () => applyBatch(
        [...FIELDS.map(item => ({ op: 'unset', field: item.key })), { op: 'unset', field: 'modelPolicies' }],
        t('resetAllDone'),
      )

      const applyImportText = async (text) => {
        setWriteError(undefined)
        // Read the effective state only after every queued write settled: an
        // in-flight blur commit can still change `memoryEnabled`, and the
        // import's policy validation depends on it.
        const memoryEnabled = await queueRef.current(async () => memoryEnabledOf(liveForm().value))
        const parsed = parseSettingsDocument(text, memoryEnabled)
        if (!parsed.ok) {
          setImportMessage({ kind: 'error', text: importErrorMessage(parsed.error) })
          return false
        }
        const actions = Object.entries(parsed.values).map(([field, next]) => ({ op: 'set', field, value: next }))
        const applied = await applyBatch(actions, t('importDone', { count: actions.length }))
        if (applied) setImportText('')
        return applied
      }

      const importFile = async (event) => {
        const file = event?.target?.files?.[0]
        if (file === undefined) return
        try {
          const text = await file.text()
          setImportText(text)
          await applyImportText(text)
        } catch {
          setImportMessage({ kind: 'error', text: t('importFileError') })
        } finally {
          if (event?.target !== undefined) event.target.value = ''
        }
      }

      const exportSettings = async () => {
        setWriteError(undefined)
        // Export is a local read of the effective values and never writes the
        // Host, so it stays available for a read-only snapshot. Drain the queue
        // first: a blur-triggered write may still be awaiting the Host, and the
        // exported JSON must carry the value the input already shows.
        let text
        try {
          text = await queueRef.current(async () => (
            JSON.stringify(serializeSettingsDocument(liveForm().value), null, 2)
          ))
        } catch (error) {
          setImportMessage({ kind: 'error', text: t('exportFailed', { reason: reasonOf(error) }) })
          return
        }
        const filename = `curator-runtime-${new Date().toISOString().slice(0, 10)}.json`
        setImportText(text)
        const downloaded = downloadJson(text, filename)
        setImportMessage({ kind: 'success', text: downloaded ? t('exportDone') : t('exportFallback') })
      }

      const sections = []
      let current = null
      for (const item of FIELDS) {
        if (current === null || current.title !== item.section) {
          current = { title: item.section, rows: [] }
          sections.push(current)
        }
        const label = t(item.labelKey)
        const hint = item.hintKey === undefined ? undefined : t(item.hintKey)
        const id = `curator-field-${item.key}`
        const hintId = hint === undefined ? undefined : `${id}-hint`
        const invalid = writeError?.field === item.key
        const control = item.kind === 'boolean'
          ? h('input', {
            id,
            type: 'checkbox',
            checked: shown[item.key] === true,
            disabled,
            'aria-label': label,
            'aria-describedby': hintId,
            'aria-invalid': invalid ? true : undefined,
            style: { width: 16, height: 16, accentColor: 'var(--dsw-alias-brand-primary)' },
            onChange: (event) => write(item.key, event.target.checked, label),
          })
          : item.kind === 'select'
            ? h(SelectField, {
              id,
              value: shown[item.key],
              disabled,
              options: item.options,
              label,
              describedBy: hintId,
              invalid,
              t,
              onCommit: (next) => write(item.key, next, label),
            })
            : h(NumberField, {
              id,
              value: shown[item.key],
              disabled,
              step: item.step,
              min: item.min,
              max: item.max,
              label,
              describedBy: hintId,
              invalid,
              onCommit: (next) => write(item.key, next, label),
              onReject: () => setWriteError({
                field: item.key,
                message: t('outOfRange', { min: item.min, max: item.max }),
              }),
            })
        current.rows.push(h('div', { key: item.key, 'data-field': item.key, style: styles.row },
          h('label', { htmlFor: id, style: styles.text },
            h('span', { style: styles.label }, label),
            hint === undefined ? null : h('span', { id: hintId, style: styles.hint }, hint)),
          h('div', { style: styles.control },
            control,
            h('button', {
              type: 'button',
              disabled,
              style: styles.reset,
              title: t('resetField', { field: label }),
              'aria-label': t('resetField', { field: label }),
              onClick: () => reset(item.key, label),
            }, '↺'))))
      }

      const warnings = warningsFor(shown, t)
      const importMessageStyle = importMessage?.kind === 'error' ? styles.importError : styles.importMessage
      return h('div', { style: styles.wrap },
        h('div', { style: styles.toolbar },
          h('button', {
            type: 'button',
            disabled,
            style: styles.resetAll,
            title: t('resetAll'),
            'aria-label': t('resetAll'),
            onClick: () => resetAll(),
          }, t('resetAll')),
          h('button', {
            type: 'button',
            style: styles.action,
            'aria-label': t('exportJson'),
            onClick: exportSettings,
          }, t('exportJson'))),
        importMessage === undefined
          ? null
          : h('p', {
            role: importMessage.kind === 'error' ? 'alert' : 'status',
            'aria-live': importMessage.kind === 'error' ? 'assertive' : 'polite',
            style: importMessageStyle,
          }, importMessage.text),
        h('p', { style: styles.note }, t('note')),
        h('details', { style: styles.importBox },
          h('summary', { style: styles.importSummary }, t('importJson')),
          h('div', { style: styles.importPanel },
            h('p', { style: styles.note }, t('importHint')),
            h('textarea', {
              value: importText,
              disabled,
              placeholder: t('importPlaceholder'),
              'aria-label': t('importJson'),
              style: styles.textarea,
              onChange: (event) => setImportText(event.target.value),
            }),
            h('div', { style: styles.importActions },
              h('label', { style: styles.fileLabel },
                t('chooseFile'),
                h('input', {
                  type: 'file',
                  accept: 'application/json,.json',
                  disabled,
                  style: styles.fileInput,
                  onChange: importFile,
                })),
              h('button', {
                type: 'button',
                disabled: disabled || importText.trim().length === 0,
                style: styles.action,
                'aria-label': t('applyImport'),
                onClick: () => applyImportText(importText),
              }, t('applyImport'))))),
        writeError === undefined ? null : h('p', { role: 'alert', 'aria-live': 'assertive', style: styles.error }, writeError.message),
        warnings.length === 0 ? null : h('ul', { 'aria-live': 'polite', style: styles.warnings },
          warnings.map((warning, index) => h('li', { key: index }, warning))),
        sections.map((section) => h('section', { key: section.title, style: styles.section },
          h('h3', { style: styles.heading }, t(section.title)),
          section.rows)))
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      /** Parsing/serialization and pure form helpers are exposed for the client contract tests. */
      settingsTransfer: {
        parse: parseSettingsDocument,
        serialize: serializeSettingsDocument,
        warnings: warningsFor,
        validModelPolicies,
        memoryEnabledOf,
        acceptedEntry: acceptedEntryOf,
        batchFailureMessage,
        reconcilePending,
        createSerialQueue,
      },
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: EN, zh: ZH }), 'context-curator: locale')
        const t = ctx.locale.bind(LOCALE_NS)
        const form = ctx.configForms.get(NAMESPACE)
        const SettingsFormBound = (props) => SettingsForm(props, form, t)
        // The page exists only while the Host serves the namespace, and only for
        // the row key the bundle patch declares. The controller is owned by the
        // config-forms service and shared, so this effect never disposes it.
        ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: BUNDLE_KEY,
        }, SettingsFormBound))), 'context-curator: settings page')
      },
    }
  },
})
