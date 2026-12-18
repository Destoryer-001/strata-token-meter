# Strata Token 实时状态栏（strata-token-meter）

版本 **1.3.0**。本文件说明整合包中的 **Token 状态栏组件** `strata-token-meter`：只负责顶部半透明 Token 状态条与用量统计，不启动 Strata、不选择/切换模型。整合包同时包含的 `strata-collab` 协同求助另有 [独立说明](../strata-collab/README.md)。

- 在 DSH 插件页关闭本插件后，顶部条和遥测停止，已保存的 `.data/usage.json` 保留；协同求助仍可独立工作，只是顶部不显示协同状态和报告链接。
- 本组件没有调用、导入或依赖其它本地插件就可以独立运行。与 `strata-collab` 的交互是可选的运行期协作，不是安装 Token 栏的前提。

## 界面

DSH 有模型任务在运行时，帧顶部居中显示半透明毛玻璃小胶囊（默认约 32px 高、宽度随内容）；无任务时隐藏。多窗口共享同一个 Host 遥测快照，切换窗口或新开窗口结果一致。

收起时显示的内容示例：

- `UD-IQ3_XXS · 输出 52.2 tok/s · 输入 627 tok/s · 本次 17.2k tok · 云端 24h … · 本地 24h … · 详情`
- `DeepSeek-V4.1-Flash · 输出 267 tok/s · 输入 458.6k tok/s · 本次 518k tok · 云端 24h … · 本地 24h … · 详情`

点击“详情”才向 Host 请求 `detail=1` 的小时序列并绘制约 430px 宽的小卡片；未点击无 chart 数据，也不加载图表库：

- 今日（北京时间自然日，顶部仍简称 24h）总消耗、按实际解码时间加权的平均输出 tok/s；总消耗下方**云端 24h / 本地 24h** 两张来源小卡，明确分开两个总量；再下方是只显示总数的“本周总量 / 本月总量”；
- 输入（其中缓存）、输出、每个模型的 token 消耗与各自平均输出速度；
- 今日 24 根小时柱状图（北京时间 00:00–24:00）：柱高=该小时总消耗，底部深色段=输出，悬停显示输入/输出/合计词元数；**周/月不生成任何图表**；
- 收起/× 按钮。展开后即使运行结束，详情仍保留供阅读；关闭后如果无任务，整个顶部条消失。下次运行自动再出现。

## v1.1.0 本地协同状态（可选）

> `strata-collab` 随整合包一起分发；下面说明安装了兼容协同插件时的可选行为；关闭或未启用它时 Token 栏保持原有行为。

- 只对当前主视图真正保留的会话（`useSessions` 的 `retainedBy.mainView > 0`）请求 `GET /api/strata-collab/status?sessionId=...`；窗口切换/新开窗口后在 400ms 轮询内跟随，不会把另一个本地会话的协同提示显示到当前 DeepSeek 会话。
- 仅当 `strata-collab` 返回 `active:true` 时，在同一个顶部胶囊内显示协同项：`协同待命`、`协同观察中`、`正在调用协同模型补充思路`、`协同建议已返回`、`主模型已继续处理`、`本轮协同已结束` 或 `协同调用失败`。状态栏主模型空闲时保留胶囊用于显示协同状态；关闭协同插件或 DeepSeek 主导时隐藏协同项（DeepSeek 运行时的 Token 显示不变）。
- 展开详情显示最近一次沟通压缩文件的可点击链接、绝对路径与“保存在会话工作区 `.dsh-collab/reports`”提示。报告接口仅限已登记 UUID、需登录鉴权；没有记录时不显示链接。
- `llm/stream` 观察器跳过 `purpose === 'strata-collab'` 的辅助模型请求：该流原样透传，但不进入 Token 速度/会话模型/24h 记账，避免把 DeepSeek 的协同调用误认成本地主模型输出。

## v1.2.0 云端/本地 24h 拆分与旧模型过滤

- `telemetry.js` 的 `getWindow()` 在每个源模型聚合时同时累加 `byKind.cloud` / `byKind.local`，快照返回 `totals24h.byKind.cloud` 和 `.local`（均含输入/缓存/输出/请求数/均速）；`totals24h.totalTokens` 保留为两者之和，供图表、外部兼容读数使用。顶部胶囊和详情 UI 以 `byKind` 为主显示两条明确分开的数值。
- 新增并导出 `isIgnoredUsageModel(provider, model)`：匹配 `qwen3.5-9b`（含 `qwen/qwen3.5-9b`）与 provider/model 中含 `compact` / `compaction` 的条目，例如旧 LM Studio 的 Qwen3.5-9B 与 `qwen4-35b-a3b-compact`。只按这些名称特征忽略，不误伤 `deepseek-flash`、`deepseek-chat`、`deepseek-reasoner` 或 `qwen4-35b-a3b-ud-iq4_xs` / `qwen4-35b-a3b-ud-iq3_xxs`。
- 过滤点：`recordUsageMessage` 不读取/不记账（回填与实时 durable message 都不计入）；`beginStream` 对忽略模型的流直接返回 null（不进入 `activeStreams`，不算速度/最近模型）；`setSelection` 忽略这些选择；`getWindow` 再按 metadata 过滤；加载 `.data/usage.json` 时 `pruneIgnoredUsage()` 删除旧 model 元数据和对应分钟桶并延迟保存。已有磁盘历史清理后不再显示在模型行、24h 数值或图表中。
- 已知范围：本次只删忽略模型的历史聚合桶；其他无效/未配置模型未来若也要隐藏，应在 `isIgnoredUsageModel` 增补规则。DSH 原始会话日志只读，不会修改或删除其中的消息。

## v1.3.0 北京时间自然日 / 周 / 月周期

- **时间基础**：导出 `beijingDayStart` / `beijingWeekStart` / `beijingMonthStart` / `beijingNextMonthStart` / `beijingDateKey` / `beijingPeriods`。固定 UTC+8（北京时间无夏令时），不依赖机器系统时区。自然周从**周一 00:00** 开始（周日结束）；自然月从每月 1 日 00:00 开始。
- **不靠清零定时器**：`nowMs` 每次生成快照时按真实时间算边界。`getWindow(nowMs)` 以 `dayStart..dayStart+24h` 汇总当日分钟桶；`weekTotal` / `monthTotal` 从极小的 `store.daily[YYYY-MM-DD]` 按时段键求和。跨过 0 点后下一次 snapshot 自然读到新日、新周、新月；不常驻定时复位、不追加 ticker、不引入新依赖/打包体积。
- **存储 v3**：`store.daily` 是每天一个 totalTokens 数字（北京时间日期键），只保留当前最早周期（`min(weekStart,monthStart)`）到今天的日汇总（最多约 31 天，跨月周再略多）；`store.buckets` 只保留今天 00:00–24:00 的分钟桶（≤1440 条）。`prune()` 在新的一天/周/月自动裁掉过期分钟桶与无需保留的 daily 键。内存/写入量较旧 26h 桶更小或相当。
- **记录与迁移**：`recordUsageMessage()` 对今天事件写分钟桶并同时累加今日 `daily`，非今天事件不进入分钟桶；对 v2 旧 `store` 加载时先 `dailyFromBuckets()` 合并现有分钟桶到每日 total，再保留今日桶并后台补历史。`STORE_VERSION=3`，加载接受 v2/v3。
- **回填**：`backfillOnce()` 扫描 `min(weekStart,monthStart)` 起、mtime 在该周期内的 session v4 zstd 日志。今天的事件仍进分钟桶/图表；当前周月内更早的事件用 `beijingDateKey(event.time)` 汇总到 `dailyFromLogs`，只写入 `daily` 的历史 date 键，**不累加分钟桶、不生成周/月图表**。改 `lastBackfillAt` 的旧 24h 窗口不再限制周期历史；v2→v3 首次升级强制回填一次。文件逐个解压、不保留整月解压文本。
- **API**：`snapshot(true)` 新增 `periodTotals.week = {start,end,totalTokens}` 与 `.month`；`snapshot(false)` **不返回** 这两个对象（只在展开详情请求 `detail=1` 时带出），所以顶部胶囊显示不变（仅今日云端/本地分项），周/月不进收起态也不加载图表。`chart` 仍是今天 00:00 起的 24 个小时桶，起止时间改为 `dayStart/dayEnd`。现有 `totals24h` 字段名保留以兼容旧调用/客户端，但语义是“北京时间今日”；`byKind` 仍为今日云端/本地。
- **验证新增 2 项**（`tests/telemetry.test.mjs`，共 6 项）：fake clock 验证 12-19 23:59→12-20 00:00 今日清零但周仍保留、12-21 周一零点换周、2027-01-01 月清零且旧 daily 被裁；构造 zstd session 日志验证首次周期回填：历史日期进周/月、不计图表，今日进分钟桶和图表，忽略模型不计入。**实机**重载后 `usage.json` v3：分钟桶 29 个、daily 3 个（12-17/18/19），按周/月聚合 994,105,652 tok（因只有这三天日志）；顶部条今日数已从 819M 重置为 `云端 24h 111M tok · 本地 24h 1.4M tok`，证明跨零点按日归零生效，详情中的周/月来自同一 daily 汇总。

## 真实数据来源（不伪造）

| 指标 | 来源 |
|---|---|
| 本地 IQ3/IQ4 实时输入/输出 tok/s、生成进度、本次 token | Strata 原生 `/api/events` 的 `native` 快照 `metrics.live`：`tok_s`（当前解码）、`prefill_tok_s_mean`（输入读取）、`generated`、`prompt_tokens`。Strata 宿主约每 2 秒刷新。 |
| 云端实时/每步实测 tok/s | DSH `llm/stream` 的真实 chunk + 最终 `usage`。DeepSeek 服务商只在步骤结束时回报精确用量：之前只显示“生成中…”，收到 usage 后才显示 `outputTokens ÷ (finish − firstToken)` 的真实实测均速；不按字符数假装 token。输入速率=提示词总量÷首 token 等待（含网络等待）。 |
| 24h 历史（云端 + 本地 IQ4/IQ3） | DSH 持久 `assistant/message.usage` 中 provider-reported TokenUsage（与 DSH 自带底部统计同口径）。本地消息里的 usage 是 Strata 实际回报并由 DSH 保存的真实值。按 `(sessionId, seq)` 去重，分钟桶，**北京时间自然日 00:00–24:00**（不再是滚动 24h）。**跳过已停用的 Qwen3.5-9B 与 compact/compaction**，并按来源返回 `byKind.cloud/local`。 |
| 周/月总量 | 同一 durable usage 的北京时间每日总量 `store.daily` 求和；自然周周一起、自然月 1 日起。只在详情返回总数，不建图表/分钟桶。 |
| 平均输出速度 | 真实回报的 outputTokens 总和 ÷ 实际首 token→步骤结束耗时之和（token/s）。 |

**口径细节**：DSH 的 `TokenUsage.inputTokens` 是不含缓存的输入；本插件另外计 `cacheReadTokens`/`cacheWriteTokens`，取 `totalTokens` 与“未缓存+缓存+输出”的较大值，防止个别 provider 漏计缓存。总消耗与 DSH 底部 `tot… tok` 一致（含缓存命中的输入）。进行中的步骤不会提前进入 24h 总计；顶部“本次”显示本地当前实时值。云端/本地已完成用量随持久事件进入历史。

**为什么不把 Strata 请求账本直接加进 24h**：Strata 只保留当前加载引擎的账本；切到 IQ3 后 IQ4 历史不在其中。直接用统一 DSH 持久 usage 作为唯一 24h 来源可让 IQ3/IQ4 都跨模型切换保留，也不会重复计入。Strata 的 `metrics.requests` 仅作为步骤之间/流观察断档时 `between` 状态的最近真实测量兜底，不参与 24h 累加。只在 DSH 之外直接调用 Strata 的请求不计入本 DSH 统计。

**回填与持久化**：启动后后台（约 1.6 秒延迟）只读扫描当前自然周/月内 mtime 的 `sessions/**/session.v4.jsonl.zstd`（最多约 40 天，v2→v3 首次升级强制），回填已有 `assistant/message` 用量（云端+本地）与周期日汇总，按会话游标去重，不阻塞插件激活、不影响回答。今天的回填进分钟桶供日图表，历史日期只汇总 daily；空闲/新会话不触发重扫，重启超过 5 分钟才按现有节流重新回填。数据落插件自身 `.data/usage.json`（`.gitignore`；**版本3**；只含模型名、今日分钟桶、当前周期 daily 汇总、去重游标等，无提示词/回答/凭据），原子写。新窗口/重启保留；测试/移植可用 `STRATA_TOKEN_METER_DATA_FILE` 或 `dataFile` 指向别处。保存/读取失败只影响统计，不影响运行或自动切换。

## 接口与低权限边界

- `GET/HEAD /api/strata-token-meter/telemetry[?detail=1]`：DSH 登录鉴权；只读快照；`detail=1` 才返回 chart；其他方法405；`cache-control:no-store`。`HEAD` 无正文。
- 遥测只用内置 Node 模块 + DSH 注入 React，不安装新 npm/系统服务、不申请管理员权限、不改 profile/DSH 源码、不替换其他插件槽位；只注册独立的 `shell.overlay` 条目 `strata-token-meter`。
- `llm/stream` 监听原样转发每个 chunk、原样抛出 provider 错误；`agent/pre-step` 不注册；`agent/status`、`agent/assistant-stream`、`session/event` 只读观察，全部 catch 防止遥测失败传播。
- 可选 `webServer` 用 `ctx.inject` 延迟注册，无 Web 的 profile 不会因此报错或阻断其他插件。`Config` 可设 `dataFile`、`sessionsRoot`、`enableMonitor:false`、`enableBackfill:false`；Strata 端口当前固定为本机默认 47831。
- 依赖：本机 `127.0.0.1:47831` 的 Strata 只读 `/api/events`/`/api/native`；不调用 load/operations，不操作 Strata 参数或模型状态。手动在 Strata 切换模型不会因此被影响。

## 真实验证摘要

- 仓库自带的 `tests/telemetry.test.mjs` 共 **6 项**，含旧模型忽略规则、云端/本地 24h 分组、旧磁盘桶清理与写回、忽略流不进 activeStreams、**北京时间自然日/周/月懒切换**、**当前周期 zstd 日志回填**。公开前的本次检查 6/6 通过。
- 在开发环境还验证过 `usage.json` v3 结构（今日分钟桶、daily 日期汇总）、跨北京时间零点后今日数字归零而周/月保留，以及当前周期日志只读回填不进入历史日图表。
- 验证环境为 Windows 上的 DSH Desktop 0.3.0-rc.4 与本地 Strata IQ3/IQ4；其它平台和 DSH 版本未充分验证，实机验证记录与截图不随公开仓库分发。

## 限制与开关

- 云端只有步骤结束才拿得到精确 usage，所以单步内部显示“生成中…”；本地速度是 Strata 真实实时；极短单步可能落在一次前端轮询之间，但完成后持久历史仍正确。
- 本地速度约2秒粒度；24h 是北京时间自然日（00:00 清零），周为周一 0 点起、月为 1 日 0 点起。直接 Strata 软件调用不计入 DSH 统计。
- 若要彻底停止遥测：在 DSH Plugins 关闭 `strata-token-meter`。这会停止监听、断开本机 Strata SSE，并保留已保存的 `.data/usage.json` 供下次打开；不会影响其它已安装插件的模型切换或状态徽标。
- 迁移到新电脑：复制/安装本目录即可，无绝对项目路径依赖；数据文件为空时会从新电脑 DSH 当前周/月的会话回填。Strata 不在该机器运行时仅暂不显示本地模拟实时数据，云端统计仍工作。
