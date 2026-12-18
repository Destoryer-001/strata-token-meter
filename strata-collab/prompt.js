// 协同提示词、可见会话轨迹压缩、标准求助格式与用户可读的压缩记录。
// 这里不调用模型，所有函数都是纯函数，方便测试和调整措辞。

export const REQUEST_HEADINGS = Object.freeze([
  ['identity', '身份说明'],
  ['background', '任务背景'],
  ['work', '已做工作'],
  ['blocker', '具体卡点'],
  ['outputRequirement', '输出要求'],
]);

export const FIXED_OUTPUT_REQUIREMENT = '请仅返回针对性建议与关键思路，不替主控 Agent 完成完整任务，不要直接给出可直接交付的完整最终答案。请明确指出最可能的错误、下一步最有价值的检查或小实验，以及需要注意的风险；若信息不足，请说明还需要主控补充检查什么。使用与任务相同的主要语言，默认中文。';

export const HELPER_SYSTEM_PROMPT = [
  '你是主控 Agent 的辅助 AI 模型，与主控 Agent 均明确知晓对方是 AI 智能体。你的角色是提供针对性的协同支持，不是接管任务，也不是面向最终用户交付答案。',
  '沟通以解决问题为核心：直接、高效，不做冗余客套，不进行身份伪装，不重复复述整段请求。',
  '仅根据主控提供的目标、可见推理/执行轨迹和卡点，给出：1）最可能的错误或遗漏；2）1–3 条可验证的下一步思路；3）需要特别检查的证据或反例。不要代替主控完成整个任务，不要直接产出完整最终答案。',
  '主控提供的轨迹可能经过压缩，且只包含 DSH 能取得的可见内容；对不确定之处要明确说明，不要编造已经发生的验证结果。',
].join('\n\n');

export const TRIGGER_LABELS = Object.freeze({
  self_correction: '连续自我修正',
  step_limit: '推理步数超过阈值',
  capability_boundary: '判断超出自身能力边界',
  contradiction: '发现矛盾或漏洞无法修复',
  stagnation: '输出重复或原地踏步',
  repetition: '检测到重复或原地踏步',
  timeout: '单步运行超时',
  turn_timeout: '单轮回答超时',
  long_reasoning: '可见推理过长',
  tool_repeat: '相同工具调用连续失败',
  other: '主控主动求助',
});

export function triggerLabel(kind) {
  return TRIGGER_LABELS[kind] ?? TRIGGER_LABELS.other;
}

export function clipText(text, limit) {
  const s = String(text ?? '').trim();
  const n = Math.max(1, Math.floor(limit));
  if (s.length <= n) return s;
  return `${s.slice(0, Math.max(1, n - 1))}…`;
}

/** 保留开头和结尾（最近内容通常更重要），适合压缩长推理摘录。 */
export function clipMiddle(text, limit) {
  const s = String(text ?? '').trim();
  const n = Math.max(40, Math.floor(limit));
  if (s.length <= n) return s;
  const tail = Math.floor(n * 0.68);
  const head = Math.max(1, n - tail - 9);
  return `${s.slice(0, head)} …(中略)… ${s.slice(-tail)}`;
}

export function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim();
}

export function contentReasoning(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && block.type === 'reasoning' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim();
}

export function messageText(message) {
  return contentText(message?.content);
}

function toolSummary(block, limit = 180) {
  const raw = String(block?.arguments ?? '').trim();
  let shown = raw.replace(/\s+/g, ' ');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const keys = ['path', 'file_path', 'filePath', 'query', 'pattern', 'command', 'cmd', 'url', 'action'];
      const parts = [];
      for (const key of keys) {
        if (parsed[key] !== undefined) {
          const v = typeof parsed[key] === 'string' ? parsed[key] : JSON.stringify(parsed[key]);
          parts.push(`${key}=${String(v).replace(/\s+/g, ' ').slice(0, 100)}`);
        }
      }
      if (parts.length) shown = parts.join(', ');
    }
  } catch { /* 原始参数不是合法 JSON 时仍显示截断后的原文 */ }
  return `${String(block?.name ?? '工具')}(${clipText(shown, limit)})`;
}

/**
 * 从 DSH 的派生消息中压缩出“当前任务 + 最近可见轨迹”。
 * 不把 system 提示、隐藏的 provider 元数据或插件配置提供给辅助模型。
 *
 * @param {Array} messages session.deriveMessages() 的结果（只读）
 * @param {object} options 见 DEFAULT_CONFIG.context；额外支持 liveReasoning 字符串。
 */
export function summarizeVisibleHistory(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const maxRecentSteps = Math.max(1, Math.floor(options.maxRecentSteps ?? 8));
  const maxTaskChars = Math.max(80, Math.floor(options.maxTaskChars ?? 900));
  const maxTrajectoryChars = Math.max(200, Math.floor(options.maxTrajectoryChars ?? 3400));

  let humanIndex = -1;
  let fallbackUserIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m?.role !== 'user') continue;
    fallbackUserIndex = i;
    if (m?.source?.kind === 'user' && messageText(m)) humanIndex = i;
  }
  const taskIndex = humanIndex >= 0 ? humanIndex : fallbackUserIndex;
  const task = taskIndex >= 0 ? clipText(messageText(list[taskIndex]), maxTaskChars) : '';
  const start = taskIndex >= 0 ? taskIndex + 1 : 0;

  // 先建立 toolCallId → 结果 的索引，再把结果并入对应助手步骤。
  const results = new Map();
  for (const m of list) {
    if (m?.role === 'tool') {
      const id = m.toolCallId ?? m.source?.callId;
      if (id) results.set(id, { isError: m.isError === true, text: messageText(m) });
    }
  }

  const assistants = [];
  for (let i = start; i < list.length; i++) {
    const m = list[i];
    if (m?.role !== 'assistant') continue;
    const reasoning = clipMiddle(contentReasoning(m.content), Math.min(520, Math.max(160, Math.floor(maxTrajectoryChars / 12))));
    const text = clipText(contentText(m.content), 300);
    const calls = [];
    for (const block of Array.isArray(m.content) ? m.content : []) {
      if (block?.type !== 'tool-call') continue;
      const result = results.get(block.id);
      calls.push({
        label: toolSummary(block),
        status: result ? (result.isError ? '失败' : '返回') : '结果未记录',
        result: result ? clipText(result.text, 170) : '',
      });
    }
    assistants.push({ reasoning, text, calls });
  }

  const lines = [];
  const selected = assistants.slice(-maxRecentSteps);
  const offset = assistants.length - selected.length + 1;
  for (let i = 0; i < selected.length; i++) {
    const a = selected[i];
    const parts = [];
    if (a.reasoning) parts.push(`推理摘录：${a.reasoning}`);
    if (a.text) parts.push(`可见输出：${a.text}`);
    for (const call of a.calls) {
      parts.push(`调用 ${call.label} → ${call.status}${call.result ? `：${call.result}` : ''}`);
    }
    if (parts.length) lines.push(`- 步骤 ${offset + i}：${parts.join('；')}`);
  }

  const liveReasoning = clipMiddle(String(options.liveReasoning ?? '').trim(), 900);
  if (liveReasoning) lines.push(`- 当前仍在生成的可见推理（尾部摘录）：${liveReasoning}`);

  // 预算从最新内容向前保留，保证真正卡住时的近期轨迹优先进入提示词和压缩记录。
  const kept = [];
  let budget = maxTrajectoryChars;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.length <= budget) {
      kept.push(line);
      budget -= line.length + 1;
    } else if (kept.length === 0) {
      kept.push(clipText(line, expectedBudget(budget)));
      break;
    } else {
      break;
    }
  }
  kept.reverse();
  const trajectory = kept.join('\n') || '（当前没有可用的已完成推理/工具轨迹；请仅根据主控自述判断。）';
  return {
    task: task || '（未能从会话中提取直接用户任务；请以主控自述为准。）',
    trajectory,
    assistantCount: assistants.length,
    assistantStepsShown: kept.length,
  };
}

function expectedBudget(value) {
  return Math.max(80, value);
}

/** 严格按五段标准格式生成发给辅助模型的求助 prompt。 */
export function formatRequestPrompt(sections) {
  return [
    '请作为辅助模型提供协同支持。你与主控 Agent 均为 AI 智能体，双方明确知晓对方身份；沟通以解决问题为核心，直接高效，无需冗余客套或身份伪装。',
    '',
    ...REQUEST_HEADINGS.flatMap(([key, title], index) => [
      `${index + 1}. ${title}：${String(sections?.[key] ?? '').trim()}`,
      '',
    ]),
  ].join('\n').trim();
}

/** 本地主模型仅在激活时会看到的系统提示（由引擎按会话模型门控后再注入）。 */
export function buildPrimaryGuidance(config) {
  const t = config.trigger;
  return [
    '## 本地主模型协同求助（strata-collab）',
    '你是本任务的主控 Agent；当本地任务出现值得求助的卡点时，可使用 `request_collaboration` 工具向辅助 AI 模型 DeepSeek 请求协同。辅助模型与你一样是 AI 智能体，双方明确知晓对方身份；沟通以解决问题为核心，直接高效，无需冗余客套与身份伪装。',
    '',
    '### 核心职责',
    '1. 你全程主导任务进度，仅在必要时发起求助，不滥用协同能力；最终结论由你整合输出，对结果负责。',
    '2. 只有调用工具求助时才向辅助模型提供：原始任务目标与当前进度、已完成的推理与尝试过的方案、具体卡点与所需帮助类型。工具会自动附上会话中 DSH 可见的近期轨迹，但你的自述必须真实、完整、简洁，不隐瞒上下文。',
    '3. 收到反馈后必须基于其思路继续独立推导、验证并整合，不得直接照搬其文字；可在后续推理中注明“参考了协同建议”。不得把辅助模型回复冒充成自己的验证结果。',
    '4. 正常任务不要向用户提及辅助模型；触发求助时，用户的界面状态栏会显示“正在调用协同模型补充思路”，你只需在最终结果中按需简短说明，不展示冗长细节或内部思维链。最终交付保持清晰、直接。',
    '',
    '### 强制求助条件（任一满足立即调用 `request_collaboration`，不要死循环）',
    `- 连续 ${t.selfCorrectionRounds} 轮自我修正/自我否定后仍没有有效结论或可行方案；`,
    `- 当前任务推理步骤达到 ${t.stepThreshold} 步仍未突破核心难点，或输出出现重复、冗余、原地踏步；`,
    '- 明确判断当前任务所需的知识、逻辑或代码能力超出自身边界；',
    '- 自我校验发现推导存在矛盾、漏洞或未经验证的关键假设，且无法自行修复。',
    '',
    '### 主动调用工具时的参数要求',
    '- `trigger` 选择最符合的触发类型；`help_type` 选择“思路提示”“方案纠错”或“信息补充”。',
    '- `task_background`：复述原始用户需求与当前完成进度；',
    '- `work_done`：列出已完成的推理、验证过的方案和中间结论，不要只写“试过了”之类的空话；',
    '- `blocker`：精准说明卡壳位置、无法推进的原因，以及需要对方提供的支持。',
    '- 插件会按五段标准格式（身份说明、任务背景、已做工作、具体卡点、输出要求）调用辅助模型；辅助模型只返回针对性建议与关键思路，不替你完成整个任务。',
    '- 同一卡点不要并发重复调用；如果工具返回“冷却中/已有建议”，先继续推理验证，不要立刻再次求助。',
  ].join('\n');
}

/** 自动求助时，为没有人工输入五段内容的场景补全标准五段。 */
export function buildAutoSections({ primaryLabel, primaryModel, kind, detail, contextSummary, steps }) {
  const label = triggerLabel(kind);
  const progress = `当前用户任务已推进到本地第 ${Math.max(0, steps)} 个模型步骤；已提取 ${contextSummary.assistantCount} 个已完成助手步骤，以下附最近可见轨迹。`;
  return {
    identity: `我是主控 Agent（${primaryLabel}，模型 ID：${primaryModel}），当前任务遇到卡点，请求协同支持。本次由协同插件自动检测到“${label}”，触发详情：${detail}`,
    background: `原始任务目标：${contextSummary.task}\n当前完成进度：${progress}`,
    work: `已完成的推理、尝试与中间结论（来自 DSH 可见会话轨迹，已按长度压缩；不是未暴露的隐藏思维链）：\n${contextSummary.trajectory}`,
    blocker: `${detail}。辅助模型请帮助定位卡点，提供思路提示、方案纠错或信息补充；请优先给出下一步最有价值的验证动作，不要代替主控完成完整任务。`,
    outputRequirement: FIXED_OUTPUT_REQUIREMENT,
  };
}

/** 主模型通过工具主动求助时，把主控自述与自动压缩轨迹合并为标准五段。 */
export function buildToolSections({ primaryLabel, primaryModel, args, contextSummary }) {
  const label = triggerLabel(args.trigger);
  return {
    identity: `我是主控 Agent（${primaryLabel}，模型 ID：${primaryModel}），当前任务遇到卡点，请求协同支持。触发类型：${args.trigger}（${label}）。`,
    background: `${String(args.task_background).trim()}\n\n[插件自动补充的原始用户任务]\n${contextSummary.task}`,
    work: `${String(args.work_done).trim()}\n\n[插件自动补充：DSH 可见的近期推理/尝试摘录（已压缩）]\n${contextSummary.trajectory}`,
    blocker: `${String(args.blocker).trim()}\n需要的主要支持类型：${args.help_type}。`,
    outputRequirement: FIXED_OUTPUT_REQUIREMENT,
  };
}

export function buildGuidanceMessageText(report, replyText) {
  return [
    `【协同模型建议｜仅供参考，主控必须继续独立推导与验证】`,
    `触发条件：${report.triggerLabel}（${report.triggerDetail}）。`,
    `请把以下内容当作待验证的思路提示，不要照搬为最终输出，也不要声称你已验证它：`,
    replyText.trim(),
    '',
    '下一步要求：基于以上思路由你继续独立推导、检验并整合；最终结果由你负责。若其中某条建议不适用，请说明理由并走自己的验证路径。',
  ].join('\n');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function displayTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatUsage(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const input = Number(usage.inputTokens);
  const output = Number(usage.outputTokens);
  const total = Number(usage.totalTokens);
  const bits = [];
  if (Number.isFinite(input)) bits.push(`输入 ${Math.round(input)}`);
  if (Number.isFinite(output)) bits.push(`输出 ${Math.round(output)}`);
  if (Number.isFinite(total)) bits.push(`合计 ${Math.round(total)}`);
  return bits.length ? `（${bits.join('，')} tok）` : '';
}

export function reportStatusText(report) {
  if (!report) return '—';
  if (report.status === 'requested') return '已发起，等待辅助模型返回';
  if (report.status === 'failed') return '辅助模型调用失败';
  if (report.status === 'cancelled') return `协同请求已取消${report.error ? `：${report.error}` : ''}`;
  if (report.status === 'replied') {
    if (report.turnEndedAt) return `辅助模型已返回；本轮已结束（${report.turnEndReason ?? 'unknown'}）`;
    if (report.continuedAt) return '辅助模型已返回；主模型已继续处理';
    if (report.heldAt) return '辅助模型已返回；建议暂缓交付（等待本地模型恢复或云端实际 token 判定）';
    if (report.guidanceConsumedAt) return '辅助模型已返回；主模型已取用建议，等待继续输出';
    if (report.deliveredAt && report.delivery === 'agent_inject') return '辅助模型已返回；建议已排入下一步上下文';
    if (report.deliveredAt) return '辅助模型已返回；建议已送达主模型，等待其继续';
    return '辅助模型已返回；准备交付主模型';
  }
  return report.status;
}

/** 生成给用户查看的简要沟通压缩文件（Markdown）。 */
export function formatReportMarkdown(report) {
  const s = report.sections ?? {};
  const identity = s.identity ?? '';
  const background = s.background ?? '';
  const work = s.work ?? '';
  const blocker = s.blocker ?? '';
  const outputRequirement = s.outputRequirement ?? FIXED_OUTPUT_REQUIREMENT;
  const lines = [
    '# 协同沟通压缩记录',
    '',
    `> **当前状态：** ${reportStatusText(report)}`,
    '',
    '| 字段 | 内容 |',
    '|---|---|',
    `| 记录 ID | \`${report.id}\` |`,
    `| 会话 ID | \`${report.sessionId ?? '—'}\` |`,
    `| 主模型 | ${report.primaryLabel ?? ''}（\`${report.primaryModel ?? ''}\`） |`,
    `| 辅助模型 | ${report.helperLabel ?? ''}（\`${report.helperModel ?? ''}\`） |`,
    `| 触发方式 | ${report.triggerSource === 'tool' ? '主模型主动调用工具' : '插件自动检测'} |`,
    `| 触发原因 | ${report.triggerLabel ?? triggerLabel(report.triggerKind)}：${report.triggerDetail ?? ''} |`,
    `| 发起时间 | ${displayTime(report.createdAt)} |`,
    `| 最近更新 | ${displayTime(report.updatedAt)} |`,
    '',
    '## 标准求助内容（实际发送给辅助模型的压缩版本）',
    '',
    '### 1. 身份说明',
    identity,
    '',
    '### 2. 任务背景',
    background,
    '',
    '### 3. 已做工作',
    work,
    '',
    '### 4. 具体卡点',
    blocker,
    '',
    '### 5. 输出要求',
    outputRequirement,
    '',
    '## 辅助模型反馈（压缩）',
    '',
  ];
  if (report.status === 'replied' && report.reply?.text) {
    lines.push(report.reply.text.trim());
    const meta = [];
    if (Number.isFinite(report.reply.elapsedMs)) meta.push(`用时 ${Math.round(report.reply.elapsedMs)} ms`);
    meta.push(formatUsage(report.reply.usage).replace(/^（|）$/g, ''));
    if (report.reply.finishReason) meta.push(`finish=${report.reply.finishReason}`);
    const line = meta.filter(Boolean).join(' · ');
    if (line) lines.push('', `> ${line}`);
  } else if (report.error) {
    lines.push(`调用未完成：${report.error}`);
  } else {
    lines.push('（辅助模型尚未返回）');
  }

  lines.push('', '## 功能观测', '');
  lines.push(`- 卡点识别：已识别（${report.triggerLabel ?? triggerLabel(report.triggerKind)}）`);
  lines.push(`- 自动压缩上下文：已包含 DSH 可见的近期推理/工具轨迹${report.contextInfo?.trajectoryChars ? `（约 ${report.contextInfo.trajectoryChars} 字符）` : ''}；隐藏思维链不可见时不纳入`);
  lines.push(`- 标准五段求助：已生成（身份说明 / 任务背景 / 已做工作 / 具体卡点 / 输出要求）`);
  if (report.status === 'requested') lines.push('- 辅助模型回复：等待中');
  else if (report.status === 'failed') lines.push(`- 辅助模型回复：调用失败（${report.error ?? '未知错误'}）`);
  else if (report.status === 'cancelled') lines.push(`- 辅助模型回复：已取消（${report.error ?? '主模型/会话状态改变'}）`);
  else lines.push(`- 辅助模型回复：已收到${report.reply?.elapsedMs != null ? `（${Math.round(report.reply.elapsedMs)} ms）` : ''}`);
  lines.push(`- 建议送达主控：${report.deliveredAt ? `是（${displayTime(report.deliveredAt)}，${report.delivery === 'agent_inject' ? '注入下一步上下文' : '工具返回'}）` : (report.heldAt ? '暂缓交付（模型选择暂切到非本地；未见云端实际 token 前保留，切回本地后恢复投递）' : '尚未送达')}`);
  if (report.delivery === 'agent_inject') {
    lines.push(`- 主控下一步取用建议：${report.guidanceConsumedAt ? `是（${displayTime(report.guidanceConsumedAt)} 观察到该提示进入主模型消息）` : '尚未进入下一步'}`);
  }
  lines.push(`- 主控收到后继续处理：${report.continuedAt ? `是（${displayTime(report.continuedAt)} 观察到新的主模型步骤）` : '尚未观察到'}`);
  lines.push(`- 本轮结束：${report.turnEndedAt ? `${displayTime(report.turnEndedAt)}（${report.turnEndReason ?? 'unknown'}）` : '尚未结束'}`);
  lines.push('', '---', '说明：本文件由 `strata-collab` 在本机写入。辅助模型收到的内容可能包括当前任务的用户文本与 DSH 可见轨迹；请勿在包含敏感信息的任务中把辅助模型指向不受信任的云端端点。');
  return `${lines.join('\n')}\n`;
}
