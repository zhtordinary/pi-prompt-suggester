# Changelog

## 0.3.16 - 2026-12-18

- 限制 transcript-steering 只发送最新的配置消息窗口，并按字符预算截断；图片内容改为小型占位文本，避免完整会话和图片数据进入辅助模型请求。
- 增加 Provider-facing payload 回归断言，验证实际模型调用收到的已裁剪 transcript，而不只验证中间 PromptContext。

## 0.3.15 - 2026-12-12

- 将 Suggester 的生成状态保存为运行时会话状态；主回合完成后持续显示 `generating`，普通 UI 刷新不会清除状态，建议生成完成、失败或取消后再切换到对应终态。
- 增加延迟模型请求与状态持久渲染回归测试，保持后台建议不阻塞主回合并防止过期 generation 覆盖新状态。

## 0.3.14 - 2026-12-11

- 为辅助建议生成增加可见状态：生成中、失败和取消都会在宿主状态栏显示，不再让后台请求看起来像静默失败。
- 增加生成状态与过期 generation 的回归测试。

## 0.3.13 - 2026-12-11

- 将 Suggester 的辅助模型请求移出 `agent_end` 到 `agent_settled` 的主回合结算路径；主回合完成和运行状态不再等待建议生成。
- 保留停止、会话切换和关闭时的取消、迟到用量结算与 generation 防串写边界。

## 0.3.12 - 2026-12-10

- 将模型选择、设置菜单、变体编辑和 A/B 对比统一改用宿主标准 `select`/`input`/`editor` 请求，不再依赖 `ctx.ui.custom()`。

本文件基于独立快照库 `pi-prompt-suggester.git` 的实际提交历史整理。

## 0.3.10-local.11 - 2026-11-28

- 将取消/关闭 `AbortSignal` 从 `ReseedRunner.cancelPending()` / `shutdown()` 一路传入 `PiModelClient.generateSeed()`、`completePrompt()` 及 Seeder 的 `rg` 子进程与文件遍历，避免会话切换或关闭时后台索引重建拖超 Reader 的 5 秒关闭期限并在关闭前拦截过时 `seedStore.save()`。
- 收紧事件日志膨胀：`NdjsonEventLog` 默认保留条数上限从 2000 收敛至 300，`ConsoleLogger` 按配置日志级别过滤写入 `events.ndjson`（默认 `info` 级别不再记录冗余 `debug` payload），并从 `suggestion.generated` 与 `suggestion.suppressed.repeated_rejected` 中移除明文建议正文 `preview`，保留 `suggestionChars`、上下文遥测、7 类空建议原因和 `seeder.*` 诊断字段。
- 在 `TurnEndOrchestrator` 开始推理前及写入 `StateStore` 前校验 `generationId` 与 `RuntimeRef` epoch 一致，防止会话切换、提交新输入或树节点切换后迟到的异步建议覆盖新状态；真实发生的模型用量仍继续记入 `SessionUsageLedger`。

## 0.3.10-local.10 - 2026-11-28

- 接入会话生命周期共享 SQLite 租约（`session-lifecycle-locks/<sha256(sessionId)>.sqlite`）：持久化会话启动时获取（同会话 `session_tree` 复用、切换会话或无文件会话释放旧租约），被独占锁占用时 fail-closed，`session_shutdown` 排空所有状态、用量和 `aggregate_coverage` 写入后再释放租约。
- 实现 `SessionStateStore.shutdown()` 与 `ExtensionAccountingLedger` 关闭围栏：关闭后丢弃迟到的状态保存、用量累计、覆盖记录和模型 `settled` 结果，避免在会话彻底删除后复活已删除目录；运行中 `abort` 仍按同一事件 ID 接收迟到有效用量。
- 治理会话状态空间膨胀：`load()` 在无旧版会话条目且磁盘尚无持久化文件时不创建空目录；`interaction/` 仅保留最近 16 个快照（优先保留当前叶节点、`__root__` 与分支末端）并限制持久化 `steeringHistory` 提示词长度（`actualUserPrompt` ≤ 500 字符、`suggestedPrompt` ≤ 1000 字符）。
- 补齐生命周期租约、状态排空与裁剪、关闭后丢弃迟到写入及真实宿主锁冲突回归测试，更新 `README.md` 边界说明。

## 0.3.10-local.9 - 2026-11-25

- 重构 `compact` 建议上下文为三层优先级（`dd979ef`、`5db92d9`、`3b5d0db`）：
  - **Layer 1（当前回合，最高优先）**：当前用户消息（截断放宽至 2,000 字符）、最新 AI 可见回复、未决问题与工具信号；排除 `thinking`、`toolCall` 与 `toolResult` 正文噪声。
  - **Layer 2（最近对话）**：纳入最近最多 3 轮完整用户与 AI 可见对话；修复 `EarlierUserPrompts`，保留早于最近 3 轮的首条用户锚点与去重早期用户提示，短会话不再重复近期回合。
  - **Layer 3（项目背景，低权重）**：精简摘要并默认在建议提示词中省略仓库审计型 `openQuestions`；严格按当前/近期触及文件、目录、显式路径或文件名提及及高辨识度技术标识动态筛选 `seed.keyFiles`（排除 `README.md`/`package.json` 等通用文件名误判，最多 3 条、≤ 360 字符）。
- 增强中文及混合标点提问识别：支持中文问号 `？` 及引号、括号收尾的未决问题提取（`dd979ef`、`5db92d9`）。
- 区分 7 类互斥空建议原因（`explicit_no_suggestion`、`provider_incompatible`、`request_error`、`aborted`、`thinking_only_truncated`、`thinking_only_stopped`、`empty_content`），记录脱敏响应诊断（Provider、模型、`stopReason`、内容块类型、文本/thinking 长度与 `reasoningTokens`）及结构化上下文遥测（`dd979ef`、`3b5d0db`）。
- 解除 `repeated_rejected` 对报错/中断 `fast_path_continue`（`"continue"`）的误屏蔽（`dd979ef`、`5db92d9`）。
- 新增内存只读 `/suggester context` 子命令并在 `/suggester status` 显示最近一次上下文摘要，不持久化额外任务状态、不触发模型请求（`3b5d0db`）。
- 清理未接入的 `src/scripts/stale-check.ts` 与未使用的 `tsconfig.build.json`（`e32b051`、`e9d40fd`）。
- 补齐 `CHANGELOG.md`、更新 `README.md` 与维护记录，保持 `schemaVersion: 8`、`SeedArtifact` 与 `transcript-steering` 兼容。

## 0.3.10-local.8 - 2026-10-30 ~ 2026-11-15

- 仅在交互界面可用（`ctx.hasUI`）时触发建议生成，并使用真实子 Agent 宿主回归阻止无界面会话发出额外请求（`efd57e5`、`9238f31`）。
- 只将可证明未发送的模型调用标记为 `notSent`；会话关闭与停止时撤销真实上下文、传递停止信号、不依赖供应商响应即可收尾并接收迟到用量，正常停止不将辅助请求中止误报为扩展错误（`66a696d`、`5a5320b`、`ae92a5d`、`0b25c5f`、`bfdb1b7`）。
- 隐藏正常的 Seeder 步数告警日志（`58f030e`）。

## 0.3.10-local.7 - 2026-10-29 ~ 2026-10-30

- 按模型实际能力选择推理强度并保留用量计费（`7e7227f`）。
- 模型调用失败时标记 `notSent`，防止零 token 调用虚增 `calls` 统计（`07e30e3`）。

## 0.3.10-local.6 - 2026-10-28

- 扩展用量事件只使用可证实的响应计价档位（`ab5d7e2`）。

## 0.3.10-local.5 - 2026-10-28

- 兼容旧版宿主的用量事件封装格式（`5e4c3cf`）。

## 0.3.10-local.4 - 2026-10-28

- 按次记录 Suggester 与 Seeder 模型用量并对接 Reader 统一计价（`62d284d`）。

## 0.3.10-local.3 - 2026-10-27 ~ 2026-10-28

- 将用量统计交给 Reader 会话信息宿主展示，对齐扩展用量键协议并将 Reader 用量与终端面板开关解耦（`be346a5`、`9be139d`、`7df4a45`、`a64bef2`）。
- 支持插件模型默认设置与带锁配置文件安全刷新（`e4b2855`）。

## 0.3.10-local.2 - 2026-10-27

- 会话启动或切换树节点时仅恢复已存建议和用量，不发起阻塞普通输入的辅助模型请求（`37e6679`）。

## 0.3.10-local.1 - 2026-10-27

- 建立独立可加载本地 Pi Package，接通共享源码、隔离测试与配置目录，并保留原作者 MIT 署名（`4e8add8`）。
