import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TARGET_MODELS,
  isLocalModelId,
  localModelLabel,
  normalizeModelId,
} from '../models.js';
import { DEFAULT_CONFIG, resolveConfig } from '../config.js';
import {
  analyzeReasoning,
  countCorrectionSignals,
  detectRepeatedText,
  stripQuotedForRepeat,
  toolCallSignature,
} from '../detect.js';
import {
  FIXED_OUTPUT_REQUIREMENT,
  buildPrimaryGuidance,
  formatReportMarkdown,
  formatRequestPrompt,
  summarizeVisibleHistory,
} from '../prompt.js';
import { callHelper } from '../helper.js';

test('只精确识别两个本地模型 ID（大小写/空白容错，不按名称模糊匹配）', () => {
  assert.deepEqual(DEFAULT_TARGET_MODELS, [
    'qwen4-35b-a3b-ud-iq4_xs',
    'qwen4-35b-a3b-ud-iq3_xxs',
  ]);
  assert.equal(isLocalModelId(' QWEN4-35B-A3B-UD-IQ4_XS '), true);
  assert.equal(isLocalModelId('qwen4-35b-a3b-ud-iq3_xxs'), true);
  assert.equal(isLocalModelId('deepseek-flash'), false);
  assert.equal(isLocalModelId('deepseek-account/deepseek-flash'), false);
  assert.equal(isLocalModelId('qwen4-35b-a3b-ud-iq4xs'), false);
  assert.equal(isLocalModelId('qwen3.5-9b'), false);
  assert.equal(normalizeModelId('  Qwen4-35B-A3B-UD-IQ4_XS '), 'qwen4-35b-a3b-ud-iq4_xs');
  assert.equal(localModelLabel('qwen4-35b-a3b-ud-iq3_xxs'), 'UD-IQ3_XXS');
});

test('配置默认值保守且可覆盖，非法数值不使插件崩溃', () => {
  const c = resolveConfig({});
  assert.equal(c.targetModels.length, 2);
  assert.equal(c.trigger.stepThreshold, 36);
  assert.equal(c.trigger.selfCorrectionRounds, 16);
  assert.equal(c.trigger.repetitionCount, 6);
  assert.equal(c.trigger.turnTimeoutMs, 5400000);
  assert.equal(c.helper.provider, 'deepseek-account');
  assert.equal(c.helper.model, 'deepseek-flash');
  assert.equal(c.helper.transport, 'dsh');
  const custom = resolveConfig({
    helper: { transport: 'openai-compatible', baseURL: 'http://127.0.0.1:1234/v1', model: 'my-model', maxTokens: 64 },
    trigger: { stepThreshold: 4, reasoningTimeoutMs: -1, selfCorrectionRounds: 0, cooldownMs: 0 },
    targetModels: [' qwen4-35b-a3b-ud-iq4_xs ', 'DEEPSEEK-FLASH'],
  });
  assert.equal(custom.helper.transport, 'openai-compatible');
  assert.equal(custom.helper.baseURL, 'http://127.0.0.1:1234/v1');
  assert.equal(custom.helper.maxTokens, 64);
  assert.equal(custom.trigger.stepThreshold, 4);
  assert.equal(custom.trigger.selfCorrectionRounds, 1);
  assert.equal(custom.trigger.reasoningTimeoutMs, DEFAULT_CONFIG.trigger.reasoningTimeoutMs);
  assert.deepEqual(custom.targetModels, ['qwen4-35b-a3b-ud-iq4_xs', 'deepseek-flash']);
  assert.deepEqual(resolveConfig({ targetModels: [] }).targetModels, DEFAULT_TARGET_MODELS);
});

test('默认重复阈值：同一段约 40 字内容出现 5 次不触发，第 6 次才触发', () => {
  const fragment = '先检查接口路径、授权配置、请求头和返回体是否一致，然后再继续验证所有分支与边界情况，不要重复同一个错误结论。';
  const five = fragment.repeat(5);
  assert.equal(detectRepeatedText(five), false);
  assert.equal(analyzeReasoning(five).repetition, false);
  assert.equal(detectRepeatedText(`${five}${fragment}`), true);
  assert.equal(analyzeReasoning(`${five}${fragment}`).repetition, true);
  const distinct = Array.from({ length: 20 }, (_, i) => `这是第 ${i} 个不同的验证步骤，检查路径 alpha-${i} 与结果 beta-${i}。`).join('');
  assert.equal(detectRepeatedText(distinct), false);
});

test('重复检测忽略引用/代码原文：分析截图时多次复述图中句子不算原地踏步', () => {
  const quote = '"Anthropic has banned us for developing this, so we are now using Gemini Neon."';
  const reasoning = [
    'The image is a screenshot of a GitHub README with a warning and a red box.',
    `The red box contains: ${quote}.`,
    `Later I should describe the same sentence again: ${quote}.`,
    `For clarity I quote the red box once more: ${quote}.`,
    'Now I need to verify the repository and then write a structured answer.',
  ].join('\n');
  assert.equal(analyzeReasoning(reasoning).repetition, false);
  assert.equal(stripQuotedForRepeat(reasoning).includes('Anthropic has banned us'), false);
  const fenced = `The README shows:\n\`\`\`\n${'This same documented sentence is long enough for repeat detection. '.repeat(4)}\n\`\`\`\nNow I will verify it online.`;
  assert.equal(analyzeReasoning(fenced).repetition, false);
  // 模型自身叙述真正原地重复（不在引号/代码里）仍会被抓住。
  const ownLoop = '检查失败后仍没有新发现，我继续重复同一个错误推断，没有产生任何新的验证结果，也没有找到新的证据。'.repeat(6);
  assert.equal(analyzeReasoning(ownLoop).repetition, true);
});

test('自我修正信号按句计数，同一句多个词只算一轮', () => {
  assert.equal(countCorrectionSignals('这不对，可能有错误。'), 1);
  assert.equal(countCorrectionSignals('不对。重新想想。换个思路。'), 3);
  assert.equal(countCorrectionSignals('Wait, that is wrong.\nLet me rethink this.\nTry another approach.'), 3);
  assert.equal(countCorrectionSignals('今天天气不错。'), 0);
  assert.equal(analyzeReasoning('不对。重新检查。再想一遍。').correctionRounds, 3);
  assert.equal(toolCallSignature('read', ' {"path":"a"}\n'), toolCallSignature('read', '{"path":"a"}'));
});

test('五段标准求助 prompt 包含固定输出约束与完整自述', () => {
  const prompt = formatRequestPrompt({
    identity: '我是主控', background: '原始背景', work: '已做工作', blocker: '卡在 A', outputRequirement: FIXED_OUTPUT_REQUIREMENT,
  });
  for (const s of ['1. 身份说明：', '2. 任务背景：', '3. 已做工作：', '4. 具体卡点：', '5. 输出要求：']) assert.ok(prompt.includes(s));
  assert.ok(prompt.includes('不替主控 Agent 完成完整任务'));
  assert.ok(prompt.includes('卡在 A'));
});

test('本地主模型规则包含强制触发条件与参考建议后独立推导约束', () => {
  const text = buildPrimaryGuidance(DEFAULT_CONFIG);
  assert.match(text, /request_collaboration/);
  assert.match(text, /连续 16 轮/);
  assert.match(text, /达到 36 步/);
  assert.match(text, /不得直接照搬/);
  assert.match(text, /正常任务不要向用户提及辅助模型/);
});

test('可见轨迹压缩只取用户/助手/工具，并保留最近步骤', () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '修复一个登录失败的问题' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '先看错误日志，再检查配置。' }, { type: 'text', text: '我来检查。' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"login.js"}' }] },
    { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'secret_token = should_not_be_system_prompt' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '日志表明是 cookie 配置错误。' }, { type: 'tool-call', id: 'c2', name: 'pwsh', arguments: '{"command":"pytest -q"}' }] },
    { role: 'tool', toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'assert failed' }] },
  ];
  const summary = summarizeVisibleHistory(messages, { maxRecentSteps: 4, maxTrajectoryChars: 300, maxTaskChars: 300, liveReasoning: '也许应该回滚，但需要再确认。' });
  assert.equal(summary.task, '修复一个登录失败的问题');
  assert.match(summary.trajectory, /步骤 1/);
  assert.match(summary.trajectory, /login\.js/);
  assert.match(summary.trajectory, /pytest -q/);
  assert.match(summary.trajectory, /失败/);
  assert.match(summary.trajectory, /当前仍在生成的可见推理/);
  assert.ok(summary.trajectory.length <= 300); // 总预算不超过配置上限
});

test('压缩记录包含状态、五段沟通与功能观测', () => {
  const report = {
    id: 'r1', sessionId: 's1', createdAt: 1000, updatedAt: 2000, status: 'replied',
    triggerKind: 'timeout', triggerSource: 'auto', triggerLabel: '单步运行超时', triggerDetail: '已持续 300 秒',
    primaryModel: 'qwen4-35b-a3b-ud-iq4_xs', primaryLabel: 'UD-IQ4_XS',
    helperLabel: 'DeepSeek-V4.1-Flash', helperModel: 'deepseek-flash',
    sections: { identity: '我是主控', background: '原始任务', work: '已完成的工作', blocker: '卡点', outputRequirement: FIXED_OUTPUT_REQUIREMENT },
    contextInfo: { trajectoryChars: 123 }, reply: { text: '建议先检查 A。', usage: { totalTokens: 88 }, elapsedMs: 1234, finishReason: 'stop' },
    deliveredAt: 1500, delivery: 'agent_inject', continuedAt: 1600, turnEndedAt: null, turnEndReason: null, error: null,
  };
  const md = formatReportMarkdown(report);
  for (const s of ['协同沟通压缩记录', '当前状态', '身份说明', '任务背景', '已做工作', '具体卡点', '输出要求', '辅助模型反馈', '功能观测', '建议先检查 A。', '主控收到后继续处理：是']) assert.ok(md.includes(s), s);
  assert.ok(md.includes('88'));
});

test('helper DSH 路由透传 purpose、按文本块拼装并处理错误 finish', async () => {
  let seen = null;
  const ctx = { llm: { stream(options) {
    seen = options;
    return (async function* () {
      yield { type: 'text-delta', index: 0, text: '先检查' };
      yield { type: 'text-delta', index: 0, text: '缓存。' };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  } } };
  const result = await callHelper(ctx, resolveConfig({}).helper, 'prompt', new AbortController().signal);
  assert.equal(seen.purpose, 'strata-collab');
  assert.equal(seen.provider, 'deepseek-account');
  assert.equal(seen.model, 'deepseek-flash');
  assert.equal(seen.maxTokens, 1800);
  assert.equal(result.text, '先检查缓存。');
  assert.equal(result.usage.totalTokens, 15);
  const failing = { llm: { stream() { return (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }; })(); } } };
  await assert.rejects(() => callHelper(failing, resolveConfig({}).helper, 'prompt', new AbortController().signal), /AUTH.*bad key/);
});
