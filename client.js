/**
 * Browser half of the context curator's settings page.
 *
 * The page occupies the official Plugins bundle page: the plugin manager
 * renders `plugins.row.config` for the `curator-settings` row, and the form is
 * the Host settings form controller for the same profile entry
 * (`ctx.configForms`). Every value writes immediately; the Host service updates
 * the volatile Config in place, so the engine sees the change without a
 * restart.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-context-curator',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROW_KEY = '@local/dsh-context-curator#curator-settings'
    const NAMESPACE = 'curator-settings'

    const FIELDS = [
      { section: '触发', key: 'thresholdRatio', label: '窗口触发比例', kind: 'number', step: 0.01, hint: '0.1–0.95，取它与绝对阈值的较小值' },
      { section: '触发', key: 'thresholdTokens', label: '绝对触发阈值（tokens）', kind: 'number', hint: '0 表示只按比例' },
      { section: '压缩', key: 'targetTokens', label: '压缩后目标（tokens）', kind: 'number' },
      { section: '压缩', key: 'retainTokens', label: '保留尾部（tokens）', kind: 'number' },
      { section: '压缩', key: 'retainToolResults', label: '保留最近工具结果（个）', kind: 'number' },
      { section: '压缩', key: 'headroomTokens', label: '完成预留（tokens）', kind: 'number' },
      { section: '压缩', key: 'maxTokens', label: '摘要输出上限（tokens）', kind: 'number' },
      { section: '清理', key: 'clearEnabled', label: '启用工具结果清理', kind: 'boolean', hint: '每次清理都会让前缀缓存失效一次' },
      { section: '清理', key: 'clearAtTokens', label: '清理起始压力（tokens）', kind: 'number' },
      { section: '清理', key: 'minClearTokens', label: '最小清理量（tokens）', kind: 'number' },
      { section: '清理', key: 'minResultChars', label: '最小结果长度（字符）', kind: 'number' },
      { section: '摘要', key: 'summaryMode', label: '摘要模式', kind: 'select', options: [['curator', 'curator（证据检查点）'], ['augment', 'augment（基础摘要 + 证据）'], ['basic', 'basic（内置摘要）']] },
      { section: '摘要', key: 'summaryLanguage', label: '摘要语言', kind: 'select', options: [['auto', '自动'], ['zh', '中文'], ['en', 'English']] },
      { section: '摘要', key: 'evidenceMaxTokens', label: '证据预算（tokens）', kind: 'number' },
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
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      input: {
        width: 160, boxSizing: 'border-box', padding: '4px 8px', fontSize: 13,
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-base)', borderRadius: 'var(--dsw-radius-sm)',
      },
      note: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      error: { fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' },
    }

    function NumberField({ value, disabled, step, onCommit }) {
      const [text, setText] = React.useState(String(value ?? ''))
      React.useEffect(() => { setText(String(value ?? '')) }, [value])
      return h('input', {
        type: 'number',
        step: step ?? 1,
        value: text,
        disabled,
        style: styles.input,
        onChange: (event) => setText(event.target.value),
        onBlur: () => {
          const number = Number(text)
          if (Number.isFinite(number) && number !== value) onCommit(number)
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

    function SettingsPage(props) {
      const form = props.configForm
      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

      if (props.view === 'summary') return '触发阈值、保留量、清理、摘要与焦点卡的实时设置。'

      if (snapshot.status === 'loading') return h('p', { style: styles.note }, '正在读取设置…')
      if (snapshot.status === 'unavailable' || snapshot.value === undefined) {
        return h('p', { style: styles.error }, '该设置页暂时不可用：Host 没有暴露 curator-settings 的设置表单。')
      }

      const value = snapshot.value
      const disabled = snapshot.writable === false
      const write = (field, next) => { form.set(field, next).catch(() => {}) }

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
        current.rows.push(h('div', { key: field.key, style: styles.row },
          h('div', { style: styles.text },
            h('span', { style: styles.label }, field.label),
            field.hint === undefined ? null : h('span', { style: styles.hint }, field.hint)),
          control))
      }

      return h('div', { style: styles.wrap },
        h('p', { style: styles.note }, '修改即时生效；整理模式会继承这些值，整理模式（测试）保持 65k 基准。'),
        sections.map((section) => h('section', { key: section.title, style: styles.section },
          h('h3', { style: styles.heading }, section.title),
          section.rows)))
    }

    /** Pick the settings namespace the Host actually exposes for this row. */
    function resolveNamespace(ctx) {
      try {
        const store = ctx.configForms.describe()
        const snapshot = typeof store?.getSnapshot === 'function' ? store.getSnapshot() : store
        const namespaces = snapshot?.view?.namespaces ?? snapshot?.namespaces ?? []
        const exact = namespaces.find((entry) => entry?.ns === NAMESPACE)
        if (exact !== undefined) return exact.ns
        const partial = namespaces.find((entry) => typeof entry?.ns === 'string' && entry.ns.includes(NAMESPACE))
        if (partial !== undefined) return partial.ns
      } catch {
        // Fall through to the conventional id.
      }
      return NAMESPACE
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const namespace = resolveNamespace(ctx)
        const form = ctx.configForms.get(namespace)
        ctx.effect(() => () => { void form.dispose?.() }, 'context-curator: settings form')
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          inject: () => ({ configForm: form }),
        }, SettingsPage))
      },
    }
  },
})
