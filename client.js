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

    const FIELDS = [
      { section: '触发', key: 'thresholdRatio', label: '窗口触发比例', kind: 'number', step: 0.01, hint: '0.1–0.95，取它与绝对阈值的较小值' },
      { section: '触发', key: 'thresholdTokens', label: '绝对触发阈值（tokens）', kind: 'number', hint: '0 表示只按比例' },
      { section: '压缩', key: 'targetTokens', label: '压缩后目标（tokens）', kind: 'number' },
      { section: '压缩', key: 'retainTokens', label: '保留尾部（tokens）', kind: 'number' },
      { section: '压缩', key: 'retainToolResults', label: '保留最近工具结果（个）', kind: 'number' },
      { section: '压缩', key: 'headroomTokens', label: '完成预留（tokens）', kind: 'number' },
      { section: '压缩', key: 'maxTokens', label: '摘要输出上限（tokens）', kind: 'number' },
      { section: '压缩', key: 'minShadowTokens', label: '最小可压缩区间（tokens）', kind: 'number', hint: '窗口较小时会自动下调' },
      { section: '清理', key: 'clearEnabled', label: '启用工具结果清理', kind: 'boolean', hint: '每次清理都会让前缀缓存失效一次' },
      { section: '清理', key: 'clearAtTokens', label: '清理起始压力（tokens）', kind: 'number' },
      { section: '清理', key: 'minClearTokens', label: '最小清理量（tokens）', kind: 'number' },
      { section: '清理', key: 'minResultChars', label: '最小结果长度（字符）', kind: 'number' },
      { section: '摘要', key: 'summaryMode', label: '摘要模式', kind: 'select', options: [['curator', 'curator（证据检查点）'], ['augment', 'augment（基础摘要 + 证据）'], ['basic', 'basic（内置摘要）']] },
      { section: '摘要', key: 'summaryLanguage', label: '摘要语言', kind: 'select', options: [['auto', '自动'], ['zh', '中文'], ['en', 'English']] },
      { section: '摘要', key: 'evidenceMaxTokens', label: '证据预算（tokens）', kind: 'number' },
      { section: '摘要', key: 'includeFileLedger', label: '证据包含文件清单', kind: 'boolean' },
      { section: '焦点卡', key: 'focusEnabled', label: '显示焦点卡', kind: 'boolean' },
      { section: '焦点卡', key: 'focusMaxChars', label: '焦点卡字符上限', kind: 'number' },
      { section: '焦点卡', key: 'includeGoal', label: '包含当前目标', kind: 'boolean' },
      { section: '焦点卡', key: 'includeTodos', label: '包含待办', kind: 'boolean' },
      { section: '焦点卡', key: 'includeRecentFiles', label: '包含最近文件', kind: 'boolean' },
      { section: '焦点卡', key: 'includeLastInstruction', label: '包含最后指令', kind: 'boolean' },
      { section: '焦点卡', key: 'includeResume', label: '压缩后插入 resume 卡', kind: 'boolean' },
      { section: '保护', key: 'protectLastUserMessage', label: '保护最后一条用户消息', kind: 'boolean' },
      { section: '保护', key: 'keepCurrentTurn', label: '不压缩当前回合', kind: 'boolean' },
    ]

    const styles = {
      wrap: { display: 'grid', gap: 18, padding: '4px 0 8px' },
      section: { display: 'grid', gap: 8 },
      heading: { margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '6px 0' },
      text: { display: 'grid', gap: 2, minWidth: 0 },
      label: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: 160, boxSizing: 'border-box', padding: '4px 8px', fontSize: 13,
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      note: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' },
    }

    function NumberField({ value, disabled, step, onCommit }) {
      const [text, setText] = React.useState(String(value ?? ''))
      React.useEffect(() => { setText(String(value ?? '')) }, [value])
      // An emptied field restores the current value instead of committing 0
      // (`Number('') === 0`), which would silently mean "no ceiling" or a
      // clamped minimum depending on the field.
      const commit = () => {
        if (text.trim().length === 0) {
          setText(String(value ?? ''))
          return
        }
        const number = Number(text)
        if (!Number.isFinite(number)) {
          setText(String(value ?? ''))
          return
        }
        if (number !== value) onCommit(number)
      }
      return h('input', {
        type: 'number',
        step: step ?? 1,
        value: text,
        disabled,
        style: styles.input,
        onChange: (event) => setText(event.target.value),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter' && typeof event.currentTarget?.blur === 'function') event.currentTarget.blur()
        },
      })
    }

    function TextField({ value, disabled, onCommit, options }) {
      const [text, setText] = React.useState(String(value ?? ''))
      React.useEffect(() => { setText(String(value ?? '')) }, [value])
      if (options !== undefined) {
        return h('select', {
          value: text,
          disabled,
          style: styles.input,
          onChange: (event) => { setText(event.target.value); onCommit(event.target.value) },
        }, options.map(([key, label]) => h('option', { key, value: key }, label)))
      }
      return h('input', {
        type: 'text',
        value: text,
        disabled,
        style: styles.input,
        onChange: (event) => setText(event.target.value),
        onBlur: () => { if (text !== value) onCommit(text) },
      })
    }

    /**
     * One settings form over the shared Host entry form.
     * @param props - the slot's owner props; `view` selects the summary line.
     * @param form - `ctx.configForms.get('curator-settings')` controller.
     */
    function SettingsForm(props, form) {
      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
      const [writeError, setWriteError] = React.useState(undefined)
      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

      if (props.view === 'summary') return '触发阈值、保留量、清理、摘要与焦点卡的实时设置。'

      if (snapshot.status === 'loading') return h('p', { style: styles.note }, '正在读取设置…')
      if (snapshot.status === 'unavailable' || snapshot.value === undefined) {
        return h('p', { style: styles.error }, '该设置页暂时不可用：Host 没有提供 curator-settings 命名空间，或已存的值不符合当前 schema；可直接编辑 profile 的 cordis.patch.yml 修正。')
      }

      const value = snapshot.value
      const disabled = snapshot.writable === false
      const write = (field, next) => {
        setWriteError(undefined)
        form.set(field, next).then((accepted) => {
          if (!accepted) setWriteError(`“${field}”没有保存：Host 拒绝了这次修改。`)
        }).catch((error) => {
          setWriteError(`“${field}”没有保存：${error instanceof Error ? error.message : String(error)}`)
        })
      }

      const sections = []
      let current = null
      for (const field of FIELDS) {
        if (current === null || current.title !== field.section) {
          current = { title: field.section, rows: [] }
          sections.push(current)
        }
        const control = field.kind === 'boolean'
          ? h('input', {
            type: 'checkbox',
            checked: value[field.key] === true,
            disabled,
            style: { width: 16, height: 16, accentColor: 'var(--dsw-alias-brand-primary)' },
            onChange: (event) => write(field.key, event.target.checked),
          })
          : field.kind === 'select'
            ? h(TextField, { value: value[field.key], disabled, options: field.options, onCommit: (next) => write(field.key, next) })
            : h(NumberField, { value: value[field.key], disabled, step: field.step, onCommit: (next) => write(field.key, next) })
        current.rows.push(h('div', { key: field.key, 'data-field': field.key, style: styles.row },
          h('div', { style: styles.text },
            h('span', { style: styles.label }, field.label),
            field.hint === undefined ? null : h('span', { style: styles.hint }, field.hint)),
          control))
      }

      return h('div', { style: styles.wrap },
        h('p', { style: styles.note }, '修改即时生效；压力压缩会继承这些值，模型切换与溢出恢复沿用预设基线，测试模式保持 65k 基准。'),
        writeError === undefined ? null : h('p', { style: styles.error, role: 'status' }, writeError),
        sections.map((section) => h('section', { key: section.title, style: styles.section },
          h('h3', { style: styles.heading }, section.title),
          section.rows)))
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const form = ctx.configForms.get(NAMESPACE)
        const SettingsFormBound = (props) => SettingsForm(props, form)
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