import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCollabEngine } from '../engine.js';

const IQ4 = 'qwen4-35b-a3b-ud-iq4_xs';
const DEEPSEEK = 'deepseek-flash';
const tick = () => new Promise(resolve => setImmediate(resolve));
const once = async () => { await tick(); await tick(); await tick(); };

function userMessage(text) {
  return { id: `u-${Math.random()}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
}

function makeHarness({ model = IQ4, status = 'running', helperReturn = '先检查配置，再做一个最小复现。' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-collab-test-'));
  const listeners = new Map();
  const sections = [];
  const tools = [];
  const agents = new Map();
  const clock = { now: Date.now() };
  const state = { activeTools: 0, helperCalls: 0, prompts: [], removedInbox: [], selection: { provider: 'qwen4-35b-a3b-ud-iq4xs', model } };
  const session = {
    id: 'session-local-1',
    header: { cwd: root },
    messages: [userMessage('修复接口返回 500 的问题，并说明根因。')],
    deriveMessages() { return this.messages.slice(); },
    requestHeader() { return { config: { ...state.selection } }; },
  };
  const agent = {
    id: session.id,
    session,
    status,
    injected: [],
    model: { current: () => ({ ...state.selection }) },
    ctx: {
      tools: {
        register(definition) {
          tools.push(definition);
          state.activeTools += 1;
          let active = true;
          return () => {
            if (!active) return;
            active = false;
            state.activeTools -= 1;
            const index = tools.indexOf(definition);
            if (index >= 0) tools.splice(index, 1);
          };
        },
      },
    },
    inject(message) { this.injected.push(message); },
    inbox: {
      remove(id) {
        const index = agent.injected.findIndex(message => message.id === id);
        if (index < 0) return false;
        agent.injected.splice(index, 1);
        state.removedInbox.push(id);
        return true;
      },
    },
  };
  agents.set(session.id, agent);
  const ctx = {
    logger: { warn() {} },
    agents: { list: () => [...agents.values()], get: id => agents.get(String(id)) },
    systemPrompt: { section(def) { sections.push(def); return () => {}; } },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {};
    },
    workingDirectory: { get: () => root },
  };
  let helperImpl = async (_ctx, _helper, prompt) => {
    state.helperCalls += 1;
    state.prompts.push(prompt);
    return { text: helperReturn, usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 }, finishReason: 'stop', elapsedMs: 3 };
  };
  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) fn(...args);
  };
  const emitSession = (event) => emit('session/event', session, event);
  return {
    root, ctx, session, agent, state, sections, tools, emit, emitSession, clock,
    setHelper(fn) { helperImpl = fn; },
    engineConfig: { report: { root }, trigger: { stepThreshold: 2, reasoningTimeoutMs: 60000, longReasoningChars: 32000, stagnantToolRepeats: 3, cooldownMs: 60000, maxCallsPerTurn: 5 } },
    start() {
      const engine = createCollabEngine(ctx, this.engineConfig, {
        callHelper: (...args) => helperImpl(...args),
        now: () => clock.now,
      });
      engine.start();
      return engine;
    },
    emitModelSelection(next) {
      state.selection = next;
      emitSession({ type: 'model/selection', data: { ...next } });
    },
    cleanup() { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} },
  };
}

test('严格按会话主模型门控：DeepSeek 不显示/不注入/隐藏工具；切换本地后立即激活', () => {
  const h = makeHarness({ model: DEEPSEEK, status: 'idle' });
  try {
    const engine = h.start();
    let s = engine.statusForSession(h.session.id);
    assert.equal(s.active, false);
    assert.equal(h.state.activeTools, 0);
    assert.equal(h.tools.length, 0);
    assert.equal(h.sections[0].text({ session: h.session }), '');

    h.emitModelSelection({ provider: 'qwen4-35b-a3b-ud-iq4xs', model: IQ4 });
    s = engine.statusForSession(h.session.id);
    assert.equal(s.active, true);
    assert.equal(s.model, IQ4);
    assert.equal(s.phase, 'standby');
    assert.equal(h.state.activeTools, 1);
    assert.equal(h.tools[0].name, 'request_collaboration');
    assert.match(h.sections[0].text({ session: h.session }), /request_collaboration/);

    h.emitModelSelection({ provider: 'deepseek-account', model: DEEPSEEK });
    s = engine.statusForSession(h.session.id);
    assert.equal(s.active, false);
    assert.equal(h.state.activeTools, 0);
    assert.equal(h.tools.length, 0);
    assert.equal(h.sections[0].text({ session: h.session }), '');
  } finally { h.cleanup(); }
});

test('自动检测到达到步数阈值后调用辅助模型、写入压缩文件并注入下一步上下文（真实事件顺序）', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    // DSH 的真实顺序：step/start 在 user/message 之前；用户消息不能再把第 1 步计数清零。
    h.emitSession({ type: 'user/message', data: userMessage('修复接口返回 500 的问题，并说明根因。') });
    assert.equal(h.state.helperCalls, 0);
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    await once();
    assert.equal(h.state.helperCalls, 1);
    assert.equal(h.agent.injected.length, 1);
    const injected = h.agent.injected[0];
    assert.equal(injected.role, 'user');
    assert.equal(injected.source.kind, 'strata-collab');
    assert.match(injected.content[0].text, /仅供参考/);
    assert.match(injected.content[0].text, /先检查配置/);
    const prompt = h.state.prompts[0];
    for (const s of ['1. 身份说明', '2. 任务背景', '3. 已做工作', '4. 具体卡点', '5. 输出要求']) assert.ok(prompt.includes(s));
    assert.match(prompt, /推理步数超过阈值/);
    assert.match(prompt, /修复接口返回 500 的问题/);
    assert.match(prompt, /不是未暴露的隐藏思维链/);

    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.status, 'replied');
    assert.equal(report.delivery, 'agent_inject');
    assert.ok(fs.existsSync(report.filePath));
    assert.match(report.fileName, /协同沟通记录_.*步数/);
    const onDisk = fs.readFileSync(report.filePath, 'utf8');
    assert.match(onDisk, /建议先检查配置|先检查配置/);
    assert.match(onDisk, /功能观测/);
    let s = engine.statusForSession(h.session.id);
    assert.equal(s.label, '协同建议已返回');
    assert.equal(s.report.id, report.id);
    assert.equal(report.guidanceConsumedAt, null);

    // 模拟注入消息真正被下一步取用（DSH 会把它作为 user/message 记入会话），
    // 之后的主模型 assistant/message 才足以证明“看到建议后继续处理”。
    h.emitSession({ type: 'user/message', data: h.agent.injected[0] });
    assert.ok(report.guidanceConsumedAt);
    assert.ok(!report.continuedAt);
    h.session.messages.push({ role: 'assistant', content: [{ type: 'reasoning', text: '根据建议验证配置文件。' }] });
    h.emitSession({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '根据建议验证配置文件。' }] } } });
    assert.ok(report.continuedAt);
    assert.equal(engine.statusForSession(h.session.id).phase, 'continued');
    h.emitSession({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.ok(report.turnEndedAt);
    assert.equal(report.turnEndReason, 'completed');
    assert.equal(engine.statusForSession(h.session.id).phase, 'settled');
    assert.match(fs.readFileSync(report.filePath, 'utf8'), /本轮结束：.*completed/);
  } finally { h.cleanup(); }
});

test('DeepSeek 主模型即使运行到相同阈值也不调用辅助模型、不生成协同记录', async () => {
  const h = makeHarness({ model: DEEPSEEK, status: 'running' });
  try {
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 3 } });
    await once();
    assert.equal(h.state.helperCalls, 0);
    assert.equal(h.agent.injected.length, 0);
    assert.equal(engine._debug.reports.size, 0);
    assert.equal(engine.statusForSession(h.session.id).active, false);
  } finally { h.cleanup(); }
});

test('单轮回答达到 90 分钟会求助（不到 90 分钟不触发），且状态不暴露实时计时器', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    h.clock.now = 1_800_000_000_000;
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('一个需要长时间运行的单轮任务') });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    assert.equal(h.state.helperCalls, 0);

    h.clock.now += 90 * 60 * 1000 - 1;
    engine._debug.sweep();
    assert.equal(h.state.helperCalls, 0);

    h.clock.now += 1;
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 1);
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.triggerKind, 'turn_timeout');
    assert.match(report.triggerDetail, /90 分钟/);
    const status = engine.statusForSession(h.session.id);
    assert.equal(status.triggers.turnTimeoutMs, 5400000);
    assert.equal(Object.hasOwn(status, 'remainingMs'), false);
    assert.equal(Object.hasOwn(status, 'elapsedMs'), false);
    assert.doesNotMatch(status.label, /分钟|计时|秒/);

    // 同一轮只自动触发一次，不反复累计/重复调用。
    h.clock.now += 60_000;
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 1);
  } finally { h.cleanup(); }
});

test('加载/预填充/等待首 token 不计入单步超时；首个可见 token 后才开始计时', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    h.clock.now = 1_800_000_000_000;
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('需要先长时间加载上下文的本地任务') });
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'start', attemptId: 'a-load', revision: 1, turn: 1, step: 1 } });
    // 请求已发出、刚开始加载：等待时间超过单步阈值也不该被当成“思考卡住”。
    h.clock.now += 180_000;
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 0);

    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'a-load', revision: 2, index: 0, time: h.clock.now, chunk: { type: 'reasoning-delta', index: 0, text: '先分析用户的要求。' } } });
    h.clock.now += 59_999;
    engine._debug.sweep();
    assert.equal(h.state.helperCalls, 0);
    h.clock.now += 1;
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 1);
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.triggerKind, 'timeout');
    assert.match(report.triggerDetail, /首个可见 token/);
    assert.match(report.triggerDetail, /加载等待时间不计入/);
  } finally { h.cleanup(); }
});

test('分析截图时多次引用同一句原文不触发重复求助；模型自身叙述原地重复才触发', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    h.clock.now = 1_800_000_000_000;
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('分析这张图片，并说明你的看法。') });
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'start', attemptId: 'a-quote', revision: 1, turn: 1, step: 1 } });
    const quote = 'The red-boxed line says: "Anthropic has banned us for developing this, so we are now using Gemini Neon."';
    const quoteReasoning = [
      'The screenshot is a GitHub README page with a warning banner and several links.',
      quote, 'I should describe the content first, then examine whether the claims are consistent.',
      quote, 'The wording is unusual and the WhatsApp screenshot also needs a separate credibility check.',
      quote, 'Next I will verify the repository and provide a structured answer with unverified parts marked.',
    ].join('\n');
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'a-quote', revision: 2, index: 0, time: h.clock.now, chunk: { type: 'reasoning-delta', index: 0, text: quoteReasoning } } });
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 0);

    const ownLoop = '检查失败后仍没有新发现，我继续重复同一个错误推断，没有产生任何新的验证结果，也没有找到新的证据。';
    // 同一段自身叙述出现 5 次还不触发；第 6 次才达到新的自动求助阈值。
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'a-quote', revision: 3, index: 0, time: h.clock.now, chunk: { type: 'reasoning-delta', index: 0, text: ownLoop.repeat(5) } } });
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 0);
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'a-quote', revision: 4, index: 0, time: h.clock.now, chunk: { type: 'reasoning-delta', index: 0, text: ownLoop } } });
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 1);
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.triggerKind, 'repetition');
    assert.match(report.triggerDetail, /约 40 字/);
    assert.match(report.triggerDetail, /至少 6 次/);
    assert.match(report.triggerDetail, /已忽略引用\/代码原文/);
  } finally { h.cleanup(); }
});

test('默认自我修正阈值：15 段不触发，第 16 段自我否定/修正信号才求助', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    h.clock.now = 1_800_000_000_000;
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('分析这张截图里有哪些说法需要核实。') });
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'start', attemptId: 'a-correct', revision: 1, turn: 1, step: 1 } });
    const line = i => `不对，第 ${i} 个判断有误。`;
    const first = Array.from({ length: 15 }, (_, i) => line(i + 1)).join('\n');
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'a-correct', revision: 2, index: 0, time: h.clock.now, chunk: { type: 'reasoning-delta', index: 0, text: first } } });
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 0);

    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'a-correct', revision: 3, index: 0, time: h.clock.now, chunk: { type: 'reasoning-delta', index: 0, text: `\n${line(16)}` } } });
    engine._debug.sweep();
    await once();
    assert.equal(h.state.helperCalls, 1);
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.triggerKind, 'self_correction');
    assert.match(report.triggerDetail, /16 段自我否定\/修正信号/);
  } finally { h.cleanup(); }
});

test('同会话切到 DeepSeek 但尚无 token：不切断在途协同；真实 DS token 到来才中止并撤回建议', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    let resolveHelper = null;
    let helperSignalAborted = false;
    h.setHelper((_ctx, _helper, _prompt, signal) => new Promise((resolve, reject) => {
      h.state.helperCalls += 1;
      resolveHelper = resolve;
      signal.addEventListener('abort', () => {
        helperSignalAborted = true;
        reject(signal.reason ?? new Error('aborted'));
      }, { once: true });
    }));
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('需要帮助的任务') });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    assert.equal(h.state.helperCalls, 1);
    assert.equal(engine.statusForSession(h.session.id).phase, 'helping');

    // 只是选择变成 DeepSeek，没有发消息/没有 token：协同请求保持进行中。
    h.emitModelSelection({ provider: 'deepseek-account', model: DEEPSEEK });
    let s = engine.statusForSession(h.session.id);
    assert.equal(s.active, true);
    assert.equal(s.deferredCloud, true);
    assert.equal(s.phase, 'helping');
    assert.equal(h.state.activeTools, 0);
    assert.equal(helperSignalAborted, false);
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.status, 'requested');

    // 辅助模型在切换选择后返回：先暂存，不注入当前/下一个云端步骤，不取消。
    resolveHelper({
      text: '先检查配置，再做一个最小复现。',
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      finishReason: 'stop', elapsedMs: 3, truncated: false,
    });
    await once();
    assert.equal(h.agent.injected.length, 0);
    assert.equal(report.status, 'replied');
    assert.ok(report.heldAt);
    assert.equal(report.deliveredAt, null);
    assert.equal(engine.statusForSession(h.session.id).active, true);
    assert.equal(engine.statusForSession(h.session.id).phase, 'replied');

    // 开始真正向云端模型发请求并出现首个 token：此时才中止/作废。
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'start', attemptId: 'ds-1', revision: 1, turn: 1, step: 3 } });
    assert.equal(engine.statusForSession(h.session.id).active, true); // start 本身不算 token
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'ds-1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '云' } } });
    s = engine.statusForSession(h.session.id);
    assert.equal(s.active, false);
    assert.equal(report.status, 'cancelled');
    assert.match(report.error, /实际输出\/输入 token/);
    assert.equal(h.agent.injected.length, 0);
  } finally { h.cleanup(); }
});

test('同会话只是切到 DeepSeek 又切回本地（全程无云端 token）：在途辅助继续并在返回后正常注入', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    let resolveHelper = null;
    let helperSignalAborted = false;
    h.setHelper((_ctx, _helper, _prompt, signal) => new Promise((resolve, reject) => {
      h.state.helperCalls += 1;
      resolveHelper = resolve;
      signal.addEventListener('abort', () => {
        helperSignalAborted = true;
        reject(signal.reason ?? new Error('aborted'));
      }, { once: true });
    }));
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('需要帮助的任务') });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    assert.equal(h.state.helperCalls, 1);
    h.emitModelSelection({ provider: 'deepseek-account', model: DEEPSEEK });
    assert.equal(engine.statusForSession(h.session.id).deferredCloud, true);
    h.emitModelSelection({ provider: 'qwen4-35b-a3b-ud-iq4xs', model: IQ4 });
    assert.equal(helperSignalAborted, false);
    assert.equal(engine.statusForSession(h.session.id).active, true);
    assert.equal(engine.statusForSession(h.session.id).deferredCloud, false);
    assert.equal(h.tools.length, 1);

    resolveHelper({ text: '先检查配置，再做一个最小复现。', usage: { totalTokens: 20 }, finishReason: 'stop', elapsedMs: 2 });
    await once();
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.status, 'replied');
    assert.equal(report.delivery, 'agent_inject');
    assert.ok(report.deliveredAt);
    assert.equal(h.agent.injected.length, 1);
    assert.match(h.agent.injected[0].content[0].text, /先检查配置/);
  } finally { h.cleanup(); }
});

test('云端实际 token 到来时仍在途的辅助请求会被中止，并标记取消、绝不注入', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    let helperSignalAborted = false;
    h.setHelper((_ctx, _helper, _prompt, signal) => new Promise((resolve, reject) => {
      h.state.helperCalls += 1;
      signal.addEventListener('abort', () => {
        helperSignalAborted = true;
        reject(signal.reason ?? new Error('aborted'));
      }, { once: true });
    }));
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('在途协同被真实云端 token 中止的测试') });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    assert.equal(h.state.helperCalls, 1);
    h.emitModelSelection({ provider: 'deepseek-account', model: DEEPSEEK });
    assert.equal(helperSignalAborted, false);
    assert.equal(engine.statusForSession(h.session.id).phase, 'helping');
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'start', attemptId: 'ds-real-1', revision: 1, turn: 1, step: 3 } });
    h.emit('agent/assistant-stream', { agent: h.agent, frame: { type: 'chunk', attemptId: 'ds-real-1', revision: 1, index: 0, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: '开始云端推理' } } });
    await once();
    assert.equal(helperSignalAborted, true);
    assert.equal(engine.statusForSession(h.session.id).active, false);
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.status, 'cancelled');
    assert.match(report.error, /实际输出\/输入 token/);
    assert.equal(h.agent.injected.length, 0);
  } finally { h.cleanup(); }
});

test('另一个新开 DeepSeek 窗口的选择和 token 不会影响本地窗口的在途协同', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    let resolveHelper = null;
    h.setHelper(() => new Promise(resolve => {
      h.state.helperCalls += 1;
      resolveHelper = resolve;
    }));
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('本地窗口正在运行的任务') });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    assert.equal(engine._debug.sessions.get(h.session.id).inFlight != null, true);

    // 新窗口：独立的 DeepSeek 会话，只有它的选择/输出事件；本地窗口无任何新事件。
    const otherSession = {
      id: 'session-ds-new-window', header: { cwd: h.root }, messages: [], deriveMessages() { return []; },
      requestHeader() { return { config: { provider: 'deepseek-account', model: DEEPSEEK } }; },
    };
    h.emit('session/event', otherSession, { type: 'model/selection', data: { provider: 'deepseek-account', model: DEEPSEEK } });
    const otherAgent = {
      id: otherSession.id, session: otherSession, status: 'running',
      model: { current: () => ({ provider: 'deepseek-account', model: DEEPSEEK }) },
    };
    h.emit('agent/assistant-stream', { agent: otherAgent, frame: { type: 'start', attemptId: 'other-ds-1', revision: 1, turn: 1, step: 1 } });
    h.emit('agent/assistant-stream', { agent: otherAgent, frame: { type: 'chunk', attemptId: 'other-ds-1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '另一窗口的云端输出' } } });
    assert.equal(engine.statusForSession(otherSession.id).active, false);
    const local = engine.statusForSession(h.session.id);
    assert.equal(local.active, true);
    assert.equal(local.phase, 'helping');
    assert.equal(engine._debug.sessions.get(h.session.id).inFlight != null, true);
    assert.equal(h.state.activeTools, 1);

    resolveHelper({ text: '本地窗口收到建议。', usage: { totalTokens: 12 }, finishReason: 'stop', elapsedMs: 2 });
    await once();
    const report = [...engine._debug.reports.values()][0];
    assert.equal(report.status, 'replied');
    assert.equal(h.agent.injected.length, 1);
    assert.match(h.agent.injected[0].content[0].text, /本地窗口收到建议/);
  } finally { h.cleanup(); }
});

test('已注入但尚未被主模型取用的建议：切 DS 无 token 时撤回并暂存，切回本地继续有效', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('自动建议尚未消费的测试任务') });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 1 } });
    h.emitSession({ type: 'step/start', data: { turn: 1, step: 2 } });
    await once();
    const report = [...engine._debug.reports.values()][0];
    assert.equal(h.agent.injected.length, 1);
    assert.equal(report.delivery, 'agent_inject');
    const firstId = h.agent.injected[0].id;

    h.emitModelSelection({ provider: 'deepseek-account', model: DEEPSEEK });
    assert.equal(h.agent.injected.length, 0);
    assert.deepEqual(h.state.removedInbox, [firstId]);
    assert.equal(report.delivery, null);
    assert.equal(report.deliveredAt, null);
    assert.ok(report.withdrawnAt);
    assert.ok(report.heldAt);
    assert.equal(engine.statusForSession(h.session.id).active, true);

    h.emitModelSelection({ provider: 'qwen4-35b-a3b-ud-iq4xs', model: IQ4 });
    assert.equal(h.agent.injected.length, 1);
    assert.notEqual(h.agent.injected[0].id, firstId);
    assert.equal(report.delivery, 'agent_inject');
    assert.ok(report.deliveredAt);
    assert.equal(report.heldAt, null);
    assert.equal(engine.statusForSession(h.session.id).active, true);
  } finally { h.cleanup(); }
});

test('主控主动调用工具：完整参数生成五段请求，冷却期复用最近建议而不重复消耗', async () => {
  const h = makeHarness({ status: 'running' });
  try {
    const engine = h.start();
    h.emitSession({ type: 'turn/start', data: { turn: 1 } });
    h.emitSession({ type: 'user/message', data: userMessage('给一个复杂问题提供可行方案。') });
    const args = {
      trigger: 'contradiction',
      task_background: '用户要求解释一个复杂方案的矛盾之处并给出路线；目前已经读完全部需求，完成需求梳理。',
      work_done: '已推导两种方案，并验证了第一种方案在边界情况下会得到相反结论，尚无法定位假设冲突。',
      blocker: '两个已验证结论互相矛盾，不确定是哪一个前提错误，需要方案纠错与关键检查点。',
      help_type: '方案纠错',
    };
    const value = await h.tools[0].execute(args, { agent: h.agent });
    assert.equal(value.ok, true);
    assert.match(value.guidance, /先检查配置/);
    assert.equal(h.state.helperCalls, 1);
    assert.equal(h.agent.injected.length, 0);
    assert.match(h.state.prompts[0], /矛盾或漏洞无法修复/);
    assert.match(h.state.prompts[0], /已推导两种方案/);
    const report = engine.reportById(value.report_id);
    assert.equal(report.triggerSource, 'tool');
    assert.equal(report.delivery, 'tool_result');
    assert.ok(fs.existsSync(report.filePath));
    assert.equal(engine.statusForSession(h.session.id).phase, 'replied');

    const reused = await h.tools[0].execute(args, { agent: h.agent });
    assert.equal(reused.reused, true);
    assert.equal(h.state.helperCalls, 1);
    await assert.rejects(() => h.tools[0].execute({ ...args, blocker: '' }, { agent: h.agent }), /参数不完整/);
  } finally { h.cleanup(); }
});
