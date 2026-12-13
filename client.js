/**
 * Browser half of the context curator's settings page.
 *
 * The page lives on the Plugins page: `plugins.row.config` is keyed by
 * `<package name>#<row id>` with the row id the bundle's patch declares, and a
 * registered entry gives that row a configure control that opens the row's own
 * page. `ctx.configForms.get` binds the same Host settings namespace the row's
 * `Config` is served as, so every value writes through the shared form and the
 * volatile Config updates in place — the preset engine sees the change without
 * a restart.
 *
 * Visible text goes through the Client locale service; the Host still owns
 * validation, but the form mirrors the schema ranges so a typo is caught before
 * a round trip and a rejected write is reported instead of silently ignored.
 *
 * `dsh-client-modules` attaches this file to the Loader row whose specifier is
 * the bare package name, so the bundle patch must keep the `curator-settings`
 * row on `@local/dsh-context-curator` itself.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-context-curator',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** `<package name>#<row id>`, the key the Plugins page dispatches. */
    const ROW_KEY = '@local/dsh-context-curator#curator-settings'
    /** Settings namespace of that row: its Loader entry id. */
    const NAMESPACE = 'curator-settings'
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
      field('section.trigger', 'thresholdRatio', 'number', {
        step: 0.01, min: 0.1, max: 0.95, hintKey: 'field.thresholdRatio.hint',
      }),
      field('section.trigger', 'thresholdTokens', 'number', {
        min: 0, max: 10_000_000, hintKey: 'field.thresholdTokens.hint',
      }),
      field('section.compaction', 'targetTokens', 'number', { min: 2000, max: 10_000_000 }),
      field('section.compaction', 'retainTokens', 'number', { min: 1000, max: 10_000_000 }),
      field('section.compaction', 'retainToolResults', 'number', { min: 0, max: 50 }),
      field('section.compaction', 'headroomTokens', 'number', { min: 0, max: 10_000_000 }),
      field('section.compaction', 'maxTokens', 'number', {
        min: 1024, max: 100_000, hintKey: 'field.maxTokens.hint',
      }),
      field('section.compaction', 'minShadowTokens', 'number', {
        min: 0, max: 10_000_000, hintKey: 'field.minShadowTokens.hint',
      }),
      field('section.clear', 'clearEnabled', 'boolean', { hintKey: 'field.clearEnabled.hint' }),
      field('section.clear', 'clearAtTokens', 'number', { min: 0, max: 10_000_000 }),
      field('section.clear', 'minClearTokens', 'number', { min: 0, max: 10_000_000 }),
      field('section.clear', 'ptcDuplicatePrograms', 'boolean'),
      field('section.clear', 'ptcMinClearTokens', 'number', { min: 0, max: 10_000_000 }),
      field('section.clear', 'minResultChars', 'number', { min: 0, max: 10_000_000 }),
      field('section.summary', 'summaryMode', 'select', {
        options: [
          ['curator', 'option.summaryMode.curator'],
          ['augment', 'option.summaryMode.augment'],
          ['basic', 'option.summaryMode.basic'],
        ],
      }),
      field('section.summary', 'summaryLanguage', 'select', {
        options: [
          ['auto', 'option.summaryLanguage.auto'],
          ['zh', 'option.summaryLanguage.zh'],
          ['en', 'option.summaryLanguage.en'],
        ],
      }),
      field('section.summary', 'evidenceMaxTokens', 'number', { min: 0, max: 100_000 }),
      field('section.summary', 'includeFileLedger', 'boolean'),
      field('section.summary', 'includePtcEvidence', 'boolean'),
      field('section.focus', 'focusEnabled', 'boolean'),
      field('section.focus', 'focusMaxChars', 'number', { min: 200, max: 20_000 }),
      field('section.focus', 'includeGoal', 'boolean'),
      field('section.focus', 'includeTodos', 'boolean'),
      field('section.focus', 'includeRecentFiles', 'boolean'),
      field('section.focus', 'includeLastInstruction', 'boolean'),
      field('section.focus', 'includeResume', 'boolean'),
      field('section.focus', 'includePtcDispatch', 'boolean'),
      field('section.focus', 'ptcWindowEvents', 'number', { min: 100, max: 10_000 }),
      field('section.protection', 'protectLastUserMessage', 'boolean'),
      field('section.protection', 'keepCurrentTurn', 'boolean'),
    ]

    const EN = {
      'summary': 'Live trigger, retention, clearing, summary, and focus-card settings.',
      'loading': 'Reading settings…',
      'unavailable': 'This settings page is unavailable: the Host did not serve the curator-settings namespace, or the stored values do not match the current schema. Edit the profile cordis.patch.yml directly to recover.',
      'note': 'Changes apply immediately. Pressure compaction inherits these values; model-switch and overflow recovery keep the preset baseline, and the benchmark preset keeps its 65k baseline. The summary output cap applies to curator summary mode.',
      'reset': 'Reset',
      'resetField': 'Reset {field} to the preset default',
      'writeFailed': 'Could not save “{field}”: {reason}',
      'rejected': 'the Host rejected this value; check the allowed range',
      'outOfRange': 'Enter a value between {min} and {max}',
      'section.trigger': 'Trigger',
      'section.compaction': 'Compaction',
      'section.clear': 'Clearing',
      'section.summary': 'Summary',
      'section.focus': 'Focus card',
      'section.protection': 'Protection',
      'field.thresholdRatio.label': 'Window trigger ratio',
      'field.thresholdRatio.hint': '0.1–0.95; the smaller of this ratio and the absolute ceiling',
      'field.thresholdTokens.label': 'Absolute trigger (tokens)',
      'field.thresholdTokens.hint': '0 disables the absolute ceiling',
      'field.targetTokens.label': 'Post-checkpoint target (tokens)',
      'field.retainTokens.label': 'Verbatim tail (tokens)',
      'field.retainToolResults.label': 'Tool results kept whole',
      'field.headroomTokens.label': 'Completion reserve (tokens)',
      'field.maxTokens.label': 'Summary output cap (tokens)',
      'field.maxTokens.hint': 'Curator summary mode only',
      'field.minShadowTokens.label': 'Smallest span to compact (tokens)',
      'field.minShadowTokens.hint': 'Scaled down automatically on small windows',
      'field.clearEnabled.label': 'Clear stale tool results',
      'field.clearEnabled.hint': 'Each clearing pass invalidates the prefix cache once',
      'field.clearAtTokens.label': 'Clearing start pressure (tokens)',
      'field.minClearTokens.label': 'Minimum clearing saving (tokens)',
      'field.ptcDuplicatePrograms.label': 'Clear duplicate read-only PTC programs',
      'field.ptcDuplicatePrograms.hint': 'Only older results of identical successful read-only run_code programs',
      'field.ptcMinClearTokens.label': 'PTC clearing saving floor (tokens)',
      'field.minResultChars.label': 'Shortest result to clear (characters)',
      'field.summaryMode.label': 'Summary mode',
      'field.summaryLanguage.label': 'Summary language',
      'field.evidenceMaxTokens.label': 'Evidence budget (tokens)',
      'field.includeFileLedger.label': 'Include the file ledger in evidence',
      'field.includePtcEvidence.label': 'Include PTC dispatch facts in evidence',
      'field.focusEnabled.label': 'Show the focus card',
      'field.focusMaxChars.label': 'Focus card character budget',
      'field.includeGoal.label': 'Include the current goal',
      'field.includeTodos.label': 'Include open todos',
      'field.includeRecentFiles.label': 'Include recently touched files',
      'field.includeLastInstruction.label': 'Include the last user instruction',
      'field.includeResume.label': 'Insert the resume card after a checkpoint',
      'field.includePtcDispatch.label': 'Use PTC dispatch facts in the focus card',
      'field.ptcWindowEvents.label': 'PTC focus scan window (events)',
      'field.protectLastUserMessage.label': 'Protect the last user message',
      'field.keepCurrentTurn.label': 'Never compact the current turn',
      'option.summaryMode.curator': 'curator (evidence checkpoint)',
      'option.summaryMode.augment': 'augment (base summary + evidence)',
      'option.summaryMode.basic': 'basic (shipped summary)',
      'option.summaryLanguage.auto': 'Auto',
      'option.summaryLanguage.zh': 'Chinese',
      'option.summaryLanguage.en': 'English',
      'warning.thresholdLow': 'Trigger {threshold} is below the safe minimum; the engine will raise it.',
      'warning.thresholdBelowTarget': 'Trigger {threshold} is not above target {target}; the engine will raise it above the target.',
      'warning.retainAboveTarget': 'Retention {retain} is not below target {target}.',
      'warning.shadowAboveTarget': 'Minimum shadow {shadow} exceeds target {target}; checkpoints may never run.',
      'warning.retainToolResults': 'Keeping {count} tool results can retain the whole surface.',
      'warning.headroom': 'Headroom {headroom} may consume the pressure budget on a smaller window.',
      'warning.clearAt': 'Clearing starts at {clearAt}, at or below target {target}.',
      'warning.minClearZero': 'A zero clearing floor allows a cache-invalidating pass for any saving.',
    }

    const ZH = {
      'summary': '触发阈值、保留量、清理、摘要与焦点卡的实时设置。',
      'loading': '正在读取设置…',
      'unavailable': '该设置页暂时不可用：Host 没有提供 curator-settings 命名空间，或已存的值不符合当前 schema；可直接编辑 profile 的 cordis.patch.yml 修正。',
      'note': '修改即时生效。压力压缩会继承这些值；模型切换与溢出恢复沿用预设基线，测试模式保持 65k 基准。摘要输出上限仅作用于 curator 摘要模式。',
      'reset': '重置',
      'resetField': '将「{field}」恢复为预设默认值',
      'writeFailed': '「{field}」没有保存：{reason}',
      'rejected': 'Host 拒绝了这次修改；请检查允许范围',
      'outOfRange': '请输入 {min} 到 {max} 之间的值',
      'section.trigger': '触发',
      'section.compaction': '压缩',
      'section.clear': '清理',
      'section.summary': '摘要',
      'section.focus': '焦点卡',
      'section.protection': '保护',
      'field.thresholdRatio.label': '窗口触发比例',
      'field.thresholdRatio.hint': '0.1–0.95，取它与绝对阈值的较小值',
      'field.thresholdTokens.label': '绝对触发阈值（tokens）',
      'field.thresholdTokens.hint': '0 表示只按比例',
      'field.targetTokens.label': '压缩后目标（tokens）',
      'field.retainTokens.label': '保留尾部（tokens）',
      'field.retainToolResults.label': '保留最近工具结果（个）',
      'field.headroomTokens.label': '完成预留（tokens）',
      'field.maxTokens.label': '摘要输出上限（tokens）',
      'field.maxTokens.hint': '仅 curator 摘要模式生效',
      'field.minShadowTokens.label': '最小可压缩区间（tokens）',
      'field.minShadowTokens.hint': '窗口较小时会自动下调',
      'field.clearEnabled.label': '启用工具结果清理',
      'field.clearEnabled.hint': '每次清理都会让前缀缓存失效一次',
      'field.clearAtTokens.label': '清理起始压力（tokens）',
      'field.minClearTokens.label': '最小清理量（tokens）',
      'field.ptcDuplicatePrograms.label': '清理重复的只读 PTC 程序结果',
      'field.ptcDuplicatePrograms.hint': '仅清理成功、只读、代码相同的旧 run_code 结果',
      'field.ptcMinClearTokens.label': 'PTC 清理门槛（tokens）',
      'field.minResultChars.label': '最小结果长度（字符）',
      'field.summaryMode.label': '摘要模式',
      'field.summaryLanguage.label': '摘要语言',
      'field.evidenceMaxTokens.label': '证据预算（tokens）',
      'field.includeFileLedger.label': '证据包含文件清单',
      'field.includePtcEvidence.label': '证据包含 PTC dispatch 事实',
      'field.focusEnabled.label': '显示焦点卡',
      'field.focusMaxChars.label': '焦点卡字符上限',
      'field.includeGoal.label': '包含当前目标',
      'field.includeTodos.label': '包含未完成待办',
      'field.includeRecentFiles.label': '包含最近文件',
      'field.includeLastInstruction.label': '包含最后指令',
      'field.includeResume.label': '压缩后插入 resume 卡',
      'field.includePtcDispatch.label': '焦点卡使用 PTC dispatch 事实',
      'field.ptcWindowEvents.label': 'PTC 焦点卡扫描窗口（事件数）',
      'field.protectLastUserMessage.label': '保护最后一条用户消息',
      'field.keepCurrentTurn.label': '不压缩当前回合',
      'option.summaryMode.curator': 'curator（证据检查点）',
      'option.summaryMode.augment': 'augment（基础摘要 + 证据）',
      'option.summaryMode.basic': 'basic（内置摘要）',
      'option.summaryLanguage.auto': '自动',
      'option.summaryLanguage.zh': '中文',
      'option.summaryLanguage.en': 'English',
      'warning.thresholdLow': '触发阈值 {threshold} 低于安全下限，引擎会自动上调。',
      'warning.thresholdBelowTarget': '触发阈值 {threshold} 不高于目标 {target}，引擎会上调到目标之上。',
      'warning.retainAboveTarget': '保留尾部 {retain} 不小于目标 {target}。',
      'warning.shadowAboveTarget': '最小可压缩区间 {shadow} 大于目标 {target}，可能永远无法压缩。',
      'warning.retainToolResults': '保留 {count} 个工具结果可能吞掉整个可压缩区间。',
      'warning.headroom': '完成预留 {headroom} 在较小窗口上可能耗尽压力预算。',
      'warning.clearAt': '清理起始压力 {clearAt} 不高于目标 {target}。',
      'warning.minClearZero': '最小清理量为 0 时，任何微小节省都会触发一次缓存失效。',
    }

    /** Settings combinations worth surfacing before a write reaches the engine. */
    function warningsFor(value, t) {
      const warnings = []
      const threshold = typeof value.thresholdTokens === 'number' ? value.thresholdTokens : 0
      const target = typeof value.targetTokens === 'number' ? value.targetTokens : 0
      const retain = typeof value.retainTokens === 'number' ? value.retainTokens : 0
      const shadow = typeof value.minShadowTokens === 'number' ? value.minShadowTokens : 0
      const headroom = typeof value.headroomTokens === 'number' ? value.headroomTokens : 0
      const clearAt = typeof value.clearAtTokens === 'number' ? value.clearAtTokens : 0
      if (threshold > 0 && threshold < 10_000) {
        warnings.push(t('warning.thresholdLow', { threshold }))
      }
      if (threshold > 0 && threshold <= target) {
        warnings.push(t('warning.thresholdBelowTarget', { threshold, target }))
      }
      if (retain >= target && target > 0) {
        warnings.push(t('warning.retainAboveTarget', { retain, target }))
      }
      if (shadow > target && target > 0) {
        warnings.push(t('warning.shadowAboveTarget', { shadow, target }))
      }
      if (typeof value.retainToolResults === 'number' && value.retainToolResults > 10) {
        warnings.push(t('warning.retainToolResults', { count: value.retainToolResults }))
      }
      if (headroom > 131_072) {
        warnings.push(t('warning.headroom', { headroom }))
      }
      if (value.clearEnabled === true) {
        if (clearAt <= target) warnings.push(t('warning.clearAt', { clearAt, target }))
        if (value.minClearTokens === 0) warnings.push(t('warning.minClearZero'))
      }
      return warnings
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
     * @param form - `ctx.configForms.get('curator-settings')` controller.
     * @param t - Client locale translate function for this bundle.
     */
    function SettingsForm(props, form, t) {
      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
      const [writeError, setWriteError] = React.useState(undefined)
      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

      if (props.view === 'summary') return t('summary')

      if (snapshot.status === 'loading') return h('p', { style: styles.note }, t('loading'))
      if (snapshot.status === 'unavailable' || snapshot.value === undefined) {
        return h('p', { style: styles.error }, t('unavailable'))
      }

      const value = snapshot.value
      const disabled = snapshot.writable === false
      const write = (field, next, label) => {
        setWriteError(undefined)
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
      return h('div', { style: styles.wrap },
        h('p', { style: styles.note }, t('note')),
        writeError === undefined ? null : h('p', { role: 'alert', 'aria-live': 'assertive', style: styles.error }, writeError.message),
        warnings.length === 0 ? null : h('ul', { 'aria-live': 'polite', style: styles.warnings },
          warnings.map((warning, index) => h('li', { key: index }, warning))),
        sections.map((section) => h('section', { key: section.title, style: styles.section },
          h('h3', { style: styles.heading }, t(section.title)),
          section.rows)))
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: EN, zh: ZH }), 'context-curator: locale')
        const t = ctx.locale.bind(LOCALE_NS)
        const form = ctx.configForms.get(NAMESPACE)
        const SettingsFormBound = (props) => SettingsForm(props, form, t)
        // The page exists only while the Host serves the namespace, and only for
        // the row key the bundle patch declares. The controller is owned by the
        // config-forms service and shared, so this effect never disposes it.
        ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
        }, SettingsFormBound))), 'context-curator: settings page')
      },
    }
  },
})