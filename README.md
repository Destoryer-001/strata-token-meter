# strata-token-meter · DSH 顶部 Token 状态栏

一个独立的 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 社区插件：在 DSH 顶部显示半透明的实时 Token 胶囊，点击后再展开用量详情和图表。

- **当前版本**：1.3.0
- **许可证**：MIT
- **支持模型**：DeepSeek 云端；本地 Strata 的 Qwen4 UD-IQ3_XXS / UD-IQ4_XS
- **已验证环境**：Windows 上的 DSH Desktop **0.3.0-rc.4**

> 本仓库只发布 `strata-token-meter` 这一个插件。它只负责观察和展示，**不会启动 Strata、不会切换模型，也不会修改 DSH 或 Strata 的配置**。

## 功能

- **顶部实时胶囊**：模型任务运行时，显示当前模型、输出／输入 tok/s、本次 Token，以及今日云端与本地用量；没有任务时自动隐藏（另装兼容的协同插件时，可能保留协同状态）。
- **点击才展开详情**：按模型列出输入（含缓存）、输出、Token 消耗和平均输出速度，并显示今日 24 小时柱状图。详见 [技术说明](docs/DETAIL.md)。
- **云端／本地分开统计**：今日总量分别显示云端与本地，不再混成一个数字。
- **北京时间自然周期**：今日按北京时间 00:00–24:00 统计；展开详情还显示本周总量（周一 00:00 起）和本月总量（每月 1 日 00:00 起），周／月只显示数字，不画图表。顶部胶囊里的“24h”是沿用旧版标签，实际表示**北京时间自然日今日**。
- **只把真实数据入账**：本地实时速度来自 Strata 的实时遥测；云端速度基于 DSH 收到的流式 chunk 和服务商实际回报的 usage。云端在步骤结束前只显示“生成中…”，不按字符数估算 Token。
- **可选协同状态**：如果另外安装了兼容的 `strata-collab`，同一个胶囊可合并显示协同状态；不安装它时，Token 栏保持原有行为。本仓库不包含该协同插件。

## 安装

### 从 DSH 插件市场安装（收录后）

在 DSH 的插件市场中搜索 `strata-token-meter`，打开插件详情即可安装并启用。市场条目由社区目录定时收录；收录之前请使用下面的 GitHub 或本地方式。

### 从 GitHub 安装

在 DSH 插件页使用 GitHub 仓库地址：

```text
https://github.com/Destoryer-001/strata-token-meter
```

使用 `dsh` 命令行的 profile 也可以直接添加 GitHub 源（把 `<profile>` 换成自己的 profile，例如 `web`）：

```sh
dsh plugin --profile <profile> add github:Destoryer-001/strata-token-meter
```

### 本地安装（开发者）

1. 下载或克隆本仓库。
2. 打开 DSH →「插件」→ 添加本地插件，选择本目录。
3. 确认插件列表里 `strata-token-meter` / **Strata Token 实时状态栏**处于启用状态。

无需 `npm install`、无需构建，也没有 npm 运行时依赖。需要 DSH 0.3.0-rc.4 同等接口；其它版本未验证。

## 使用前请先看这些注意事项

1. **只用 DeepSeek 云端也能用。** 顶部栏和云端用量统计不需要安装 Strata；只有本地 IQ3/IQ4 的实时速度、输入／生成进度需要本机 Strata 已在 `http://127.0.0.1:47831` 提供只读接口。没有 Strata 时，本地实时数据暂缺，云端统计不受影响。
2. **这里只统计 DSH 内的调用。** 直接在 Strata 软件或其它客户端发起的请求不会进入本插件统计；DSH 之外的历史也不会计入。历史月度回填只覆盖本机已有的 DSH 会话日志。
3. **显示的是 Token 用量，不是账单金额。** 具体费用仍以模型服务商账单为准；本插件不估算价格。
4. **云端精确 usage 通常要等一步结束才到。** 进行中会显示“生成中…”，完成后才进入今日总量。本地实时速度约每 2 秒刷新一次，极短步骤可能看不到瞬时值，但 DSH 保存的真实用量仍会进入历史统计。
5. **兼容范围有限。** 当前只在 Windows 的 DSH Desktop 0.3.0-rc.4 + 本地 Strata 环境验证过。插件使用 DSH 的 Host／Client 扩展接口，DSH 升级大版本后可能需要适配；升级 DSH 前建议先确认插件仍能加载。
6. **模型过滤规则是名称匹配。** 当前会忽略已停用的 `Qwen3.5-9B` 和名称带 `compact`／`compaction` 的模型。其它模型是否计入，取决于 DSH 是否记录了该模型真实回报的 usage。
7. **不要公开或提交 `.data/`。** 它保存的是你自己的本地用量历史，已在 `.gitignore` 中忽略。迁移电脑时无需复制它；新电脑会按自己的 DSH 日志重新回填。
8. **停用不会删除历史。** 在 DSH 插件页关闭本插件后，顶部栏与遥测停止，已保存的 `.data/usage.json` 保留，方便下次打开后继续使用。

## 数据、权限与隐私

- **只写本机用量文件**：默认保存到本插件目录下的 `.data/usage.json`。其中只有模型名、分钟／每日聚合的 Token 数字、去重游标等统计信息，**不保存提示词、回答内容或 API 密钥**。可通过插件配置的 `dataFile`，或环境变量 `STRATA_TOKEN_METER_DATA_FILE` 改变位置。
- **首次启用会做一次只读回填**：后台只读扫描本机 DSH 会话日志（v4 zstd），提取 `assistant/message` 里的真实 usage，合并入当前自然日／周／月的总量。它不修改原始日志。
- **只连接本机服务**：读取本机 Strata 提供的只读接口 `http://127.0.0.1:47831`；另在 DSH 内注册一个需要登录鉴权的只读接口 `/api/strata-token-meter/telemetry`，供自己的前端胶囊读取统计。不会向作者或第三方服务器上传数据。
- **可关闭的能力**：插件配置支持 `dataFile`、`sessionsRoot`、`enableMonitor: false`、`enableBackfill: false` 等选项；在 DSH 插件页停用即可停止监听。更细的接口和权限边界见 [docs/DETAIL.md](docs/DETAIL.md)。

## 常见问题

- **装了但看不到顶部栏？** 先确认它已在「插件」页启用，并让一个模型任务真正开始运行；空闲时只保留结束后的详情状态，重启后需要新的模型调用才会重新出现。
- **为什么今日数字和昨天不一样？** 「24h」标签对应的是北京时间今天 00:00–24:00，每天 0 点自然切到新一天；不是滚动窗口。周／月总量只在展开详情里显示，也是按北京时间自然周期计算。
- **为什么没有本地速度？** 先确认 Strata 正在运行，且本机 `127.0.0.1:47831` 提供 IQ3/IQ4 的 `/api/native` 与 `/api/events`；只用云端模型时本来就不会有本地实时值。
- **为什么云端一开始显示“生成中…”？** 服务商通常在一个步骤结束后才回报精确 usage；收到回报后才会显示真实速度并计入历史总量。

## 开发与验证

在 DSH 内置的 Node 运行时中执行，不需要另外安装 Node、没有安装或构建步骤。若想在仓库目录手工抽查测试，可用 DSH 自带的 Node 可执行文件（本次使用 v24.22.3）运行：

```sh
node tests/telemetry.test.mjs
```

当前仓库的 `tests/telemetry.test.mjs` 共 6 项测试，覆盖旧模型过滤、云端／本地分组、北京时间日／周／月切换、旧存储迁移和只读日志回填。公开前的本次检查为 **6/6 通过**。更完整的实现和真实数据口径见 [docs/DETAIL.md](docs/DETAIL.md)。

## English summary

`strata-token-meter` is an independent DSH plugin that adds a translucent top-bar token meter and a click-to-open usage chart for DeepSeek cloud models and local Strata Qwen4 IQ3/IQ4 models. It shows cloud and local day totals separately using Beijing calendar boundaries, keeps week/month totals in the detail panel, and works for cloud-only users without Strata. It stores only aggregated token counters locally and never sends prompts or credentials anywhere. Verified on DSH Desktop 0.3.0-rc.4 on Windows. MIT licensed.

## License

[MIT](LICENSE) © 2026 Destoryer-001
