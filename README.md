# pi-prompt-suggester

独立的本地 Pi Package，根据当前会话与精简项目背景生成下一条可接受、可编辑的输入建议（不自动发送）。插件源码、版本和测试独立于 Reader；Pi 和 Reader 通过普通 Package 加载同一个扩展。

## 安装与版本

共享源码位于 `~/Sync/pi-state/agent/packages/pi-prompt-suggester/`，各设备通过 `~/.pi/agent/packages/pi-prompt-suggester` 注册和加载。源码只保存一份；更新后按 `pi-sync-maintenance` 的本地 Package 流程快照并核验三机同步。已运行的会话使用启动时的扩展实例，重载需要单独授权。

本包由 zhtordinary 独立维护，按 MIT 许可证保留原作者署名。`package.json` 的版本、包内 `CHANGELOG.md` 和本包的独立快照是版本真源；Pi 提供的运行时依赖声明为 peer dependencies，源码目录不保存 `node_modules`。

## 使用与上下文策略

会话启动或切换树节点时恢复已保存的建议和用量。有交互界面的会话在真实回合结束后生成新建议；项目意图重建由显式命令或交互会话回合后的过期检查触发。无界面会话不自动发起建议请求，启动恢复不发起辅助模型请求。

### 上下文分层与诊断

- **三层上下文（`compact` 模式）**：优先提供当前回合（最新用户输入、最新 AI 可见回复、中英文未决问题与工具信号），其次提供最近 3 轮完整可见对话及更早的 `EarlierUserPrompts` 锚点，最后附带低权重精简项目背景，并默认省略仓库审计型 `openQuestions`。
- **精确动态 `keyFiles`**：从现有项目 Seed 中按当前/近期触及文件、目录与显式路径/技术标识匹配最多 3 个相关文件，避免通用文件名误注入背景。
- **空建议诊断与快速继续**：区分 7 类空建议原因（`explicit_no_suggestion`、`provider_incompatible`、`request_error`、`aborted`、`thinking_only_truncated`、`thinking_only_stopped`、`empty_content`）并记录脱敏响应诊断；报错或中止后的快捷 `"continue"` 不受历史重复拒绝抑制。
- **Transcript steering 边界**：按配置只发送最新的消息窗口和字符预算，超长消息会截断，图片会替换为占位文本；system prompt 单独保留，不把完整会话或图片数据直接交给辅助模型。

### 命令与显示模式

- 主回合完成后，Suggester 继续后台生成；宿主状态栏持续显示“正在生成”，直到建议完成、明确无建议、失败或取消，普通 UI 刷新不会清除该状态。
- `/suggester status` 查看状态、配置、显示模式以及最近一次上下文摘要概览。
- `/suggester context` 只读查看当前运行会话内存保存的最近一次 Suggester 三层上下文摘要、命中 `keyFiles` 与响应诊断（不发起新一轮模型请求）。
- `/suggester reseed` 手动更新项目索引。
- `/suggester seed-trace [limit]` 查看最近一次 Seeder 持久日志轨迹。
- `/suggesterSettings` 打开交互设置面板；也支持 `/suggester model|thinking|instruction|variant|ab|config`。Reader 的「插件模型」可设置用户级的 Suggester 与 Seeder 共用默认模型、推理强度和 0–5 次额外模型请求重试；项目覆盖及单独配置仍优先。
- Reader 的 `ghost` 模式通过可选的 `ctx.ui.setEditorSuggestion(text | undefined)` 显示输入建议，按 `Tab` 或右箭头接受；不支持该接口的宿主不会因其缺失而失败。
- 终端 Pi 继续使用 Ghost Editor；`widget` 模式可用 `F2` 接受。

### 数据存储与用量计价

- 每次 Suggester 和 Seeder 模型调用按会话记录原始 token、模型、时间和稳定事件 ID。会话运行期间请求发生异常或被停止时，不能证明是否已发送的调用记录为 `unknown`，迟到的有效用量仍以同一事件 ID 结算；会话关闭（`session_shutdown`）时先排空已在途的状态写入和账本记录，将在途请求记为 `unknown`（`reason: "shutdown"`）后再释放会话租约，关闭后到达的迟到状态、覆盖记录与模型响应一律丢弃，不会重新创建已删除的会话目录。
- Reader 使用统一价格表计价、去重并计入 Session info 总费用；缺失用量或价格及无法还原的历史累计用量会明确标为未计价或部分计价。终端 Widget 继续显示插件自身的用量汇总。
- 配置、项目索引、日志和交互状态继续保存在 Pi agent data 目录下的 `prompt-suggester/`，不随包版本迁移（配置保持 `schemaVersion: 8` 兼容）；逐次费用事件保存在同一 agent data 目录的 `session-extension-usage/`，不包含提示词、模型输出或插件估算金额；Pi 会话条目将事件放在 `data.event` 中，旧版宿主不会将其误判为原生用量。扫描会排除 `.env`、credentials、secret、token、私钥和证书类文件。
- **会话生命周期与存储上限**：
  - 持久化会话活动期间持有 `session-lifecycle-locks/<sha256(sessionId)>.sqlite` 共享租约，与遵守协议的 Reader 和 TokenMonitor 协同，并在全部写入排空后释放；该协议锁不宣称能在 OS 层阻止同 UID 旧版进程或已打开文件描述符。
  - 会话归档、恢复与可恢复删除不搬运按 `sessionId` 独立存储的状态与逐次账本目录，恢复后自动沿用；彻底删除仅清理明确证明归属目标 `sessionId` 的状态和账本。
  - 空会话或未发生建议与用量的只读加载不会在 `prompt-suggester/projects/<project>/sessions/` 下创建空目录；单个会话的 `interaction/` 快照上限保留 16 个文件（优先保留当前叶节点、`__root__` 与分支末端，清理旧线性快照），持久化 `steeringHistory` 提示词片段（`actualUserPrompt` ≤ 500 字符、`suggestedPrompt` ≤ 1000 字符），事件日志 `events.ndjson` 默认保留最近 300 条且常规 `info` 日志不记录明文建议正文，避免目录随轮次无界膨胀。
  - 会话切换、树节点跳转或关闭时立即向后台 Seeder 传递 `AbortSignal` 终止模型调用和 `rg`/遍历子进程，并在状态落盘前校验 `generationId`，防止迟到异步建议串写新状态。

## 验证

在外部隔离目录中提供已声明的 Pi peer dependencies 和 `jiti` 后运行 `tsc --noEmit` 与 `npm test`。测试不调用付费模型；运行中的扩展实例、各设备同步状态和浏览器端到端行为需要分别验证。
