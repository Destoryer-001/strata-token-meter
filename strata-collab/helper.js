// 辅助模型调用模块。
// 默认走 DSH 自己配置的模型路由（当前机器默认 deepseek-account / deepseek-flash），
// 因此复用 DSH 现有账号/凭据；也支持直接调用 OpenAI 格式的本地或自建 /chat/completions 端点。
// 本模块不读取、不落盘任何 API key。

import { HELPER_SYSTEM_PROMPT } from './prompt.js';

function errorText(error) {
  return String(error?.message ?? error ?? '未知错误');
}

function combineSignal(parent, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(parent.reason);
  if (parent?.aborted) controller.abort(parent.reason);
  else parent?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`辅助模型调用超过 ${Math.round(timeoutMs / 1000)} 秒未完成`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.prompt_tokens ?? raw.inputTokens);
  const output = Number(raw.completion_tokens ?? raw.outputTokens);
  const total = Number(raw.total_tokens ?? raw.totalTokens);
  const out = {};
  if (Number.isFinite(input)) out.inputTokens = Math.max(0, Math.round(input));
  if (Number.isFinite(output)) out.outputTokens = Math.max(0, Math.round(output));
  if (Number.isFinite(total)) out.totalTokens = Math.max(0, Math.round(total));
  return Object.keys(out).length ? out : null;
}

async function callDsh(ctx, helper, prompt, signal) {
  if (!ctx.llm || typeof ctx.llm.stream !== 'function') {
    throw new Error('DSH 模型服务不可用，无法调用配置的辅助模型路由');
  }
  const options = {
    provider: helper.provider,
    model: helper.model,
    system: HELPER_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens: helper.maxTokens,
    temperature: helper.temperature,
    signal,
    // 让协同辅助调用可被识别；strata-token-meter 会忽略带此 purpose 的流，
    // 不会把辅助模型的速度/用量显示成主模型在生成。
    purpose: 'strata-collab',
  };
  if (helper.reasoningEffort) options.reasoningEffort = helper.reasoningEffort;
  const deltas = new Map();
  const blocks = new Map();
  let usage = null;
  let finishReason = 'stop';
  let failure = null;

  for await (const chunk of ctx.llm.stream(options)) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      deltas.set(chunk.index ?? 0, (deltas.get(chunk.index ?? 0) ?? '') + chunk.text);
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      if (!deltas.has(chunk.index ?? 0)) blocks.set(chunk.index ?? 0, chunk.block.text ?? '');
    } else if (chunk.type === 'usage') {
      usage = normalizeUsage(chunk.usage) ?? usage;
    } else if (chunk.type === 'finish') {
      finishReason = chunk.reason?.kind ?? 'stop';
      if (finishReason === 'error' || finishReason === 'aborted') failure = chunk.reason?.failure ?? chunk.reason;
    }
  }
  if (failure) {
    const code = failure.code ? `[${failure.code}] ` : '';
    throw new Error(`${code}${failure.message ?? (finishReason === 'aborted' ? '辅助模型调用被取消' : '辅助模型调用失败')}`);
  }
  const source = [...(deltas.size ? deltas : blocks).entries()].sort((a, b) => a[0] - b[0]);
  const text = source.map(([, value]) => value).join('').trim();
  if (!text) throw new Error('辅助模型返回了空内容');
  return { text, usage, finishReason, truncated: finishReason === 'max-tokens' };
}

function openAiBase(baseURL) {
  const base = String(baseURL ?? '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('helper.transport=openai-compatible 时必须配置 helper.baseURL');
  if (!/^https?:\/\//i.test(base)) throw new Error('helper.baseURL 必须是 http:// 或 https:// 地址');
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
}

function contentFromOpenAiMessage(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text ?? '' : ''))
      .join('');
  }
  return '';
}

async function callOpenAiCompatible(helper, prompt, signal) {
  const endpoint = openAiBase(helper.baseURL);
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  const apiKey = helper.apiKeyEnv ? process.env[helper.apiKeyEnv] : '';
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const body = {
    model: helper.model,
    messages: [
      { role: 'system', content: HELPER_SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    temperature: helper.temperature,
    stream: false,
    [helper.maxTokensField]: helper.maxTokens,
  };
  if (helper.reasoningEffort) body.reasoning_effort = helper.reasoningEffort;
  const res = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify(body), signal,
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`辅助模型接口返回 HTTP ${res.status}：${raw.slice(0, 240)}`);
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('辅助模型接口返回的不是有效 JSON'); }
  const choice = data?.choices?.[0];
  const text = contentFromOpenAiMessage(choice?.message).trim();
  if (!text) throw new Error('辅助模型返回了空内容');
  const finish = String(choice?.finish_reason ?? 'stop');
  return {
    text,
    usage: normalizeUsage(data?.usage),
    finishReason: finish === 'length' ? 'max-tokens' : finish,
    truncated: finish === 'length',
  };
}

/**
 * 发起一次辅助模型请求。
 * @param {object} ctx DSH Host 上下文（需要 ctx.llm）
 * @param {object} helper resolveConfig().helper
 * @param {string} prompt 标准五段求助 prompt
 * @param {AbortSignal} parentSignal 取消信号（切换模型/插件卸载/轮次结束）
 */
export async function callHelper(ctx, helper, prompt, parentSignal) {
  const startedAt = Date.now();
  const combined = combineSignal(parentSignal, helper.timeoutMs);
  try {
    const result = helper.transport === 'openai-compatible'
      ? await callOpenAiCompatible(helper, prompt, combined.signal)
      : await callDsh(ctx, helper, prompt, combined.signal);
    return {
      ...result,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      helperLabel: helper.displayName,
      helperModel: helper.model,
    };
  } catch (error) {
    if (combined.isTimedOut()) {
      throw new Error(`辅助模型调用超过 ${Math.round(helper.timeoutMs / 1000)} 秒未完成`);
    }
    throw new Error(errorText(error));
  } finally {
    combined.cleanup();
  }
}
