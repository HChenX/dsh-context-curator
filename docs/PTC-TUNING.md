# PTC 模式专项调优

本文描述 `@local/dsh-context-curator` 在 **PTC（Programmatic Tool Calling，`run_code`）** 模式下的功能、逻辑与参数取舍。插件仍然以 PTC 为第一目标，不把标准模式的直连工具假设带进 PTC。

## 1. PTC 的执行模型

PTC 只向模型暴露一个工具：

```text
run_code
```

模型在程序内调用 `tools.read(...)`、`tools.grep(...)`、`tools.glob(...)`、`tools.pwsh(...)` 等 SDK binding。关键事实：

- 中间 binding 结果 **execution-local**，不会重新进入模型上下文；
- 只有外层 `run_code` 的结果进入会话 surface；
- 每个内部调用会留下 log-only 的 `tool/ptc-dispatch-start` / `tool/ptc-dispatch` 事件；
- `tool/ptc-dispatch` 带 `name`、`arguments`、`isError`、`content`，但不属于可重放的 tool/result 对；
- 因此 PTC 的上下文压力远小于“直接读 75 个文件”的直觉：读文件本身几乎不占上下文。

这带来三个直接结论：

1. **不要试图清理内部 read 结果**：它们不在上下文里，清理没有收益。
2. **focus/evidence 必须读 dispatch 日志**：否则看不到 todo、文件、错误。
3. **clearing 的对象只能是外层 `run_code`**：只清可安全重复的只读程序结果。

## 2. 功能适配

### 2.1 Focus card

PTC 下 focus card 从 `tool/ptc-dispatch-start` 读取：

- 最新 `todo_write` 的 `todos`；
- `read` / `edit` / `write` 的 `file_path`，去重后最多 6 个；
- 最近 3 个 PTC 子调用，用于 resume card；
- `tool/ptc-dispatch` 的 `isError`，在 resume 动作后标记 `(error)`；
- `tool/call` 的直连逻辑仍然保留，作为非 PTC 回退；
- PTC 下 `run_code` 包装调用本身不会挤掉真正的子调用信息。

PTC 扫描窗口默认 **1200 个事件**（标准模式仍是 600），由 `focus.ptcWindowEvents` 控制。

### 2.2 Summary / checkpoint evidence

`CuratorEngine.compactRegion` 记录本次 checkpoint 的 `{ start, end }`，`summarize` 只在该区间扫描 PTC dispatch：

- 文件：`read/edit/write` 路径、操作次数、最后一次操作；
- 命令：`bash/pwsh` 的 `command`；
- 错误：失败子调用的截断文本；
- 全部受 `summary.evidenceMaxTokens` 约束；
- 与原有 `buildEvidence` 合并，优先级仍是：
  `USER DIRECTIVES → ERRORS → COMMANDS → FILES`；
- 不把 `run_code` 代码全文或完整 dispatch content 塞进 summary。

这样 checkpoint 不会只看到 `run_code` 的几行摘要，而能保留内部探查的真实路径和错误。

### 2.3 Clearing：只清“重复的只读 PTC 程序”

PTC 的内部 read 不在上下文，所以标准 `staleRead` / `duplicateCalls` 无法生效。PTC 专用规则：

只对 **外层 `run_code` 结果** 生成 tombstone，且必须同时满足：

1. 该程序至少有一个内部子调用；
2. 所有子调用都已 settle；
3. 所有子调用成功；
4. 所有子调用名都属于 `read` / `grep` / `glob`；
5. 程序 `code` 与另一个**成功**的 `run_code` 完全相同；
6. 当前结果不是最新一次；
7. 不在当前回合；
8. 结果长度达到 `minResultChars`。

清的是旧结果，保留最新结果。典型场景：

```ts
const a = await tools.read({ file_path: "packages/.../adapter-001.js" })
const b = await tools.read({ file_path: "packages/.../adapter-002.js" })
```

同一段探索程序重复执行时，旧 `run_code` 结果会被替换为：

```text
[context-curator] earlier read-only PTC program (seq N) repeated at seq M;
latest run_code result retained.
```

**绝不清理**：

- 含 `pwsh`、`bash`、`write`、`edit`、`subagent`、`web` 等任一非只读子调用；
- 子调用失败、含图片、未 settle；
- 无子调用的纯计算程序；
- 当前回合；
- 唯一的 `run_code` 结果；
- 不同代码的程序。

PTC 清理有独立的节省门槛 `clear.ptcMinClearTokens`（默认 2000），因为 `run_code` 结果通常只有几 KB，不能沿用标准模式的 40k 门槛。两个门槛是**独立**的：标准清理达到 `minClearTokens` 不会授权 PTC 清理，PTC 清理达到 `ptcMinClearTokens` 也不会授权标准清理。没有 `turn` 元数据的结果在回合开放时不会被清理。

### 2.4 Compaction / pressure

PTC 下 token meter 仍然只测量模型真正看到的 surface；内部 dispatch 不计入压力。因此：

- 不要因为“读了很多文件”而调低压缩阈值；
- 压力来自 `run_code` 结果、助手代码、用户消息和工具摘要；
- `retainToolResults` 保留最近 N 个外层结果，PTC 下通常保持 3；
- `clear.enabled` 默认仍为 false：每次清理都会让前缀缓存失效一次；
- 设置页只提交显式用户覆盖；未修改的字段继续使用 preset 值，schema 默认值只用于表单显示。

## 3. 参数

### 3.1 新增参数

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `clear.ptcDuplicatePrograms` | `true` | 允许清重复只读 `run_code`（仍受 `clear.enabled` 总开关） |
| `clear.ptcMinClearTokens` | `2000` | PTC 清理独立节省门槛 |
| `summary.includePtcEvidence` | `true` | checkpoint 证据包含 dispatch 事实 |
| `focus.includePtcDispatch` | `true` | focus card 使用 PTC 子调用 |
| `focus.ptcWindowEvents` | `1200` | PTC focus 扫描窗口 |

### 3.2 推荐预算

#### 1M 上下文窗口

| 参数 | 建议 |
| --- | --- |
| `thresholdRatio` | `0.42` |
| `thresholdTokens` | `400000` |
| `targetTokens` | `120000` |
| `retainTokens` | `24000` |
| `retainToolResults` | `3` |
| `headroomTokens` | `32768` |
| `minShadowTokens` | `40000` |
| `maxTokens` | `16384` |
| `maxRounds` | `3` |
| `clear.enabled` | `false`（按需开启） |
| `clear.ptcMinClearTokens` | `2000` |
| `summary.evidenceMaxTokens` | `1500` |
| `focus.maxChars` | `1600` |

#### 2M 上下文窗口

| 参数 | 建议 |
| --- | --- |
| `thresholdRatio` | `0.35–0.42` |
| `thresholdTokens` | `700000–840000` |
| `targetTokens` | `180000–240000` |
| `retainTokens` | `32000–48000` |
| `minShadowTokens` | `60000–80000` |
| `summary.evidenceMaxTokens` | `2000` |
| `focus.maxChars` | `1800` |

原则：

- 触发阈值不要超过窗口的 60%；
- `targetTokens` 约为 `thresholdTokens` 的 25%–30%；
- `retainTokens` 必须低于 `targetTokens`；
- PTC 的 `run_code` 结果通常较小，不要为了“读文件多”而频繁 checkpoint；
- 只有重复探索明显、`run_code` 结果开始堆积时才开 clearing。

### 3.3 建议 preset

保持现有两个 PTC presets：

- `整理模式 / Curator`：生产，400k 绝对阈值，`clear.enabled=false`。
- `整理模式（测试） / Curator (bench)`：65k，强制压缩，便于测试。

PTC 专属参数通过默认值生效；用户只在设置页按需开启：

```text
启用工具结果清理 = 开
清理重复的只读 PTC 程序结果 = 开
PTC 清理门槛 = 2000
证据包含 PTC dispatch 事实 = 开
焦点卡使用 PTC dispatch 事实 = 开
```

## 4. 代码落点

| 文件 | 职责 |
| --- | --- |
| `ptc.js` | dispatch 聚合、只读判定、PTC evidence/facts |
| `focus.js` | PTC todo/file/resume/error |
| `engine.js` | checkpoint range、PTC evidence 注入 |
| `summarize.js` | evidence 合并与预算 |
| `clear-apply.js` | PTC run_code 快照、独立双阈值、原子替换 |
| `plan-clear.js` | `duplicate-ptc-program` 规则 |
| `config.js` / `settings.js` / `client.js` | 参数、显式用户覆盖与设置页 |
| `test/ptc*.test.js` | 事件形状与行为回归 |

## 5. 验证

```bash
cd dsh-context-curator
npm test
npm run check:preset
npm run verify:pack
npm run verify:install
```

仓库内的 `test/integration-ptc-clearing.test.js` 已覆盖真实 `Session` 的 PTC
duplicate clearing 和压力路径；PTC evidence 的 span 由 `test/engine.test.js`
覆盖。真实 GUI/PTC 会话仍需在发布前人工验收一次，步骤见下。

### 5.1 Live 验收

PTC clearing 的收益通常较小（`run_code` 结果会被 pruner 截断，且中间 read 不进入上下文），所以**测试时要用低预算**，不要用生产 400k：

1. 用 `Curator` 或 `Curator (bench)` 开新会话；
2. 测试用设置：`thresholdTokens=10000`、`targetTokens=5000`、
   `retainTokens=2000`、`clearAtTokens=6000`、`clear.ptcMinClearTokens=100`，
   开启 `clear.enabled` 与 `clear.ptcDuplicatePrograms`；
3. 同一段只读 `run_code` 对同一批文件执行 **6–8 次**（必须产生多个外层
   `run_code` 结果）；
4. 压力检查后，检查 `compaction/prune > 0`，并确认最新结果保留；
5. focus card 应显示 PTC dispatch 产生的 Open todos / Files / Resume；
6. checkpoint 证据应包含 `PTC FILES TOUCHED` / `PTC ERRORS` 段（如果有）。

可直接使用的 PTC 专项提示词：

```text
这是一个 PTC 清理与焦点卡专项测试，不要修改仓库。

1. 建立 6 项 todo，其中至少 3 项保持未完成。
2. 用一段只读 run_code 程序读取以下 12 个文件，并把每个文件的内容打印出来：
   packages/atlas-catalog/src/adapter-001.js
   ...（连续列出 12 个 adapter 文件）
3. 再把完全相同的 run_code 程序原样执行 5 次（总共 6 次）。
4. 报告 focus card 的 Open todos / Files / Next step，
   以及你看到的旧 run_code 摘要是否被清理。
5. 不要调用 pwsh 或任何写操作；不要修改文件。
```

被清的是旧的外层 `run_code` 结果，最新一次保留。若没有 prune，检查
`clearEnabled`、`ptcDuplicatePrograms`、代码是否完全一致、旧结果是否在当前回合，
以及测试用阈值是否足够低。生产默认预算下两个小结果不会触发 prune，这是预期行为。

```powershell
npm run inspect:session -- --latest --workspace <workspace> --preset curator
```

期望：

- `compaction/prune` 大于 0；
- 被清的是**旧的 `run_code` 结果**，最新结果保留；
- 含 `pwsh` 或写操作的 `run_code` 不产生 prune；
- 标准模式行为不回归。

## 6. 限制

- 不清理内部 dispatch 结果：它们不在模型上下文，清理没有收益。
- 不为了 clearing 暴露直连工具：这会改变 PTC 的执行模型。
- 不静态执行任意 JS 判定副作用；只根据 PTC dispatch 的实际子调用判定。
- `run_code` 结果通常较小，PTC clearing 的 token 收益低于标准模式；它是“重复探索”的清理，不是大文件读取的救命稻草。
- 手动 `/compact` 走 shipped transaction，不包含 PTC dispatch evidence；自动压力 checkpoint 才包含。
- evidence 可能包含命令、路径、错误文本和用户指令；默认走当前请求路由，若显式配置了其他 `summarizationProvider`/`summarizationModel`，这些内容会发送到该 provider。
- 依赖 DSH `0.2.2-rc.5` 的 `tool/ptc-dispatch(-start)` 事件；升级 DSH 后必须重跑 PTC 合同测试。

## 7. 与标准模式的差异

| 维度 | 标准模式 | PTC |
| --- | --- | --- |
| 工具可见性 | 直接 `read/grep/pwsh` | 只有 `run_code` |
| 中间结果 | 进入上下文 | execution-local，不进入 |
| stale read 清理 | 有效 | 无对象可清 |
| 清理对象 | 直连工具结果 | 重复只读 `run_code` 外层结果 |
| focus 来源 | `tool/call` | `tool/ptc-dispatch-start` |
| evidence 来源 | 消息内 tool 对 | 消息 + dispatch 日志 |
| 清理门槛 | `minClearTokens`（默认 40k） | `ptcMinClearTokens`（默认 2k） |

## 8. 故障排查

| 现象 | 检查 |
| --- | --- |
| `prune=0` | 是否 `clear.enabled`；是否两个**相同代码**的只读 run_code；是否旧结果在当前回合；`ptcMinClearTokens` 是否过高 |
| `run_code` 未被清 | 是否含 `pwsh`/写操作/失败/图片；是否只有一个结果；是否最新 |
| focus 没有 todos | 是否 `focus.includePtcDispatch`；是否最新 `todo_write` 在窗口内；`ptcWindowEvents` 是否太小 |
| 证据缺文件 | 是否 `summary.includePtcEvidence`；dispatch 是否在 checkpoint 的 `{start,end}` 内；预算是否足够 |
| PTC 下没有压缩 | PTC 中间 read 不计压力；看 `run_code` 结果大小和 `thresholdTokens`，不要按文件数判断 |
| 清理后仍无收益 | `run_code` 结果本身很小；PTC clearing 只对重复探索有有限收益 |