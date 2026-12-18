# strata-token-meter · DSH 顶部 Token 状态栏 + 本地模型协同求助

[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的社区插件整合包：**一次安装，同时得到顶部实时 Token 状态栏和本地模型协同求助**。本地 Qwen4 主模型卡住时，可以把压缩后的任务上下文发给辅助模型，请它给几条有针对性的思路；Token 栏仍是独立的用量观察器，辅助模型的调用不会算成主模型的 Token。

- **整合包版本**：1.4.0（`strata-token-meter` 1.3.0 + `strata-collab` 1.4.0）
- **许可证**：MIT
- **支持模型**：1214 DeepSeek-V4.1-Flash 云端（DSH 路由 `deepseek-account` / `deepseek-flash`）；本地 Strata 部署的 Qwen4-35B-A3B-UD-IQ3_XXS / UD-IQ4_XS。
- **已验证环境**：Windows 上的 DSH Desktop **0.3.0-rc.4**

> 本仓库是**一个整合发布包**：根目录的 `package.json` / `cordis.patch.yml` 会一次注册 **`strata-token-meter`**（Token 状态栏）和 **`strata-collab`**（本地模型协同求助）两条插件行，安装后仍可在 DSH 插件页分别开关。`strata-collab/` 是随整合包一起分发的第二插件源码，不需要再单独安装。

## 界面演示

以下截图来自实际使用。顶端显示的数值是截图当时的示例，会随任务变化。三张图也通过根目录的 [`screenshots.json`](screenshots.json) 提供给插件市场的详情展示。

**本地 IQ4，主模型已继续处理**：Token 栏显示实时输出／输入速度、本次用量、云端／本地今日总量，并在同一胶囊里显示协同状态。

![本地 UD-IQ4_XS 运行时，顶部 Token 胶囊显示“主模型已继续处理”](assets/screenshots/01-local-iq4-collaboration-continued.png)

**本地 IQ4，协同观察中**：本地主模型主导的会话会显示协同状态；DeepSeek 主导的会话不会出现这一项。

![本地 UD-IQ4_XS 运行时，顶部 Token 胶囊显示“协同观察中”](assets/screenshots/02-local-iq4-collaboration-observing.png)

**DeepSeek-V4.1-Flash 云端**：仅显示模型速度、本次 Token 与云端／本地用量，不显示协同状态。

![DeepSeek-V4.1-Flash 云端运行时顶部 Token 胶囊](assets/screenshots/03-deepseek-v4.1-flash-cloud.png)

## 包内包含什么

| 部件 | 版本 | 作用 | 单独关闭后的影响 |
|---|---|---|---|
| **Token 状态栏** `strata-token-meter` | 1.3.0 | 顶部半透明实时 Token 胶囊、云端／本地今日用量、展开后的图表、本周／本月总量 | 顶部条与遥测消失；协同的核心功能仍可独立工作，但看不到顶部状态和报告入口 |
| **本地模型协同求助** `strata-collab` | 1.4.0 | 仅本地 Qwen4 主导时检测卡壳，主动或自动向辅助模型求助，并保存沟通记录 | 顶部不再显示协同项，也不会有协同工具／自动检测／报告；Token 栏的用量统计照常 |

两部件没有 npm 运行时依赖、没有安装脚本、没有构建步骤。它们各自保留独立插件 id，源码也分别放在根目录和 [`strata-collab/`](strata-collab/README.md) 里。

## 一、Token 状态栏功能

- **顶部实时胶囊**：模型任务运行时，显示当前模型、输出／输入 tok/s、本次 Token，以及今日云端与本地用量；没有任务时自动隐藏（另装兼容的协同插件时，可能保留协同状态）。
- **点击才展开详情**：按模型列出输入（含缓存）、输出、Token 消耗和平均输出速度，并显示今日 24 小时柱状图。详见 [Token 栏技术说明](docs/DETAIL.md)。
- **云端／本地分开统计**：今日总量分别显示云端与本地，不混成一个数字。
- **北京时间自然周期**：今日按北京时间 00:00–24:00 统计；展开详情还显示本周总量（周一 00:00 起）和本月总量（每月 1 日 00:00 起）。周／月只显示数字，不画图表。顶部胶囊里的“24h”是沿用旧版标签，实际表示**北京时间自然日今日**。
- **只把真实数据入账**：本地实时速度来自 Strata 的实时遥测；云端速度基于 DSH 收到的流式 chunk 和服务商实际回报的 usage。云端在步骤结束前只显示“生成中…”，不按字符数估算 Token。
- **协同状态在同一胶囊里**：整合包已包含 `strata-collab` 1.4.0。它只对本地 Qwen4 主模型的会话显示协同状态、暴露 `request_collaboration` 工具；DeepSeek 或其他模型主导的会话不显示协同项、不注入协同提示，也不会调用辅助模型。

## 二、本地模型协同求助功能

仅在本地 **Qwen4-35B-A3B UD-IQ3_XXS / UD-IQ4_XS** 作为当前主模型时生效。它是给本地主模型用的辅助机制，不是让 DeepSeek 接管当前任务。

1. **主模型可主动求助**：本地主模型可以调用 `request_collaboration`，在参数中写清原始任务与进度、已做工作、具体卡点、求助类型和触发类型。插件把当前会话里 DSH **可见**的推理、文本和工具轨迹压缩为五段标准请求：身份说明、任务背景、已做工作、具体卡点、输出要求。
2. **自动兜底检测**：即使主模型不主动调用，插件也会观察真实会话事件和可见推理。v1.4.0 默认阈值为：同一任务达到第 **36** 个本地步骤；单轮回答满 **90 分钟**；从首个可见 token 起单步持续 **300 秒**；当前可见推理达到 **32,000** 字符；自我否定／修正信号达到 **16 段**；忽略引号／代码／引用后的自身叙述中，约 40 字片段重复出现 **6 次**；同一工具、同一参数连续失败 **3 次**。
3. **辅助模型只给建议**：收到求助后，辅助模型返回最可能的问题、下一步检查／小实验和风险提示。本地主模型仍是任务负责人，需要自己验证、取舍并继续完成工作；辅助回复不会被直接当作最终答复。
4. **真实调用，可能产生费用**：默认辅助路由是 DSH 的 `deepseek-account / deepseek-flash`，显示名为 DeepSeek-V4.1-Flash，复用你已登录的 DeepSeek 账号／凭据，不在插件里保存密钥；每次求助都是一次真实的辅助模型请求，是否计费取决于你的账号／套餐。也可以在 `helper` 配置里改为自己的 OpenAI 兼容端点。
5. **不强行打断主模型**：自动检测不会中止当前正在生成的步骤，辅助建议在下一个安全步骤边界注入（通常下一步）。需要立即停止长任务时，用 DSH 自带的停止按钮；若要完全停用协同，可在 DSH 插件页关闭 `strata-collab` 这一行。
6. **防误触发的边界**：单步超时只从首 token 开始计，加载／预填充不计；重复检测先剔除引号、代码和引用块原文；v1.4.0 又把重复阈值调到 6 次、自我修正调到 16 段。自动检测仍是启发式，可能误判或漏判；主模型主动调用最准确。阈值都在 [`strata-collab/config.js`](strata-collab/config.js) 里有中文注释，可在 profile 覆盖。
7. **合并显示但不混算**：辅助模型流带 `purpose: strata-collab`，Token 栏会跳过它，不会把辅助调用算成主模型速度或用量。关闭 Token 栏不会停掉协同核心，只是不显示顶部状态和报告链接。

更多实现细节、限制和配置见 [协同插件说明](strata-collab/README.md) 与 [协同技术说明](strata-collab/docs/DETAIL.md)。

## 安装

### 从 DSH 插件市场安装（收录后）

在 DSH 插件市场搜索 `strata-token-meter`，安装后启用整合包即可。条目由社区目录收录；收录前请使用下面的 GitHub 或本地方式。一次安装会包含 Token 栏和协同求助两部分，无需再单独安装一个 `strata-collab`。

### 从 GitHub 安装

在 DSH 插件页使用仓库地址：

```text
https://github.com/Destoryer-001/strata-token-meter
```

使用 `dsh` 命令行的 profile 也可以添加同一个整合包（把 `<profile>` 换成自己的 profile，例如 `web`）：

```sh
dsh plugin --profile <profile> add github:Destoryer-001/strata-token-meter
```

### 本地安装（开发者）

1. 下载或克隆本仓库。
2. 打开 DSH →「插件」→ 添加本地插件，选择**仓库根目录**（整合包根目录）。
3. 确认插件列表里 `strata-token-meter` / **Strata Token 实时状态栏**，以及 `strata-collab` / **Strata 本地模型协同求助**来自本整合包并已启用。

无需 `npm install`、无需构建，也没有 npm 运行时依赖。需要 DSH 0.3.0-rc.4 同等接口；其它版本未验证。正常安装**不要只选 `strata-collab/` 子目录**：那样只有协同核心，不会装到 Token 栏；子目录保留主要是方便阅读源码、运行它的独立测试，或在开发时单独使用。

> 如果此前另外安装过独立的 `strata-collab` 或旧版 Token 栏，升级到本整合包前建议先禁用／移除单独的协同副本，避免同一插件 id 被两个来源同时注册。旧的 Token 栏安装直接更新到本仓库 1.4.0 即可；更新后旧 `.data/usage.json` 会按原逻辑继续使用。

## 使用前请先看这些注意事项

### Token 状态栏

1. **只用 DeepSeek 云端也能用。** 顶部栏和云端用量统计不需要安装 Strata；只有本地 IQ3/IQ4 的实时速度、输入／生成进度需要本机 Strata 已在 `http://127.0.0.1:47831` 提供只读接口。没有 Strata 时，本地实时数据暂缺，云端统计不受影响。
2. **这里只统计 DSH 内的调用。** 直接在 Strata 软件或其它客户端发起的请求不会进入 Token 统计；DSH 之外的历史也不会计入。历史回填只覆盖本机已有的 DSH 会话日志。
3. **显示的是 Token 用量，不是账单金额。** 具体费用仍以模型服务商账单为准；本插件不估算价格。
4. **云端精确 usage 通常要等一步结束才到。** 进行中会显示“生成中…”，完成后才进入今日总量。本地实时速度约每 2 秒刷新一次，极短步骤可能看不到瞬时值，但 DSH 保存的真实用量仍会进入历史统计。
5. **“24h”是北京时间自然日今日。** 每天 0 点切换到新一天，不是滚动 24 小时；周／月按北京时间自然周／月计算，只在展开详情里显示总数，不画图表。
6. **模型过滤规则是名称匹配。** 当前会忽略已停用的 `Qwen3.5-9B` 和名称带 `compact`／`compaction` 的模型。其它模型是否计入，取决于 DSH 是否记录了该模型真实回报的 usage。
7. **停用不会删除历史。** 在 DSH 插件页关闭 Token 栏后，顶部栏与遥测停止，已保存的 `.data/usage.json` 保留；需要时把 `.data/` 当成本机用量历史来管理，**不要提交到 Git**。

### 本地模型协同求助（辅助模型）

1. **只在本地 Qwen4 主导时启用。** 仅精确匹配 `qwen4-35b-a3b-ud-iq4_xs` 与 `qwen4-35b-a3b-ud-iq3_xxs` 两个主模型 ID。DeepSeek 主模型或其它模型的会话不会得到协同提示、不会暴露 `request_collaboration` 工具，也不会自动调用辅助模型。它不会自动切换主模型，也不会改写你的模型设置。
2. **辅助模型调用会消耗真实 Token／额度。** 默认用 DSH 已有的 DeepSeek 账号路由 `deepseek-account / deepseek-flash`；没有可用路由、网络失败或账号额度不足时，求助会失败并记录在状态／报告中，但主模型仍可继续，不会被阻塞。默认同一会话同一时刻最多一个在途协同请求，冷却 45 秒，每轮最多 3 次真实辅助调用（可在配置调整）。
3. **使用协同会把任务内容发给辅助模型。** 请求包含压缩后的任务背景、用户文本、DSH 可见的推理片段和工具轨迹（按可用性裁剪），可能包含敏感信息。默认发往 DeepSeek 云端；如果改 `helper.transport: openai-compatible`，会直接发往你填的端点，请只使用你信任的服务。插件不读取未暴露的隐藏思维链，也没有作者方服务器代收数据。
4. **不要公开协同记录。** 每次触发都会在当前会话工作区的 `.dsh-collab/reports/` 写一份 Markdown，包含实际求助内容、辅助反馈摘要和状态；其中可能含用户文本与轨迹，**可能敏感**。`.dsh-collab/` 与 `.data/` 都已忽略；不要把这类个人记录提交到 GitHub、截图或公开分享。
5. **它不会替代主模型或保证答案正确。** 辅助模型只提供建议和关键思路，可能有错误或过时信息；本地主模型必须继续独立推导、验证和整合。自动检测是保守启发式，仍可能漏报或误报；可让主模型主动调用 `request_collaboration`，或在配置里调整阈值。
6. **不强行中止正在生成的步骤。** 自动求助后，建议通常在下一个安全步骤边界才生效；若需立刻停止当前生成，请用 DSH 的停止按钮。每条报告和状态显示反映建议是否已送达、主模型是否继续以及本轮是否结束。
7. **兼容范围有限。** 当前只在 Windows 的 DSH Desktop 0.3.0-rc.4 + 本地 Strata 环境验证过；协同依赖 DSH 的 Agent／Tool／SystemPrompt 等扩展接口，DSH 升级大版本后可能需要适配。第三方 OpenAI 兼容端点的字段／模型名需自行按其 API 配置。
8. **改配置优先用 profile 覆盖。** 默认值在 `strata-collab/config.js` 有完整中文注释；更推荐的覆盖方式是在 profile 的 `cordis.patch.yml` 用 `- id: strata-collab` 只写 `config`（本整合包内请省略 `name:` 行），例如调整 `trigger.repetitionCount` 或 `helper.model`。不要把 API 密钥写进 YAML 或仓库，兼容端点用环境变量名 `apiKeyEnv`。

## 数据、权限与隐私

- **Token 历史只写本机用量文件**：默认保存到根目录下的 `.data/usage.json`。其中只有模型名、分钟／每日聚合的 Token 数字、去重游标等统计信息，**不保存提示词、回答内容或 API 密钥**。可通过配置的 `dataFile` 或环境变量 `STRATA_TOKEN_METER_DATA_FILE` 改变位置。
- **Token 统计首次启用会做只读回填**：后台只读扫描本机 DSH 会话日志（v4 zstd），提取 `assistant/message` 里的真实 usage，合并入当前自然日／周／月的总量。它不修改原始日志。
- **协同记录写到工作区**：每次触发写 `.dsh-collab/reports/` 的 Markdown；内容可能包含任务文本、可见推理及工具轨迹摘要。这个目录仅在本机，不是 Token 用量文件的一部分。是否保留、删除或脱敏由你管理。
- **联网边界**：Token 栏读取本机 Strata 的只读接口 `http://127.0.0.1:47831`，并注册一个需 DSH 登录鉴权的只读接口 `/api/strata-token-meter/telemetry`；它不会把用量发到外部。启用协同后，辅助请求会直接发往你配置的模型服务（默认 DeepSeek 账号路由）。插件作者没有接收这些内容的服务器。
- **凭据**：仓库不包含账号、Bearer、API key 或真实 `.data`／`.dsh-collab` 内容。默认辅助模型复用 DSH 登录凭据；直连兼容端点时只通过环境变量读取密钥。
- **权限与开关**：Token 栏只需要观察 DSH 事件／流和本机 Strata 只读接口；协同会按需注册仅本地会话可见的提示片段和 `request_collaboration` 工具，注册的报告接口只暴露内存中已登记 ID 且仍需 DSH 登录鉴权。可在 DSH 插件页分别关闭两条插件行来停止对应功能。

## 常见问题

- **装了但看不到顶部栏？** 先确认整合包及 `strata-token-meter` 行已启用，并让一个模型任务真正开始运行；空闲时顶部条自动隐藏，协同会话在特定阶段例外。
- **为什么没有协同状态／`request_collaboration`？** 协同只认两个本地 Qwen4 模型 ID。DeepSeek 主模型、其它模型或没有实际本地步骤时不会激活；确认 `/qwen4-35b-a3b-ud-iq4_xs` 或 `/qwen4-35b-a3b-ud-iq3_xxs` 是当前主模型。
- **提示“协同调用失败”？** 检查 DSH 的 DeepSeek 账号是否登录、默认路由 `deepseek-account / deepseek-flash` 是否可用、网络和额度；或配置自己的 OpenAI 兼容端点。失败不会改主模型回答，也不会自动重试同一个请求。
- **为什么今日数字和昨天不一样？** “24h”标签对应北京时间今天 00:00–24:00，每天 0 点自然切到新一天，不是滚动窗口；周／月总量只在展开详情里显示。
- **为什么没有本地速度或“生成中…”很久？** 本地实时值需要 Strata 在 `127.0.0.1:47831` 运行并加载 IQ3/IQ4；云端要等 provider 在步骤结束回报 usage 后才有精确总量。
- **费用和报告会不会自动清理？** 费用由你的 DeepSeek 账号或兼容端点服务商结算。报告旧文件会保留，由你决定是否清理；Token 用量文件只保留当前周期所需的聚合。

## 开发与验证

在 DSH 内置的 Node 运行时中执行，不需要另装 Node、没有安装或构建步骤。如果你手工运行测试，请从仓库根目录执行：

```sh
node tests/telemetry.test.mjs
node strata-collab/tests/core.test.mjs
node strata-collab/tests/engine.test.mjs
```

- Token 栏测试：`tests/telemetry.test.mjs`，共 **6** 项，覆盖旧模型过滤、云端／本地分组、北京时间日／周／月切换、旧存储迁移和只读日志回填。
- 协同测试：`strata-collab/tests/` 共 **23** 项（10 项纯函数／辅助流 + 13 项引擎集成），覆盖模型白名单、自动阈值、五段 prompt、辅助调用、报告交付、切到 DeepSeek 时的延迟停用与会话隔离等。
- 这些测试使用 fake clock／fake DSH 上下文，不向真实模型服务发请求。**本次公开前检查：Token 6/6、协同 23/23 通过。** 更完整的实现、数据口径和边界见 [Token 栏 DETAIL](docs/DETAIL.md) 与 [协同 DETAIL](strata-collab/docs/DETAIL.md)。

## 仓库结构

```text
.
├─ index.js / client.js / telemetry.js / models.js   # Token 状态栏（根目录）
├─ cordis.patch.yml                                 # 注册 Token 状态栏 + 协同两条插件行
├─ docs/DETAIL.md                                   # Token 栏技术说明
├─ assets/screenshots/                              # 三张演示截图
├─ screenshots.json                                 # 市场详情使用的截图清单
├─ strata-collab/                                   # 本地模型协同求助（随包分发，无需另装）
│  ├─ index.js / engine.js / helper.js / prompt.js
│  └─ README.md / config.js / docs/DETAIL.md / tests/
└─ tests/telemetry.test.mjs                         # Token 栏测试
```

## English summary

`strata-token-meter` is a combined DSH community plugin release (v1.4.0) that ships a top-bar token meter (v1.3.0) together with local-model collaboration (v1.4.0). The token meter shows real DeepSeek cloud and local Strata IQ3/IQ4 speeds and usage, with separate cloud/local day totals and a click-to-open chart and period totals. When one of the two supported local Qwen4 models is the primary model, the collaboration host can ask a DeepSeek helper (DSH route `deepseek-account / deepseek-flash`, or a configured OpenAI-compatible endpoint) for targeted suggestions on stalls or by explicit `request_collaboration`; it saves a local Markdown record per trigger. DeepSeek-led sessions never trigger collaboration. Helper calls may consume real tokens and send compressed task context to the configured model provider; records under `.dsh-collab/reports/` may contain sensitive task text and must not be committed. Tested on Windows DSH Desktop 0.3.0-rc.4. MIT licensed.

## License

[MIT](LICENSE) © 2026 Destoryer-001
