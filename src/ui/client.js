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
      field('section.ratio', 'targetPercent', 'number', { min: 1, max: 100 }),
      field('section.ratio', 'retainPercent', 'number', { min: 1, max: 100 }),
      field('section.ratio', 'minShadowPercent', 'number', { min: 1, max: 100 }),
      field('section.summary', 'summaryLanguage', 'select', {
        options: [
          ['auto', 'option.summaryLanguage.auto'],
          ['zh', 'option.summaryLanguage.zh'],
          ['en', 'option.summaryLanguage.en'],
        ],
      }),
      field('section.summary', 'summarizationProvider', 'text', {
        maxLength: 120, hintKey: 'field.summarizationProvider.hint',
      }),
      field('section.summary', 'summarizationModel', 'text', {
        maxLength: 120, hintKey: 'field.summarizationModel.hint',
      }),
    ]

    // Values a cleared override reverts to with the empty runtime row.
    const SCHEMA_DEFAULTS = Object.freeze({
      clearEnabled: false,
      memoryEnabled: true,
      focusEnabled: true,
      triggerPercent: 53,
      targetPercent: 21,
      retainPercent: 4,
      minShadowPercent: 11,
      summaryLanguage: 'auto',
      summarizationProvider: '',
      summarizationModel: '',
    })

    const EN = {
      'summary': 'Budget factors and switches. Defaults apply unless a per-model policy overrides them.',
      'loading': 'Reading settings…',
      'unavailable': 'This settings page is unavailable: the Host did not serve the curator-runtime namespace, or the stored values do not match the current schema. Edit the profile cordis.patch.yml directly to recover.',
      'note': 'Changes apply from the next transaction; an in-flight checkpoint keeps its snapshot. Percentages use the current model window after its output reservation and a 5% safety margin.',
      'reset': 'Reset',
      'resetField': 'Clear the {field} override',
      'resetAll': 'Reset all',
      'resetAllDone': 'All overrides cleared; fields return to schema defaults.',
      'saveRoute': 'Save route',
      'clearRoute': 'Clear route',
      'routeSaved': 'Summary route saved as one atomic pair.',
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
      'importPoliciesError': 'Import failed: "modelPolicies" must be an array of valid route policies with complete factor sets and paired summary routes.',
      'importFileError': 'Could not read the selected file.',
      'atomicUnavailable': 'This Host does not support atomic multi-field saves. The change was not written.',
      'writeFailed': 'Could not save “{field}”: {reason}',
      'rejected': 'the Host rejected this value; check the allowed range',
      'outOfRange': 'Enter a whole number between {min} and {max}',
      'section.runtime': 'Runtime',
      'section.ratio': 'Budget factors',
      'section.summary': 'Summary',
      'field.clearEnabled.label': 'Clear stale tool results',
      'field.clearEnabled.hint': 'Each clearing pass invalidates the prefix cache once',
      'field.memoryEnabled.label': 'Keep key memory',
      'field.focusEnabled.label': 'Show the context card',
      'field.triggerPercent.label': 'Start at (% of budget)',
      'field.triggerPercent.hint': 'Share of the model working budget used before a checkpoint starts.',
      'field.targetPercent.label': 'Target after a checkpoint (%)',
      'field.retainPercent.label': 'Recent work kept (%)',
      'field.minShadowPercent.label': 'Smallest span to rewrite (%)',
      'field.summaryLanguage.label': 'Summary language',
      'field.summarizationProvider.label': 'Summary provider',
      'field.summarizationProvider.hint': 'Optional. Leave both empty to use the current model.',
      'field.summarizationModel.label': 'Summary model',
      'field.summarizationModel.hint': 'Must be set together with the provider.',
      'option.summaryLanguage.auto': 'Auto',
      'option.summaryLanguage.zh': 'Chinese',
      'option.summaryLanguage.en': 'English',
      'warning.targetAboveTrigger': 'Target {target}% must be below trigger {trigger}%.',
      'warning.retainAboveTarget': 'Recent work {retain}% must be below target {target}%.',
      'warning.shadowAboveTarget': 'Smallest span {shadow}% must not exceed target {target}%.',
      'warning.summaryPair': 'Summary provider and model must be empty together or set together.',
    }

    const ZH = {
      'summary': '预算比例和开关。默认值生效，除非被按模型策略覆盖。',
      'loading': '正在读取设置…',
      'unavailable': '该设置页暂时不可用：Host 没有提供 curator-runtime 命名空间，或已存的值不符合当前 schema；可直接编辑 profile 的 cordis.patch.yml 修正。',
      'note': '修改从下一次事务起生效；进行中的压缩继续使用开始时的快照。百分比按当前模型窗口计算，先扣除输出预留和 5% 安全余量。',
      'reset': '重置',
      'resetField': '清除「{field}」的覆盖值',
      'resetAll': '重置全部',
      'resetAllDone': '已清除全部覆盖值，字段恢复为默认设置。',
      'saveRoute': '保存摘要路由',
      'clearRoute': '清除摘要路由',
      'routeSaved': '摘要提供者与模型已作为一对原子保存。',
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
      'rejected': 'Host 拒绝了这次修改；请检查允许范围',
      'outOfRange': '请输入 {min} 到 {max} 之间的整数',
      'section.runtime': '运行',
      'section.ratio': '预算比例',
      'section.summary': '摘要',
      'field.clearEnabled.label': '清理过期的工具结果',
      'field.clearEnabled.hint': '每次清理都会让前缀缓存失效一次',
      'field.memoryEnabled.label': '保留关键记忆',
      'field.focusEnabled.label': '显示上下文提示卡',
      'field.triggerPercent.label': '触发点（占可用预算 %）',
      'field.triggerPercent.hint': '已用上下文达到这个比例时开始整理。',
      'field.targetPercent.label': '整理后目标（%）',
      'field.retainPercent.label': '最近内容保留量（%）',
      'field.minShadowPercent.label': '最小整理比例（%）',
      'field.summaryLanguage.label': '摘要语言',
      'field.summarizationProvider.label': '摘要 provider',
      'field.summarizationProvider.hint': '可选。留空时使用当前模型。',
      'field.summarizationModel.label': '摘要模型',
      'field.summarizationModel.hint': '必须和 provider 一起填写。',
      'option.summaryLanguage.auto': '自动',
      'option.summaryLanguage.zh': '中文',
      'option.summaryLanguage.en': 'English',
      'warning.targetAboveTrigger': '目标 {target}% 必须低于触发点 {trigger}%。',
      'warning.retainAboveTarget': '最近内容保留量 {retain}% 必须低于目标 {target}%。',
      'warning.shadowAboveTarget': '最小整理比例 {shadow}% 不能大于目标 {target}%。',
      'warning.summaryPair': '摘要 provider 与 model 必须同时为空或同时填写。',
      'importPoliciesError': '导入失败："modelPolicies" 必须是有效的路由策略数组，比例因子必须完整成组，摘要 provider/model 必须成对填写。',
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
      if (shadow > target && target > 0) {
        warnings.push(t('warning.shadowAboveTarget', { shadow, target }))
      }
      const provider = typeof value.summarizationProvider === 'string' ? value.summarizationProvider.trim() : ''
      const model = typeof value.summarizationModel === 'string' ? value.summarizationModel.trim() : ''
      if ((provider.length === 0) !== (model.length === 0)) warnings.push(t('warning.summaryPair'))
      return warnings
    }

    function validModelPolicies(value) {
      if (!Array.isArray(value)) return false
      const factors = ['triggerPercent', 'targetPercent', 'retainPercent', 'minShadowPercent']
      const allowed = new Set(['provider', 'model', ...factors, 'summarizationProvider', 'summarizationModel'])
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
          if (policy.targetPercent >= policy.triggerPercent
            || policy.retainPercent >= policy.targetPercent
            || policy.minShadowPercent > policy.targetPercent) return false
        }
        const hasProvider = policy.summarizationProvider !== undefined
        const hasModel = policy.summarizationModel !== undefined
        if (hasProvider !== hasModel) return false
        if (hasProvider && (typeof policy.summarizationProvider !== 'string'
          || typeof policy.summarizationModel !== 'string'
          || (policy.summarizationProvider.length === 0) !== (policy.summarizationModel.length === 0))) return false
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
      if (def.kind === 'text') {
        return typeof value === 'string' && value.length <= (def.maxLength ?? 120) ? undefined : 'type'
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'type'
      if (!Number.isInteger(value)) return 'integer'
      if ((def.min !== undefined && value < def.min) || (def.max !== undefined && value > def.max)) {
        return 'range'
      }
      return undefined
    }

    /**
     * Parse an export document (or a bare values object).
     * @param {string} text
     * @returns {{ ok: true, values: Record<string, unknown>, unknown: string[] } | { ok: false, error: object }}
     */
    function parseSettingsDocument(text) {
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
      for (const [key, value] of Object.entries(source)) {
        if (key === 'modelPolicies') {
          if (!validModelPolicies(value)) return importFailure('policies')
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
      React.useEffect(() => { setText(String(value ?? '')) }, [value])
      const commit = () => {
        if (text.trim().length === 0) {
          setText(String(value ?? ''))
          return
        }
        const number = Number(text)
        if (!Number.isFinite(number)
          || !Number.isInteger(number)
          || (min !== undefined && number < min)
          || (max !== undefined && number > max)) {
          setText(String(value ?? ''))
          onReject?.()
          return
        }
        if (number !== value) onCommit(number)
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

    /**
     * Free-text field for a provider or model id. An empty value clears the
     * override, which returns the summary to the routed provider/model.
     * @param props - input identity, current value, and commit callback.
     */
    function TextField({ value, disabled, id, label, describedBy, invalid, maxLength, onCommit, onReject }) {
      const [text, setText] = React.useState(typeof value === 'string' ? value : '')
      React.useEffect(() => { setText(typeof value === 'string' ? value : '') }, [value])
      const commit = () => {
        const next = text.trim()
        if (maxLength !== undefined && next.length > maxLength) {
          setText(typeof value === 'string' ? value : '')
          onReject?.()
          return
        }
        if (next !== (typeof value === 'string' ? value : '')) onCommit(next)
      }
      return h('input', {
        id,
        type: 'text',
        value: text,
        maxLength,
        disabled,
        spellCheck: false,
        autoComplete: 'off',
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

    /**
     * Provider and model form one domain value. Editing them independently
     * could never save a route from an initially empty pair, because the first
     * field alone is invalid. Draft both here and commit one atomic mutation.
     */
    function SummaryRouteField({ provider, model, disabled, t, onSave, onClear }) {
      const [draftProvider, setDraftProvider] = React.useState(provider)
      const [draftModel, setDraftModel] = React.useState(model)
      React.useEffect(() => {
        setDraftProvider(provider)
        setDraftModel(model)
      }, [provider, model])
      const normalizedProvider = draftProvider.trim()
      const normalizedModel = draftModel.trim()
      const dirty = normalizedProvider !== provider || normalizedModel !== model
      const overLength = normalizedProvider.length > 120 || normalizedModel.length > 120
      const labelProvider = t('field.summarizationProvider.label')
      const labelModel = t('field.summarizationModel.label')
      return h('div', { 'data-field': 'summaryRoute', style: styles.row },
        h('div', { style: styles.text },
          h('label', { htmlFor: 'curator-field-summarizationProvider', style: styles.label }, labelProvider),
          h('span', { style: styles.hint }, t('field.summarizationProvider.hint')),
          h('label', { htmlFor: 'curator-field-summarizationModel', style: { ...styles.label, marginTop: 10 } }, labelModel),
          h('span', { style: styles.hint }, t('field.summarizationModel.hint'))),
        h('div', { style: styles.control },
          h('input', {
            id: 'curator-field-summarizationProvider',
            type: 'text', value: draftProvider, maxLength: 120, disabled, spellCheck: false, autoComplete: 'off',
            'aria-label': labelProvider, style: styles.input,
            onChange: event => setDraftProvider(event.target.value),
          }),
          h('input', {
            id: 'curator-field-summarizationModel',
            type: 'text', value: draftModel, maxLength: 120, disabled, spellCheck: false, autoComplete: 'off',
            'aria-label': labelModel, style: { ...styles.input, marginTop: 6 },
            onChange: event => setDraftModel(event.target.value),
          }),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h('button', {
              type: 'button',
              disabled: disabled || !dirty || overLength,
              style: styles.action,
              onClick: () => onSave(normalizedProvider, normalizedModel),
            }, t('saveRoute')),
            h('button', {
              type: 'button',
              disabled: disabled || (provider.length === 0 && model.length === 0),
              style: styles.reset,
              onClick: onClear,
            }, t('clearRoute')))))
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
      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
      const [writeError, setWriteError] = React.useState(undefined)
      const [busy, setBusy] = React.useState(undefined)
      const [importText, setImportText] = React.useState('')
      const [importMessage, setImportMessage] = React.useState(undefined)
      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

      if (props.view === 'summary') return t('summary')

      if (snapshot.status === 'loading') return h('p', { style: styles.note }, t('loading'))
      if (snapshot.status === 'unavailable' || snapshot.value === undefined) {
        return h('p', { style: styles.error }, t('unavailable'))
      }

      const value = snapshot.value
      const disabled = snapshot.writable === false || busy !== undefined
      const rejectedRelation = (candidate) => warningsFor(candidate, t)
      const write = (field, next, label) => {
        setWriteError(undefined)
        const relation = rejectedRelation({ ...value, [field]: next })
        if (relation.length > 0) {
          setWriteError({ field, message: relation.join(' ') })
          return
        }
        form.set(field, next).then((accepted) => {
          if (!accepted) {
            setWriteError({ field, message: t('writeFailed', { field: label, reason: t('rejected') }) })
          }
        }).catch((error) => {
          setWriteError({
            field,
            message: t('writeFailed', {
              field: label,
              reason: error instanceof Error ? error.message : String(error),
            }),
          })
        })
      }
      const reset = (field, label) => {
        setWriteError(undefined)
        const restored = snapshot.base?.[field] ?? SCHEMA_DEFAULTS[field]
        const relation = rejectedRelation({ ...value, [field]: restored })
        if (relation.length > 0) {
          setWriteError({ field, message: relation.join(' ') })
          return
        }
        form.unset(field).then((accepted) => {
          if (!accepted) {
            setWriteError({ field, message: t('writeFailed', { field: label, reason: t('rejected') }) })
          }
        }).catch((error) => {
          setWriteError({
            field,
            message: t('writeFailed', {
              field: label,
              reason: error instanceof Error ? error.message : String(error),
            }),
          })
        })
      }

      const labelFor = key => {
        const def = FIELD_BY_KEY.get(key)
        return def === undefined ? key : t(def.labelKey)
      }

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
        const candidate = { ...value }
        for (const action of actions) {
          candidate[action.field] = action.op === 'unset'
            ? (snapshot.base?.[action.field] ?? SCHEMA_DEFAULTS[action.field])
            : action.value
        }
        const relation = rejectedRelation(candidate)
        if (relation.length > 0) {
          setImportMessage({ kind: 'error', text: relation.join(' ') })
          setBusy(undefined)
          return false
        }
        let currentAction
        try {
          if (typeof form.mutate === 'function') {
            const operations = actions.map(action => action.op === 'unset'
              ? { op: 'unset', path: [action.field] }
              : { op: 'set', path: [action.field], value: action.value })
            const accepted = await form.mutate(operations)
            if (!accepted) {
              setImportMessage({ kind: 'error', text: t('writeFailed', { field: '', reason: t('rejected') }) })
              return false
            }
            setImportMessage({ kind: 'success', text: successText })
            return true
          }
          // A sequence of single-field writes can leave a half-paired route or
          // partial import after a failure. Never claim atomicity without the
          // Host's multi-operation mutate API.
          setImportMessage({ kind: 'error', text: t('atomicUnavailable') })
          return false
        } catch (error) {
          const field = currentAction?.field
          const message = t('writeFailed', {
            field: labelFor(field),
            reason: error instanceof Error ? error.message : String(error),
          })
          setImportMessage({ kind: 'error', text: message })
          return false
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
        const parsed = parseSettingsDocument(text)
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

      const exportSettings = () => {
        setWriteError(undefined)
        const text = JSON.stringify(serializeSettingsDocument(value), null, 2)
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
        if (item.key === 'summarizationModel') continue
        if (item.key === 'summarizationProvider') {
          current.rows.push(h(SummaryRouteField, {
            key: 'summaryRoute',
            provider: typeof value.summarizationProvider === 'string' ? value.summarizationProvider : '',
            model: typeof value.summarizationModel === 'string' ? value.summarizationModel : '',
            disabled,
            t,
            onSave: (provider, model) => applyBatch([
              { op: 'set', field: 'summarizationProvider', value: provider },
              { op: 'set', field: 'summarizationModel', value: model },
            ], t('routeSaved')),
            onClear: () => applyBatch([
              { op: 'set', field: 'summarizationProvider', value: '' },
              { op: 'set', field: 'summarizationModel', value: '' },
            ], t('routeSaved')),
          }))
          continue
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
            checked: value[item.key] === true,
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
              value: value[item.key],
              disabled,
              options: item.options,
              label,
              describedBy: hintId,
              invalid,
              t,
              onCommit: (next) => write(item.key, next, label),
            })
            : item.kind === 'text'
              ? h(TextField, {
                id,
                value: value[item.key],
                disabled,
                maxLength: item.maxLength,
                label,
                describedBy: hintId,
                invalid,
                onCommit: (next) => write(item.key, next, label),
                onReject: () => setWriteError({
                  field: item.key,
                  message: t('outOfRange', { min: 0, max: item.maxLength ?? 120 }),
                }),
              })
              : h(NumberField, {
              id,
              value: value[item.key],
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

      const warnings = warningsFor(value, t)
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
            disabled,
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
      /** Parsing/serialization is exposed for the client contract tests. */
      settingsTransfer: {
        parse: parseSettingsDocument,
        serialize: serializeSettingsDocument,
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
