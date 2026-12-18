// 所有可调参数都在这里。没有依赖、没有构建步骤；改完后在 DSH 插件页关闭/打开本插件，
// 或让 DSH 重新加载 profile，即可生效。
//
// 也可以在 DSH profile 的 cordis.patch.yml 里按 id 覆盖这里的默认值（整合包内省略 name），例如：
// - id: strata-collab
//   config:
//     helper:
//       transport: openai-compatible
//       baseURL: http://127.0.0.1:1234/v1
//       model: deepseek-v4.1-flash
//       displayName: DeepSeek-V4.1-Flash

import { DEFAULT_TARGET_MODELS, normalizeModelId } from './models.js';

/**
 * 触发默认值说明：
 * - stepThreshold=36：同一任务内本地模型达到第 36 个 DSH 模型步骤时求助（从 36 起算）。
 * - reasoningTimeoutMs=300000：单个模型步骤从**首个可见 token** 起持续 5 分钟没有结束就求助。
 *   模型加载、上下文预填充、等待首 token 的时间不计入，避免尚未开始推理就被当成卡住。
 * - turnTimeoutMs=5400000：同一轮回答从开始持续 90 分钟仍未结束就求助；只在内部计时，不在界面实时显示计时器。
 * - longReasoningChars=32000：一轮可见推理超过约 3.2 万字符就求助；这是按本机历史会话中
 *   IQ3/IQ4 常见推理长度校准的保守值，可按你的速度和 token 预算调低或调高。
 * - selfCorrectionRounds=16：可见推理中出现 16 段自我否定/修正信号且没有新的成功工具进展。
 * - repetitionCount=6：模型自身叙述中同一段约 40 字内容重复 6 次（忽略引号/代码里的引用原文），
 *   判定重复或原地踏步。
 * - stagnantToolRepeats=3：相同工具调用连续失败 3 次，单独作为工具重试卡壳的阈值（未改）。
 * - cooldownMs=45000：同一会话两次真正发起辅助模型调用之间至少间隔 45 秒。
 * 这些是“自动触发”的兜底；主模型也可主动调用 request_collaboration 工具。
 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  // 只识别这两个本地模型；不要把 DeepSeek 或其他模型加进来。
  targetModels: DEFAULT_TARGET_MODELS,
  helper: {
    // 'dsh'：使用 DSH 已配置的模型路由（默认复用 deepseek-account / deepseek-flash）。
    // 'openai-compatible'：直接调用 OpenAI 格式的 /chat/completions 接口（适合本地或自建网关）。
    transport: 'dsh',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    displayName: 'DeepSeek-V4.1-Flash',
    baseURL: '',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    maxTokensField: 'max_tokens',
    reasoningEffort: '',
    maxTokens: 1800,
    temperature: 0.2,
    timeoutMs: 120000,
  },
  trigger: {
    auto: true,
    stepThreshold: 36,
    reasoningTimeoutMs: 300000,
    turnTimeoutMs: 5400000,
    longReasoningChars: 32000,
    selfCorrectionRounds: 16,
    repetitionCount: 6,
    stagnantToolRepeats: 3,
    cooldownMs: 45000,
    maxCallsPerTurn: 3,
  },
  context: {
    maxTaskChars: 900,
    maxWorkChars: 1800,
    maxBlockerChars: 900,
    maxTrajectoryChars: 3400,
    maxRecentSteps: 8,
    maxHelperReplyChars: 5000,
  },
  report: {
    // 相对于当前会话工作目录；每个触发一个独立的 Markdown 文件。
    directory: '.dsh-collab/reports',
    // 非空时覆盖 directory（主要给测试或集中存放使用）。
    root: '',
  },
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneDefaults(value) {
  if (Array.isArray(value)) return value.slice();
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cloneDefaults(v)]));
  return value;
}

function merge(base, override) {
  if (!isObject(override)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    out[key] = isObject(base[key]) && isObject(value) ? merge(base[key], value) : value;
  }
  return out;
}

function finite(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function integerAtLeast(value, fallback, minimum) {
  return Math.max(minimum, Math.floor(finite(value, fallback)));
}

function positive(value, fallback) {
  const n = finite(value, fallback);
  return n > 0 ? n : fallback;
}

/** 将用户配置与默认值安全合并，并做基本边界校验，避免一个错字让插件崩溃。 */
export function resolveConfig(raw = {}) {
  const c = merge(cloneDefaults(DEFAULT_CONFIG), raw);
  c.enabled = c.enabled !== false;

  const configuredTargets = Array.isArray(raw?.targetModels)
    ? raw.targetModels
    : (Array.isArray(c.targetModels) ? c.targetModels : []);
  c.targetModels = [...new Set(configuredTargets.map(normalizeModelId).filter(Boolean))];
  if (c.targetModels.length === 0) c.targetModels = [...DEFAULT_TARGET_MODELS];

  const h = c.helper;
  h.transport = h.transport === 'openai-compatible' ? 'openai-compatible' : 'dsh';
  h.provider = String(h.provider ?? '').trim() || DEFAULT_CONFIG.helper.provider;
  h.model = String(h.model ?? '').trim() || DEFAULT_CONFIG.helper.model;
  h.displayName = String(h.displayName ?? '').trim() || DEFAULT_CONFIG.helper.displayName;
  h.baseURL = String(h.baseURL ?? '').trim();
  h.apiKeyEnv = String(h.apiKeyEnv ?? '').trim();
  h.maxTokensField = h.maxTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
  h.reasoningEffort = String(h.reasoningEffort ?? '').trim();
  h.maxTokens = integerAtLeast(h.maxTokens, DEFAULT_CONFIG.helper.maxTokens, 64);
  h.temperature = Math.min(2, Math.max(0, finite(h.temperature, DEFAULT_CONFIG.helper.temperature)));
  h.timeoutMs = positive(h.timeoutMs, DEFAULT_CONFIG.helper.timeoutMs);

  const t = c.trigger;
  t.auto = t.auto !== false;
  t.stepThreshold = integerAtLeast(t.stepThreshold, DEFAULT_CONFIG.trigger.stepThreshold, 1);
  t.reasoningTimeoutMs = positive(t.reasoningTimeoutMs, DEFAULT_CONFIG.trigger.reasoningTimeoutMs);
  t.turnTimeoutMs = positive(t.turnTimeoutMs, DEFAULT_CONFIG.trigger.turnTimeoutMs);
  t.longReasoningChars = integerAtLeast(t.longReasoningChars, DEFAULT_CONFIG.trigger.longReasoningChars, 100);
  t.selfCorrectionRounds = integerAtLeast(t.selfCorrectionRounds, DEFAULT_CONFIG.trigger.selfCorrectionRounds, 1);
  t.repetitionCount = integerAtLeast(t.repetitionCount, DEFAULT_CONFIG.trigger.repetitionCount, 2);
  t.stagnantToolRepeats = integerAtLeast(t.stagnantToolRepeats, DEFAULT_CONFIG.trigger.stagnantToolRepeats, 2);
  t.cooldownMs = Math.max(0, finite(t.cooldownMs, DEFAULT_CONFIG.trigger.cooldownMs));
  t.maxCallsPerTurn = integerAtLeast(t.maxCallsPerTurn, DEFAULT_CONFIG.trigger.maxCallsPerTurn, 1);

  const x = c.context;
  for (const key of ['maxTaskChars', 'maxWorkChars', 'maxBlockerChars', 'maxTrajectoryChars']) {
    x[key] = integerAtLeast(x[key], DEFAULT_CONFIG.context[key], 80);
  }
  x.maxRecentSteps = integerAtLeast(x.maxRecentSteps, DEFAULT_CONFIG.context.maxRecentSteps, 1);
  x.maxHelperReplyChars = integerAtLeast(x.maxHelperReplyChars, DEFAULT_CONFIG.context.maxHelperReplyChars, 300);

  c.report.directory = String(c.report.directory ?? '').trim() || DEFAULT_CONFIG.report.directory;
  c.report.root = String(c.report.root ?? '').trim();
  return c;
}
