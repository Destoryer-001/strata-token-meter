# strata-collab 详细说明与验证

版本 **1.4.0**（DSH 0.3.0-rc.4）。本文件说明实现边界、数据流、配置和已验证事实。中文注释遍布所有源码，方便后续修改。

## 1. 目标与不变量

- 只在当前会话说用的主模型是 `qwen4-35b-a3b-ud-iq4_xs` 或 `qwen4-35b-a3b-ud-iq3_xxs` 时激活协同。
- **DeepSeek 主导时什么都不发生**：系统提示段为空；`request_collaboration` **不注册到该 Agent 的作用域**（它只在本地会话的 `agent.ctx.tools` 中注册，不是全局工具）；状态接口返回 `active:false`；不调用辅助模型；不生成协同记录。
- 同窗口从 DeepSeek 切到本地模型时立即激活。本地选择切成 DeepSeek 时，下一步的工具/提示词立即隐藏；若没有待保护协同则立即 inactive，若有在途请求/未取用自动建议则进入延迟停用保护，只有云端真实 token I/O 才中止（详见 5.1）。新开本地会话在 `agent/created` 时同样处理。
- 主模型永远是主控；辅助模型只给建议；每个触发都有用户可读的本地压缩文件。
- 不伪造隐藏思维链、不谎报验证完成。自动检测只用 DSH 提供的真实事件、可见推理/正文流与耗时。

## 2. 模块与数据流

1. `index.js → apply()`：创建 `createCollabEngine(ctx, config)`、启动它，并用 `ctx.effect` 注册卸载清理；在 `ctx.inject(['webServer'], ...)` 内注册路由。
2. `engine.js.start()`：
   - 注册全局系统提示段 `strata-collab:primary-guidance`，`text(context)` 每步读取 `sessions.get(session.id).active`；非激活会话返回空串；
   - 不全局注册工具；`applySelection` 在会话激活本地模型时调用 `agent.ctx.tools.register(toolDefinition)` 并保存 disposer，切回非本地模型/Agent 释放/插件卸载时调用 disposer 撤回。这避免全局注册后再限制的时序窗口，保证 DeepSeek 的下一步工具表从不出现协同工具。
   - 监听 `agent/created`、`agent/disposed`、`agent/assistant-stream`、`session/event`；
   - 遍历已有 `ctx.agents.list()`，为其建立会话状态/隐藏/激活；
   - 1 秒一次的卡壳 sweep（只在有本地会话、有活跃可见流时做实际工作）。
3. 每次实际求助走同一 `startHelp()`：
   - 用 `summarizeVisibleHistory(session.deriveMessages(), cfg.context)` 压缩当前用户任务 + 最近可见推理/工具步骤，并把当前活跃推理流尾部一并纳入；
   - 自动触发用 `buildAutoSections`，工具触发用 `buildToolSections`；两者最终都过 `formatRequestPrompt` 生成固定五段的 `1. 身份说明 … 5. 输出要求`；
   - `helper.callHelper()` 发请求（DSH 路由或 OpenAI 兼容），收到后截断至 `context.maxHelperReplyChars`；
   - 工具触发：把建议作为 `request_collaboration` 工具结果返回主模型；自动触发：用带唯一 ID 的 `UserMessage` 通过 `agent.inject()` 排队到下一步上下文；二者都是“供参考、继续独立验证”的提示，不冒充主模型结论；
   - `reports` 中每个报告 ID 一个对象，原子写 `协同沟通记录_<时间>_<中文触发>_<短ID>.md`（先写临时文件再 rename）；后续状态变化会重写同一文件。
4. Token 状态栏（`strata-token-meter` 1.2.0）在 root 作用域 `shell.overlay` 中读取当前主视图会话（`useSessions` 中 `retainedBy.mainView > 0` 的会话 + `usePanelInfo` 确认当前不是全局面板），每 400ms 向 `/api/strata-collab/status?sessionId=...` 取该会话协同状态，只在这个会话 active（本地激活或已触发协同的延迟停用保护期）时显示协同项。没有待保护协同的 DeepSeek 会话 active=false 时不显示。点击胶囊展开的详情中通过报告 URL 打开压缩记录。

## 3. 文件系统与 HTTP

- 记录根目录：`ctx.workingDirectory.get(session)` 或 `session.header.cwd` 下 `.dsh-collab/reports`；`config.report.root` 非空可直接覆盖。每次触发一个 UTF-8 Markdown 文件。`.gitignore` 忽略 `.dsh-collab/` 和 `.data/`。
- `GET/HEAD /api/strata-collab/status?sessionId=<id>`：需要 DSH 登录（`auth:'required'`）。只返回该会话的 active 状态/显示标签/简短 detail/最近记录元数据；非本地会话只有 `{version:1,active:false,sessionId,...}`。其他方法 405。
- `GET/HEAD /api/strata-collab/report?id=<uuid>`：需要登录；只返回内存登记的报告 ID 对应磁盘文件。找不到/已删除返回 404 纯文本；不接收路径/URL 参数。响应 `text/markdown; charset=utf-8` + UTF-8 文件名 + `no-store`。
- 不直接写会话事件日志（不新增未知 Session 事件，不破坏可重开性）；辅助建议用 DSH 合法 `agent.inject()`，它是标准的带 ID UserMessage，消息 source 为 `{kind:'strata-collab', form:'notice', summary}`，会进入会话的可重放历史。

## 4. 检测规则（及诚实边界）

| 类型 | 判定方式 | 默认阈值 |
|---|---|---|
| `step_limit` | 本轮内本地模型每次 `step/start` 计数；`stepsThisTurn >= stepThreshold` | 36（从第 36 步起触发） |
| `timeout` | 该步骤的**首个可见 token** 到当前的时间（`attempt.firstTokenAt`）；`assistant-stream start` 只是请求开始，不算 | 300000 ms |
| `turn_timeout` | 同一轮回答的内部 `turnStartedAt` 到当前时间（不显示计时器）；sweep 每秒检查一次 | 5400000 ms（90 分钟） |
| `long_reasoning` | 当前 attempt 累积的 `reasoning-delta` 可见文本长度 | 32000 字符 |
| `self_correction` | 把可见推理按句/行切分，统计含否定/重想/换思路等中英文模式的句段；+成功工具结果会把该轮内累计信号归零 | 16 段 |
| `repetition` | 先移除引号（中英文）、反引号/代码围栏与 Markdown 引用块，再去空白/标点、小写；自身叙述中固定 40 字滑窗 n-gram 出现次数 | 6 |
| `tool_repeat` | 同一工具名 + 归一化原始参数连续出现错误 `tool/result` | 3 |
| 能力边界 / 矛盾 / 其他 | 主模型调用 `request_collaboration` 的 `trigger` 参数自声明 | — |

**不能做到的事**：看不到 provider 没发给 DSH 的隐藏思维链；启发式“自我修正句数”不等于逻辑上真的完成十六轮自我修正，文本重复也可能来自任务本身重复（如总结日志）；如果本地接口把正常的长推理写成很长的可见流，`long_reasoning` 与 `timeout` 会按配置的阈值在正常长任务中也主动求助。把阈值调高、关闭 `trigger.auto` 或让主模型按规则主动调用工具即可更可控。模型主动自述卡点（工具）是更精确的路径。

**v1.2.0 数量与单轮超时**：用户反馈“第 16 步就求助/3 段自我否定”偏敏感，默认步数阈值改为 36，且比较从“超过”改为“达到”（第 36 步即触发）；自我修正默认改为 8 段。新增 `turnTimeoutMs=5400000`（90 分钟）的单轮回答整轮计时：`turn/start` 时记录 `turnStartedAt`，即使当前在等工具/审批没有流也由 sweep 检查；同一轮只自动触发一次 `turn_timeout`，`turn/end`/切到非本地立即停用/finalize 时清零。**这个计时只存在内部状态，不在状态栏或详情实时显示，也不新增倒计时 UI**。单步 `reasoningTimeoutMs=300000` 与长推理阈值保持原默认，方便仍能对“卡在单步”及时求助。

**v1.3.0 初始加载/引用误触发分析（真实事件）**：

- 2026-12-19 01:45:56 的本地 IQ4 会话（Qwen_Project）在第 1 步中途 01:47:18 被 `repetition` 自动求助。核对持久会话 `assistant/message.stream`：第一次可见推理 token 实际在 **01:47:06** 才出现（请求开始后等待约 70 秒是加载/预填充），触发发生在首 token 后约 12 秒，**不是“还没开始生成就被内容规则触发”**；单步 timeout 当时也没到阈值。真正原因是模型在逐项分析截图中反复引用红框句子 “Anthropic has banned us for developing this…”（压缩记录里可见 5 次引用），旧的 24 字裸 n-gram 把“复述输入证据”误判成“自身原地踏步”。
- 但用户提出的加载问题对 `timeout` 是真实的：事件里的 `assistant-stream start` 在请求派发前发出（DSH `AssistantStreamAttempt.start()` 在 `for await` 前执行），此时可能还没有首 token。旧 `timeout` 从 start 起算 300 秒，若模型加载/预填充超过 5 分钟会在“尚未思考”时误求助。v1.3.0 新增 `attempt.firstTokenAt`：收到第一个 token-bearing chunk 才置时间；`timeout` 仅在 `firstTokenAt>0` 且其后满 300 秒才触发；没有 token 期间不跑内容触发，单轮 90 分钟等外层兜底保留。`long_reasoning` 仍要求实际字符数；`turn_timeout` 仍按用户指定的从 turn 开始 90 分钟。
- **重复检测双重收紧**：`stripQuotedForRepeat()` 删除成对英文双引号、中文双引号/「」/『』、反引号/代码围栏与 Markdown 引用块内容；默认指纹从 24 字改为 40 字。仍然逐字符滑动，不留固定步进错位的漏洞。用已保存的事故 reasoning 原文回放验证：新检测对整个 9876 字和每 512 字前缀都返回 `repetition=false`；v1.3.0 时仍能识别模型自身叙述里约 40 字句子的 ≥3 次真正重复（合成用例覆盖；v1.4.0 已将 3 次提高到 6 次）。
- **附带修正步骤计数顺序**：真实 DSH 日志顺序是 `turn/start(seq5) → step/start(seq7) → user/message(seq9)`。旧 `handleUserMessage` 再清 `stepsThisTurn=0`，导致第 1 步被扣回；压缩记录里的“第 0 步”也暴露此问题。v1.3.0 用户消息不再重置轮次内计数/冷却，36 步阈值精确从第 36 步起。测试改为真实顺序。

**v1.4.0 两类自动阈值提高（按用户指定的新权重）**：

- 2026-12-19 02:12:23 的真实记录 `1b62ce2d` 显示，第 3 步因“同一段约 40 字内容出现至少 3 次”触发 `repetition`；02:15:04 的记录 `339d2295` 显示，第 5 步因“8 段自我否定/修正信号”触发 `self_correction`。原始记录保留不改，作为此次调整的依据。
- 默认 `repetitionCount` 从 **3 → 6**：仍先剔除引号/代码/引用块原文，再对 40 字滑窗规范化指纹计数；同一段自身叙述出现 5 次不触发，第 6 次才触发。`detect.js` 直接调用和 `analyzeReasoning()` 的默认值也同步为 6。
- 默认 `selfCorrectionRounds` 从 **8 → 16**：当前步骤可见推理的信号累计 15 段不触发，第 16 段才触发 `self_correction`。句子启发式、每次成功工具结果归零累计的语义保持不变。
- 其余步数 36、单步 300 秒（首 token 后计时）、单轮 90 分钟、长推理 32,000 字、同工具连续失败 3 次、冷却 45 秒、每轮最多 3 次均未改。两个阈值仍可在 `config.js` 或 profile 覆盖。

## 5. 调度、冷却与取消

- 状态机：`inactive`（非本地）→ `standby`（本地选中、空闲）→ `observing`（执行本地回合）→ `helping`（在途辅助调用）→ `replied`（建议返回/已送达）→ `continued`（观察到主模型后续 assistant/message）→ `settled`（本轮结束）；异常为 `error`。状态对应当前会话，不做成全局“某处正在求助”的提示。
- 同一会话同一时间最多一个在途；新触发在 `inFlight` 时只写标记不启动第二个；显式工具调用会等待/复用在途结果。
- 默认冷却 45000ms，每轮真实辅助调用最多 3 次；同一触发类型每轮只自动发 1 次。工具调用在冷却/达上限时复用上一份仍有效的建议（明确写明 reused），不重复消费辅助 token。本地模型之间切换 / 新人工任务 / 轮次结束会取消在途，旧 runToken 不允许把建议注入后续任务。
- 完成度记录不抢先：自动求助注入的内容只有真正作为 `user/message` 进入下一步后才记 `guidanceConsumedAt`，之后的主模型 `assistant/message` 才记 `continuedAt`；因此不会把触发时已经在生成、尚未看到建议的旧步骤误算成“已参考建议”。工具求助则在工具结果返回后的下一条 `assistant/message` 记为继续。

### 5.1 新窗口与切到 DeepSeek 的延迟停用（v1.1.0）

- **状态按会话隔离**：`sessions` / `reports` / `inFlight` 全按 SessionId 分开；另一个新窗口/新会话无论是 DeepSeek 还是空闲、有没有 token，都不会碰到本地会话的对象或请求。只有当前本地会话自己的 `model/selection` 才可能影响它。
- **选择切到非本地模型有两种情况**：
  - 当前没有在途请求、没有已注入未取用的自动建议：立即 `inactive`，立即撤回工具，和其他非本地会话一样；
  - 有在途辅助请求或待取用建议：进入 `deferredCloud` 保护。`active` 置 false 只用于**门控下一步本地暴露**（系统提示为空、协同工具从 Agent 作用域撤回、自动卡壳忽略该会话的流）；`inFlight`、`runToken`、`cooldown`、`lastReport` 保留，不中止辅助调用。
- 保护期中的自动建议：如果已 `agent.inject()` 但 `guidanceConsumedAt` 尚未发生，用 `agent.inbox.remove(guidanceMessageId)` 撤回并暂存（`heldAt`/`withdrawnAt`，`delivery/deliveredAt` 清零），不会进入云端步骤。辅助请求若在保护期才返回，也先暂存不注入。
- 保护期只是把选择切回本地且云端始终没有实际 token：撤销保护，恢复本地工具/提示词，暂存建议重新 `agent.inject()`（新消息 ID）；在途请求不重发、不中止。
- **真正停用条件**：当前会话某个实际由非本地模型发起的步骤，在 `agent/assistant-stream` 中出现带 token 的 chunk：非空 `text-delta` / `reasoning-delta` / `tool-call-delta`，非空 text/reasoning/tool-call `block-end`，或有正数 token 计数的 `usage`。仅 `start`、仅 `model/selection` 文本选择、仅打开新窗口都不算。
- 这个判定用 stream attempt 的 `model`：它在 attempt 开始时取 `session.requestHeader().config.model`；因此切换选择前就已经在生成的本地 attempt 的残余 token（header 仍是本地）不会被误认成云端；新 DS 步骤的 `request/header` 写入后，它自己的 attempt 才被标为云端。切回本地时，旧的云端 attempt 会被忽略，不能拿它的输出触发本地卡壳逻辑。
- `finalizeDeferredCloud()` 之后：`runToken++` + abort 在途、撤回/作废未取用建议（报告 `cancelled` 并写原因）、清空临时状态、撤回工具、`inactive`。这是由实际云端 token I/O 触发的切断。本轮自然 `turn/end` 到来的收尾是另一条正常路径（也会取消未取用建议，并注明“本轮已结束”）。
- **兜底 `agent/pre-step` 观察者**：对所有 `modelSelection` 非本地模型的步骤，过滤掉 `source.kind === 'strata-collab'` 的决策消息（`await next()` 恰好一次，返回 `{...decision, messages}` 保留其他字段）。只处理本插件自己的注入，不修改用户/别家插件消息。
- **不中断正在生成的模型**：自动求助在后台并行发生；辅助结果经 `agent.inject()` 在当前步骤结束后下一个 step 被主模型看到。若当前步骤永远不结束，状态栏/记录会显示已调用但“尚未送达/尚未继续”；这是有意的安全设计，避免破坏工具/丢失工作。
- 失败：DSH 流 finish `error/aborted`、空回复、超时、OpenAI 兼容 HTTP 非 2xx、取消都会转成压缩记录的 `failed/cancelled` 和状态栏错误；不会抛出到会话事件循环打断主任务。工具调用失败会让模型收到错误结果并可自行选择继续/稍后再试。
- 插件卸载/重载：`ctx.effect` 清理 timer；取消在途调用；撤回各本地 Agent 作用域内的协同工具；不留下跨 reload 的计数。

## 6. 配置项索引

见 `config.js` 完整默认值与中文注释（这里只列位置）：

- `targetModels`：本地模型 JSON 数组；默认两个精确 ID。非空才启用；不要加入 DeepSeek。
- `helper.transport`：`dsh`（默认，走 `ctx.llm.stream`）或 `openai-compatible`。
- `helper.provider/model/displayName/maxTokens/temperature/timeoutMs/reasoningEffort/maxTokensField/baseURL/apiKeyEnv`：辅助模型路由、显示名、输出预算、采样/超时、接口地址、密钥环境变量名。
- `trigger.auto/stepThreshold/reasoningTimeoutMs/turnTimeoutMs/longReasoningChars/selfCorrectionRounds/repetitionCount/stagnantToolRepeats/cooldownMs/maxCallsPerTurn`。
- `context.maxTaskChars/maxWorkChars/maxBlockerChars/maxTrajectoryChars/maxRecentSteps/maxHelperReplyChars`：请求与记录的压缩上限。
- `report.directory/root`：记录目录。

`helper.transport=openai-compatible` 时向 `baseURL/chat/completions` 发 POST，非流式；Bearer 只从 `process.env[apiKeyEnv]` 取，不写日志、不落盘。主模型地址/参数由 DSH 模型设置拥有；插件只做观察，不修改 provider 配置。

## 7. 测试与验收

### 已做的离线测试（bundled Node 22；无需网络）

`tests/core.test.mjs` + `tests/engine.test.mjs`，**23 项**（10 项纯函数/辅助流 + 13 项引擎集成）：

- 精确模型 ID 白名单、配置安全合并、重复/自我修正文本纯函数；
- 五段标准 prompt、规则文本、轨迹压缩、压缩记录 Markdown；
- DSH helper 流的文本拼装、usage、错误 finish 处理；
- fake DSH 上下文引擎测试：DeepSeek 会话无提示/无工具/无辅助调用，同会话切换本地模型后激活并暴露工具；超过阈值自动调用辅助模型、写入报告、`agent.inject` 到下一步、assistant/message 观察主模型继续、turn/end 完成；DeepSeek 相同阈值零调用；显式 `request_collaboration` 的五段 prompt、工具结果、记录、冷却复用、参数缺省拒绝。
- v1.1.0 新增集成场景：同会话切 DS 但无 token，正在进行的辅助请求不中止；辅助回来先暂存不注入，云端开始 start 也不中止，直到首个 `text-delta` 才取消并撤回；切 DS→切回本地且无云端 token，在途请求继续并在返回后正常注入；真实 DS token 到达时仍在途的辅助请求被 abort 并标记 cancelled；另一个新开 DeepSeek 窗口的选择与 token 完全不影响本地窗口在途协同；已注入但未取用的建议在切 DS 时从 inbox 撤回，切回本地重新投递。
- v1.2.0 新增：步数比较改为“达到阈值即触发”，默认 36；默认自我修正 8；fake clock 验证单轮 89:59.999 不触发、满 90 分钟触发一次 `turn_timeout`（无活跃推理流也能触发），且状态字段无 `elapsedMs`/`remainingMs` 或计时标签，不重复触发。
- v1.3.0 新增：加载/预填充/等待首 token 经过 3 分钟不触发单步 timeout，首个可见 token 后才开始 60 秒倒计时；分析截图式多次引用同一句原文不触发 repetition，模型自身叙述约 40 字循环仍触发；重复检测合成用例覆盖引号/代码块剔除；自动步骤阈值测试改为真实 `turn/start→step/start→user/message` 顺序。
- v1.4.0 调整：重复阈值 5 次不触发、第 6 次触发（纯函数默认与引擎默认各覆盖）；自我修正 15 段不触发、第 16 段才触发（引擎 fake clock 覆盖）；默认配置断言改为 6 / 16，主模型规则文本同步使用 16。

在仓库根目录运行（普通 Node 环境即可；Windows 也可用 DSH 自带的 Node 可执行文件）：

```powershell
node strata-collab/tests/core.test.mjs
node strata-collab/tests/engine.test.mjs
```

也可以进入 `strata-collab` 目录运行 `node tests/core.test.mjs`、`node tests/engine.test.mjs`。不要用 `node --test`：部分 DSH 沙盒的子进程启动被策略限制。

### 安装后真实辅助路由自检（已实测）

安装/重载后通过临时本地自检调用，让 `callHelper()` 使用当前 DSH 的默认路由 `deepseek-account / deepseek-flash` 发起一次最小请求，结果 **成功**：返回“协同自检通过。”，`finishReason=stop`，真实 provider 报告 `inputTokens=219, outputTokens=32, totalTokens=251`，总耗时约 703ms。该验证说明默认 DSH 路由、`purpose: strata-collab`、系统提示和文本回复解析在当前 DSH 0.3.0-rc.4 实际可用；临时自检代码和结果文件均已从插件与仓库删除，不留在发布版。测试请求没有使用或修改当前 DeepSeek 主会话。

### 运行中 DSH 的验收

安装/重载返回 `application: applied, warnings: []`。当前 DeepSeek 主模型会话（真实桌面窗口）的顶部胶囊仍只显示 Token/速度信息，未出现协同项；最新 `request/header.tools`（71 个工具）不含 `request_collaboration`，全部持久 `system/message` 也不含协同提示段。两个新路由在未登录请求下返回 401，说明已注册且走 DSH 登录鉴权。

**未实际生成本地长任务触发前，不应把自动触发描述成已在真实长任务上验证**：自动触发/文件记录/注入/DeepSeek 不调用等路径由 fake 上下文的引擎集成测试覆盖；真实 DeepSeek 辅助路由由上面的最小调用验证；真实本地 Qwen 长任务尚需用户在本地会话实际使用中观察（不造假截图或伪造一次自动触发）。安装后的实时门控/状态显示另列证据。

## 8. 社区参考（仅设计启发，无依赖/无代码复制）

- **AgentCollab: A Self-Evaluation-Driven Collaboration Paradigm for Efficient LLM Agents** — 小模型处理常规步骤，依据自评/困难信号在困难推理片段升级到强模型，再回到小模型；强调降低大模型调用、让强模型针对性介入。设计映射：本插件默认本地主模型执行，只在阈值/明确卡点时找 DeepSeek，辅助模型只给建议。https://arxiv.org/html/2603.26034v2
- **Pathlayer** — 用确定性探测器（循环、重复失败、无进展、成本超限）和分级动作（warn → summarize → fallback → escalate → stop），避免再引入一个昂贵的检测模型。设计映射：本插件的超时/步数/重复/失败签名检测是确定性的本地代码，不为了“判断是否卡住”先调用辅助模型。https://pypi.org/project/pathlayer/
- **SWE-Protégé** 等选择性协作工作讨论“何时升级给专家、得到建议后要有后续执行”，本插件用“建议返回 → 主模型继续 → 压缩记录观测”跟踪后续，而不是升级后直接让强模型接管整任务。https://ar5iv.labs.arxiv.org/html/2602.22124

以上为公开社区/论文方向，不保证其完整方法都适合 DSH；没有把外部库或论文代码放入本插件。
