// 卡壳信号检测（纯函数，便于单元测试）。
//
// 重要边界：这里只分析 DSH 能取得并交给插件的“可见内容”（推理/正文流、工具调用与
// 工具结果、步骤和耗时）；它不会读取或假装读取模型未暴露的隐藏思维链。
// 自动检测是保守的启发式，主模型主动调用 request_collaboration 才是精确表达卡点的方式。

/** 中文/英文自我否定与重新考虑的常见信号。匹配以“句/行”为单位计数，一句只算一轮。 */
export const SELF_CORRECTION_PATTERN = /(?:不对|错了|搞错|想错|说错|有误|矛盾|漏洞|行不通|不可行|重新(?:来|想|检查|考虑|规划|做)|再想|换个(?:思路|方法|方案|角度)|推翻|刚才(?:的)?(?:思路|结论|方案|判断).{0,16}(?:错|不对|有问题|不成立)|我(?:之前|刚才|前面).{0,18}(?:错|不对|有问题|站不住)|wait[,.!?\s]|that(?:'s| is) wrong|i was wrong|i(?:'m| am) (?:wrong|mistaken)|let me (?:rethink|reconsider|re-?check|check again)|start over|try (?:a )?(?:different|another) (?:approach|way|method)|contradiction|there(?:'s| is) a flaw)/i;

/** 断句后统计含自我修正信号的句/行数。空文本为 0。 */
export function countCorrectionSignals(text) {
  if (typeof text !== 'string' || !text.trim()) return 0;
  let count = 0;
  for (const segment of text.split(/[。！？!?\n]+/)) {
    const s = segment.trim();
    if (s.length >= 2 && SELF_CORRECTION_PATTERN.test(s)) count++;
  }
  return count;
}

/** 去掉空白、标点、符号并转小写，降低排版差异对重复检测的影响。 */
export function normalizeForRepeat(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 重复检测只看模型“自己的叙述”，不把引用/代码块里的原文当卡壳证据。
 * 实际案例：模型在分析一张截图时反复引用图中红框句子，只是复述证据，并非原地踏步。
 * 这里去掉成对引号（中英文）、反引号/代码围栏与 Markdown 引用块；未闭合的引号不会被误删。
 * 只影响重复指纹，不影响自我修正信号/工具轨迹。
 */
export function stripQuotedForRepeat(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(/^[ \t]*>[^\n]*/gm, ' ');
}

/**
 * 检测一段文本里是否有同一长片段反复出现。
 * 先剔除引用/代码原文，再用固定长度 n-gram 滑动计数。40 字指纹比 24 字更保守，
 * 避免把分析过程中必然出现的短术语复述误判成死循环；真正重复整句/整段仍会命中。
 *
 * @param {string} text 原始文本
 * @param {object} options
 * @param {number} [options.ngramChars=40] 指纹长度（规范化后）
 * @param {number} [options.stepChars=1] 步进。逐字符滑动可避免固定步进与重复周期错位导致漏检。
 * @param {number} [options.minimumCount=6] 同一指纹至少出现几次
 * @param {number} [options.maxChars=24000] 只检查最近多少个规范化字符
 */
export function detectRepeatedText(text, options = {}) {
  const width = Math.max(16, Math.floor(options.ngramChars ?? 40));
  const step = Math.max(1, Math.floor(options.stepChars ?? 1));
  const minimumCount = Math.max(2, Math.floor(options.minimumCount ?? 6));
  const maxChars = Math.max(width * 4, Math.floor(options.maxChars ?? 24000));
  let normalized = normalizeForRepeat(stripQuotedForRepeat(text));
  if (normalized.length < width * minimumCount) return false;
  if (normalized.length > maxChars) normalized = normalized.slice(-maxChars);
  const seen = new Map();
  for (let i = 0; i + width <= normalized.length; i += step) {
    const gram = normalized.slice(i, i + width);
    const next = (seen.get(gram) ?? 0) + 1;
    if (next >= minimumCount) return true;
    seen.set(gram, next);
  }
  return false;
}

/**
 * 分析一段可见推理，返回自动检测需要的信号。
 * repetition 为真说明重复或原地踏步的文案足够明显；correctionRounds 是自我修正信号句数。
 */
export function analyzeReasoning(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return { repetition: false, correctionRounds: 0 };
  return {
    repetition: detectRepeatedText(text, {
      minimumCount: options.repetitionCount,
      maxChars: options.maxChars,
    }),
    correctionRounds: countCorrectionSignals(text),
  };
}

/**
 * 用于检测同一工具调用连续失败。签名只取工具名 + 去掉首尾空白的原始参数，
 * 这样参数中空格/换行的差异不会造成“看起来不同”的误判。
 */
export function toolCallSignature(name, rawArguments) {
  return `${String(name ?? '').trim()}\u0000${String(rawArguments ?? '').trim().replace(/\s+/g, ' ')}`;
}
