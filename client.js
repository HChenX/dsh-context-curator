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
      field('section.compaction', 'maxRounds', 'number', {
        min: 1, max: 10, hintKey: 'field.maxRounds.hint',
      }),
      field('section.compaction', 'auto', 'boolean', { hintKey: 'field.auto.hint' }),
      field('section.runtime', 'autoAttach', 'boolean', { hintKey: 'field.autoAttach.hint' }),
      field('section.runtime', 'testMode', 'boolean', { hintKey: 'field.testMode.hint' }),
      field('section.clear', 'clearEnabled', 'boolean', { hintKey: 'field.clearEnabled.hint' }),
      field('section.clear', 'clearAtTokens', 'number', { min: 0, max: 10_000_000 }),
      field('section.clear', 'minClearTokens', 'number', { min: 0, max: 10_000_000 }),
      field('section.clear', 'maxReplacementsPerPass', 'number', { min: 0, max: 200 }),
      field('section.clear', 'clearStaleRead', 'boolean'),
      field('section.clear', 'clearDuplicateCalls', 'boolean'),
      field('section.clear', 'clearStalePolls', 'boolean'),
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
      field('section.summary', 'summarizationProvider', 'text', {
        maxLength: 120, hintKey: 'field.summarizationProvider.hint',
      }),
      field('section.summary', 'summarizationModel', 'text', {
        maxLength: 120, hintKey: 'field.summarizationModel.hint',
      }),
      field('section.summary', 'evidenceMaxTokens', 'number', { min: 0, max: 100_000 }),
      field('section.summary', 'includeFileLedger', 'boolean'),
      field('section.summary', 'includePtcEvidence', 'boolean'),
      field('section.memory', 'memoryEnabled', 'boolean'),
      field('section.memory', 'memoryMaxTokens', 'number', { min: 1000, max: 100_000 }),
      field('section.memory', 'memoryRequireCoverage', 'boolean'),
      field('section.focus', 'focusEnabled', 'boolean'),
      field('section.focus', 'focusMaxChars', 'number', { min: 200, max: 20_000 }),
      field('section.focus', 'includeGoal', 'boolean'),
      field('section.focus', 'includeTodos', 'boolean'),
      field('section.focus', 'includeRecentFiles', 'boolean'),
      field('section.focus', 'includeLastInstruction', 'boolean'),
      field('section.focus', 'includeResume', 'boolean'),
      field('section.focus', 'includePtcDispatch', 'boolean'),
      field('section.protection', 'protectLastUserMessage', 'boolean'),
      field('section.protection', 'keepCurrentTurn', 'boolean'),
    ]

    const EN = {
      'summary': 'Live trigger, retention, clearing, summary, and focus-card settings.',
      'loading': 'Reading settings…',
      'unavailable': 'This settings page is unavailable: the Host did not serve the curator-runtime namespace, or the stored values do not match the current schema. Edit the profile cordis.patch.yml directly to recover.',
      'note': 'Changes apply immediately. All pressure summary modes use these effective values; model-switch and overflow recovery keep the preset baseline, and the benchmark preset keeps its 65k baseline.',
      'reset': 'Reset',
      'resetField': 'Clear the {field} override',
      'resetAll': 'Reset all',
      'resetAllDone': 'All overrides cleared; fields return to schema defaults.',
      'exportJson': 'Export JSON',
      'exportDone': 'Settings exported as JSON.',
      'exportFallback': 'JSON is in the import box; copy it from there.',
      'importJson': 'Import JSON',
      'importHint': 'Paste exported JSON or choose a .json file. Recognized fields apply immediately; unknown fields are ignored.',
      'importPlaceholder': '{ "values": { "thresholdTokens": 300000 } }',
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
      'importFileError': 'Could not read the selected file.',
      'writeFailed': 'Could not save “{field}”: {reason}',
      'rejected': 'the Host rejected this value; check the allowed range',
      'outOfRange': 'Enter a whole number between {min} and {max}',
      'section.trigger': 'Trigger',
      'section.compaction': 'Compaction',
      'section.runtime': 'All-mode runtime',
      'section.clear': 'Clearing',
      'section.summary': 'Summary',
      'section.memory': 'Memory',
      'section.focus': 'Focus card',
      'section.protection': 'Protection',
      'field.thresholdTokens.label': 'Trigger (tokens)',
      'field.thresholdTokens.hint': '0 compacts only at the window budget (window minus output reserve and headroom)',
      'field.targetTokens.label': 'Post-checkpoint target (tokens)',
      'field.retainTokens.label': 'Verbatim tail (tokens)',
      'field.retainToolResults.label': 'Tool results kept whole',
      'field.headroomTokens.label': 'Completion reserve (tokens)',
      'field.maxTokens.label': 'Summary output cap (tokens)',
      'field.maxTokens.hint': 'Output cap for the effective summary request',
      'field.minShadowTokens.label': 'Smallest span to compact (tokens)',
      'field.minShadowTokens.hint': 'Scaled down automatically on small windows',
      'field.maxRounds.label': 'Checkpoints per pressure check',
      'field.maxRounds.hint': 'Default 1; values above 1 allow extra checkpoint writes in one step',
      'field.auto.label': 'Automatic compaction',
      'field.auto.hint': 'Off leaves only the manual /compact command',
      'field.autoAttach.label': 'Automatically curate every compatible mode',
      'field.autoAttach.hint': 'Applies without selecting the Curator preset; off restores each mode\'s original compaction backend',
      'field.testMode.label': 'Test mode (one-click 65k trigger)',
      'field.testMode.hint': 'Temporarily uses a 65k trigger, 30k target, 24k tail and 20k minimum shadow for short verification sessions',
      'field.clearEnabled.label': 'Clear stale tool results',
      'field.clearEnabled.hint': 'Each clearing pass invalidates the prefix cache once',
      'field.clearAtTokens.label': 'Clearing start pressure (tokens)',
      'field.minClearTokens.label': 'Minimum clearing saving (tokens)',
      'field.maxReplacementsPerPass.label': 'Most replacements per pass',
      'field.maxReplacementsPerPass.hint': '0 disables clearing',
      'field.clearStaleRead.label': 'Clear superseded reads',
      'field.clearDuplicateCalls.label': 'Clear duplicate read-only calls',
      'field.clearStalePolls.label': 'Clear outdated polls',
      'field.ptcDuplicatePrograms.label': 'Clear duplicate read-only PTC programs',
      'field.ptcDuplicatePrograms.hint': 'Only older results of identical successful read-only run_code programs',
      'field.ptcMinClearTokens.label': 'PTC clearing saving floor (tokens)',
      'field.minResultChars.label': 'Shortest result to clear (characters)',
      'field.summaryMode.label': 'Summary mode',
      'field.summaryLanguage.label': 'Summary language',
      'field.summarizationProvider.label': 'Summary provider',
      'field.summarizationProvider.hint': 'Empty uses the routed provider; a different one receives the evidence sheet',
      'field.summarizationModel.label': 'Summary model',
      'field.summarizationModel.hint': 'Empty uses the routed model',
      'field.evidenceMaxTokens.label': 'Evidence budget (tokens)',
      'field.includeFileLedger.label': 'Include the file ledger in evidence',
      'field.includePtcEvidence.label': 'Include PTC dispatch facts in evidence',
      'field.memoryEnabled.label': 'Carry a deterministic memory ledger',
      'field.memoryEnabled.hint': 'Appends exact protected facts after the generated checkpoint; no silent truncation',
      'field.memoryMaxTokens.label': 'Memory ledger budget (tokens)',
      'field.memoryMaxTokens.hint': 'Overflow stops the checkpoint instead of dropping protected facts',
      'field.memoryRequireCoverage.label': 'Require the summary to cite protected facts',
      'field.memoryRequireCoverage.hint': 'One corrective retry, then fail closed when an item ID is missing',
      'field.focusEnabled.label': 'Show the focus card',
      'field.focusMaxChars.label': 'Focus card character budget',
      'field.includeGoal.label': 'Include the current goal',
      'field.includeTodos.label': 'Include open todos',
      'field.includeRecentFiles.label': 'Include recently touched files',
      'field.includeLastInstruction.label': 'Include the last user instruction',
      'field.includeResume.label': 'Insert the resume card after a checkpoint',
      'field.includePtcDispatch.label': 'Use PTC dispatch facts in the focus card',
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
      'warning.clearAt': 'Clearing starts at {clearAt}, at or below target {target}. Raise it above the target.',
      'warning.minClearZero': 'A zero clearing floor allows a cache-invalidating pass for any saving.',
      'warning.summaryPair': 'Summary provider and model must be empty together or set together; the previous route stays effective.',
    }

    const ZH = {
      'summary': '触发阈值、保留量、清理、摘要与焦点卡的实时设置。',
      'loading': '正在读取设置…',
      'unavailable': '该设置页暂时不可用：Host 没有提供 curator-runtime 命名空间，或已存的值不符合当前 schema；可直接编辑 profile 的 cordis.patch.yml 修正。',
      'note': '修改即时生效。压力摘要的三种模式都使用这些有效值；模型切换与溢出恢复沿用预设基线，测试模式保持 65k 基准。',
      'reset': '重置',
      'resetField': '清除「{field}」的覆盖值',
      'resetAll': '重置全部',
      'resetAllDone': '已清除全部覆盖值，字段恢复为默认设置。',
      'exportJson': '导出 JSON',
      'exportDone': '设置已导出为 JSON。',
      'exportFallback': 'JSON 已放入导入框，可从那里复制保存。',
      'importJson': '导入 JSON',
      'importHint': '粘贴导出的 JSON，或选择 .json 文件。识别到的字段立即生效；未知字段会被忽略。',
      'importPlaceholder': '{ "values": { "thresholdTokens": 300000 } }',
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
      'writeFailed': '「{field}」没有保存：{reason}',
      'rejected': 'Host 拒绝了这次修改；请检查允许范围',
      'outOfRange': '请输入 {min} 到 {max} 之间的整数',
      'section.trigger': '触发',
      'section.compaction': '压缩',
      'section.runtime': '全模式运行时',
      'section.clear': '清理',
      'section.summary': '摘要',
      'section.memory': '记忆',
      'section.focus': '焦点卡',
      'section.protection': '保护',
      'field.thresholdTokens.label': '触发阈值（tokens）',
      'field.thresholdTokens.hint': '0 表示只在窗口可用预算处压缩（窗口减去输出预留与完成预留）',
      'field.targetTokens.label': '压缩后目标（tokens）',
      'field.retainTokens.label': '保留尾部（tokens）',
      'field.retainToolResults.label': '保留最近工具结果（个）',
      'field.headroomTokens.label': '完成预留（tokens）',
      'field.maxTokens.label': '摘要输出上限（tokens）',
      'field.maxTokens.hint': '当前摘要请求的有效输出上限',
      'field.minShadowTokens.label': '最小可压缩区间（tokens）',
      'field.minShadowTokens.hint': '窗口较小时会自动下调',
      'field.maxRounds.label': '单次压力检查的检查点上限',
      'field.maxRounds.hint': '默认 1；大于 1 允许在同一步内追加检查点写入',
      'field.auto.label': '自动压缩',
      'field.auto.hint': '关闭后只保留手动 /compact',
      'field.autoAttach.label': '自动在所有兼容模式中启用',
      'field.autoAttach.hint': '无需选择 Curator 预设；关闭后各模式回落到原压缩实现',
      'field.testMode.label': '测试模式（一键切换 65k 触发）',
      'field.testMode.hint': '临时使用 65k 触发、30k 目标、24k 保留和 20k 最小压缩区间，便于短会话验证',
      'field.clearEnabled.label': '启用工具结果清理',
      'field.clearEnabled.hint': '每次清理都会让前缀缓存失效一次',
      'field.clearAtTokens.label': '清理起始压力（tokens）',
      'field.minClearTokens.label': '最小清理量（tokens）',
      'field.maxReplacementsPerPass.label': '单次最多替换（个）',
      'field.maxReplacementsPerPass.hint': '0 表示禁用清理',
      'field.clearStaleRead.label': '清理被后续操作取代的读取',
      'field.clearDuplicateCalls.label': '清理重复的只读调用',
      'field.clearStalePolls.label': '清理过期的轮询结果',
      'field.ptcDuplicatePrograms.label': '清理重复的只读 PTC 程序结果',
      'field.ptcDuplicatePrograms.hint': '仅清理成功、只读、代码相同的旧 run_code 结果',
      'field.ptcMinClearTokens.label': 'PTC 清理门槛（tokens）',
      'field.minResultChars.label': '最小结果长度（字符）',
      'field.summaryMode.label': '摘要模式',
      'field.summaryLanguage.label': '摘要语言',
      'field.summarizationProvider.label': '摘要 provider',
      'field.summarizationProvider.hint': '留空表示沿用当前路由；换成别的 provider 会把证据表发过去',
      'field.summarizationModel.label': '摘要模型',
      'field.summarizationModel.hint': '留空表示沿用当前路由的模型',
      'field.evidenceMaxTokens.label': '证据预算（tokens）',
      'field.includeFileLedger.label': '证据包含文件清单',
      'field.includePtcEvidence.label': '证据包含 PTC dispatch 事实',
      'field.memoryEnabled.label': '携带确定性记忆账本',
      'field.memoryEnabled.hint': '在生成摘要后追加精确保留的受保护事实，不做静默截断',
      'field.memoryMaxTokens.label': '记忆账本预算（tokens）',
      'field.memoryMaxTokens.hint': '超出预算时停止本次检查点，不丢弃受保护事实',
      'field.memoryRequireCoverage.label': '要求摘要引用受保护事实',
      'field.memoryRequireCoverage.hint': '缺失条目 ID 时纠正重试一次，仍缺失则失败关闭',
      'field.focusEnabled.label': '显示焦点卡',
      'field.focusMaxChars.label': '焦点卡字符上限',
      'field.includeGoal.label': '包含当前目标',
      'field.includeTodos.label': '包含未完成待办',
      'field.includeRecentFiles.label': '包含最近文件',
      'field.includeLastInstruction.label': '包含最后指令',
      'field.includeResume.label': '压缩后插入 resume 卡',
      'field.includePtcDispatch.label': '焦点卡使用 PTC dispatch 事实',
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
      'warning.clearAt': '清理起始压力 {clearAt} 不高于目标 {target}，请把它调到目标之上。',
      'warning.minClearZero': '最小清理量为 0 时，任何微小节省都会触发一次缓存失效。',
      'warning.summaryPair': '摘要 provider 与 model 必须同时为空或同时填写；当前继续使用原路由。',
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
      const provider = typeof value.summarizationProvider === 'string' ? value.summarizationProvider.trim() : ''
      const model = typeof value.summarizationModel === 'string' ? value.summarizationModel.trim() : ''
      if ((provider.length === 0) !== (model.length === 0)) warnings.push(t('warning.summaryPair'))
      return warnings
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
        return t('importShapeError')
      }

      const applyBatch = async (actions, successText) => {
        setBusy('write')
        setWriteError(undefined)
        setImportMessage(undefined)
        let currentAction
        try {
          for (const action of actions) {
            currentAction = action
            const accepted = action.op === 'unset'
              ? await form.unset(action.field)
              : await form.set(action.field, action.value)
            if (!accepted) {
              setImportMessage({ kind: 'error', text: t('writeFailed', { field: labelFor(action.field), reason: t('rejected') }) })
              return false
            }
          }
          setImportMessage({ kind: 'success', text: successText })
          return true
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
        FIELDS.map(item => ({ op: 'unset', field: item.key })),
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
