// 协同引擎：按会话门控、自动卡壳检测、主模型主动求助工具、辅助模型调用，
// 以及每个触发对应的本地压缩记录文件。
//
// 关键约束：
// 1) 只对配置白名单里的本地模型激活；默认精确匹配两个 Qwen4 模型 ID。
// 2) DeepSeek 主导的会话不注入规则、不暴露工具、不显示协同状态、不调用辅助模型。
// 3) 辅助模型只给针对性建议；建议是参考，不代替主模型继续独立推理。
// 4) 不伪造隐藏思维链；上下文只压缩 DSH 可见的会话消息、推理流和工具轨迹。

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveConfig } from './config.js';
import { isLocalModelId, localModelLabel, normalizeModelId } from './models.js';
import {
  analyzeReasoning,
  countCorrectionSignals,
  toolCallSignature,
} from './detect.js';
import {
  buildAutoSections,
  buildGuidanceMessageText,
  buildPrimaryGuidance,
  buildToolSections,
  clipText,
  contentReasoning,
  formatReportMarkdown,
  formatRequestPrompt,
  messageText,
  reportStatusText,
  summarizeVisibleHistory,
  triggerLabel,
} from './prompt.js';
import { callHelper as defaultCallHelper } from './helper.js';

export const COLLAB_TOOL_NAME = 'request_collaboration';

const TRIGGER_VALUES = ['self_correction', 'step_limit', 'capability_boundary', 'contradiction', 'stagnation', 'other'];
const HELP_TYPE_VALUES = ['思路提示', '方案纠错', '信息补充'];

const PHASE_LABELS = Object.freeze({
  inactive: '未激活',
  standby: '协同待命',
  observing: '协同观察中',
  helping: '正在调用协同模型补充思路',
  replied: '协同建议已返回',
  continued: '主模型已继续处理',
  settled: '本轮协同已结束',
  error: '协同调用失败',
});

function errorText(error) {
  return String(error?.message ?? error ?? '未知错误');
}

function nowStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeFilenamePart(value) {
  return String(value ?? '').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 30) || '协同';
}

function isString(value, min = 1, max = 100000) {
  return typeof value === 'string' && value.trim().length >= min && value.length <= max;
}

/**
 * 创建协同引擎。index.js 负责注册工具/提示词/路由并启动它；测试可以传 deps.callHelper 与 now。
 * @param {object} ctx DSH Host 上下文
 * @param {object} rawConfig 用户覆盖配置
 * @param {{callHelper?: Function, now?: () => number}} deps
 */
export function createCollabEngine(ctx, rawConfig = {}, deps = {}) {
  const cfg = resolveConfig(rawConfig);
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const helperCaller = typeof deps.callHelper === 'function' ? deps.callHelper : defaultCallHelper;
  const sessions = new Map();
  const reports = new Map();
  let timer = null;
  let disposed = false;
  let started = false;

  const warn = (...args) => {
    try { ctx.logger?.warn?.(...args); } catch { /* 日志不是功能路径，不能影响会话 */ }
  };

  function ensureRuntime(session, agent = null) {
    const sid = String(session.id);
    let rt = sessions.get(sid);
    if (!rt) {
      rt = {
        session,
        agent: agent ?? null,
        selectedModel: '',
        selectedProvider: '',
        provider: '',
        model: '',
        modelLabel: '',
        active: false,
        phase: 'inactive',
        detail: '',
        updatedAt: now(),
        turn: 0,
        step: 0,
        turnStartedAt: 0,
        stepsThisTurn: 0,
        callsThisTurn: 0,
        flags: new Set(),
        attempts: new Map(),
        toolCalls: new Map(),
        failedToolSignatures: new Map(),
        correctionSignals: 0,
        lastReport: null,
        lastGuidance: '',
        lastGuidanceReportId: null,
        cooldownUntil: 0,
        runToken: 0,
        inFlight: null,
        toolDisposer: null,
        // 仅用于“已触发协同、但模型选择暂切到云端”的延迟停用保护。
        deferredCloud: null,
        heldGuidance: null,
      };
      sessions.set(sid, rt);
    } else if (agent) {
      rt.agent = agent;
    }
    if (agent?.session) rt.session = agent.session;
    return rt;
  }

  function readSelection(agent, session) {
    try {
      const current = agent?.model?.current?.();
      if (current && typeof current === 'object') return current;
    } catch { /* 使用会话头作为后备 */ }
    try {
      const config = session?.requestHeader?.()?.config;
      if (config && typeof config === 'object') return config;
    } catch { /* 无法读取时视为尚未选择 */ }
    return null;
  }

  function setPhase(rt, phase, detail = '') {
    rt.phase = phase;
    rt.detail = detail;
    rt.updatedAt = now();
  }

  /** 当前步骤真正发请求所用的模型；切换选择后、下一步请求头写入前仍是上一步的本地模型。 */
  function currentStepModel(rt) {
    try {
      const fromHeader = normalizeModelId(rt.session?.requestHeader?.()?.config?.model);
      if (fromHeader) return fromHeader;
    } catch { /* 使用当前选择作为后备 */ }
    return normalizeModelId(rt.selectedModel ?? rt.model);
  }

  /** 真正代表云端模型已经发生输入/输出 token 的 chunk；流开始/仅有空块不算。 */
  function isTokenActivityChunk(chunk) {
    if (!chunk || typeof chunk !== 'object') return false;
    if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
      && typeof chunk.text === 'string' && chunk.text.length > 0) return true;
    if (chunk.type === 'tool-call-delta'
      && ((typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0) || !!chunk.name)) return true;
    if (chunk.type === 'usage') {
      const u = chunk.usage ?? {};
      return [u.inputTokens, u.outputTokens, u.totalTokens].some(value => Number(value) > 0);
    }
    if (chunk.type === 'block-end' && chunk.block) {
      const b = chunk.block;
      if ((b.type === 'text' || b.type === 'reasoning') && typeof b.text === 'string' && b.text.length > 0) return true;
      if (b.type === 'tool-call') return true;
    }
    return false;
  }

  function guidanceMessageFor(report, guidance) {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: buildGuidanceMessageText(report, guidance) }],
      source: { kind: 'strata-collab', form: 'notice', summary: '协同建议已返回，待主控验证' },
    };
  }

  function reportAwaitingGuidance(report) {
    return !!(report && report.status === 'replied' && report.delivery === 'agent_inject'
      && report.deliveredAt && !report.guidanceConsumedAt);
  }

  function hasPendingCollaboration(rt) {
    return !!(rt.inFlight || rt.heldGuidance || reportAwaitingGuidance(rt.lastReport));
  }

  function dropLocalTool(rt) {
    const dispose = rt.toolDisposer;
    rt.toolDisposer = null;
    if (typeof dispose === 'function') {
      try { dispose(); } catch { /* Agent 已释放时其作用域内注册也已自动展开 */ }
    }
  }

  // request_collaboration 只在本地主模型自己的 agent.ctx 里注册（不是全局注册）。
  // 这样 DeepSeek 会话的工具表中根本不会出现该工具，不存在“先暴露再隐藏”的时序窗口。
  function ensureLocalTool(rt) {
    if (rt.toolDisposer || !rt.active) return;
    const agent = rt.agent ?? ctx.agents?.get?.(rt.session?.id);
    if (!agent) return;
    try {
      const register = agent.ctx?.tools?.register;
      if (typeof register !== 'function') return;
      rt.agent = agent;
      rt.toolDisposer = register(toolDefinition);
    } catch (error) {
      warn('[strata-collab] 无法为本地会话注册协同工具', errorText(error));
    }
  }

  function abortInflight(rt, reason) {
    rt.runToken += 1;
    const run = rt.inFlight;
    if (run) {
      run.cancelReason = reason;
      rt.inFlight = null;
      try { run.controller.abort(new Error(reason)); } catch { /* 取消是协作式的 */ }
    }
    rt.attempts.clear();
    rt.toolCalls.clear();
    rt.flags.clear();
    rt.failedToolSignatures.clear();
  }

  /**
   * 已触发的协同不能只因模型选择变成 DeepSeek 就被切断。
   * 先把自动注入但尚未取用的建议从 inbox 撤回并暂存；仍在途的辅助请求继续。
   */
  function withdrawGuidanceToHeld(rt, report) {
    if (!reportAwaitingGuidance(report)) return false;
    let removed = false;
    try {
      removed = rt.agent?.inbox?.remove?.(report.guidanceMessageId) === true;
    } catch (error) {
      warn('[strata-collab] 切换模型时撤回待取用建议失败', errorText(error));
    }
    if (!removed) return false;
    report.withdrawnAt = now();
    report.heldAt = report.heldAt ?? report.withdrawnAt;
    report.delivery = null;
    report.deliveredAt = null;
    report.guidanceMessageId = null;
    rt.heldGuidance = { reportId: report.id };
    persistReport(report);
    return true;
  }

  /** 本地选择恢复且云端尚未产生 token：重新投递暂存建议。 */
  function deliverHeldGuidance(rt, report) {
    if (!report || report.status !== 'replied' || !report.reply?.text) return false;
    const agent = rt.agent ?? ctx.agents?.get?.(rt.session?.id);
    if (!agent || typeof agent.inject !== 'function') return false;
    const message = guidanceMessageFor(report, report.reply.text);
    agent.inject(message);
    report.guidanceMessageId = message.id;
    report.delivery = 'agent_inject';
    report.deliveredAt = now();
    report.guidanceConsumedAt = null;
    report.heldAt = null;
    rt.heldGuidance = null;
    rt.lastGuidance = report.reply.text;
    rt.lastGuidanceReportId = report.id;
    setPhase(rt, 'replied', '协同建议已返回，已注入下一步上下文');
    persistReport(report);
    return true;
  }

  function enterDeferredCloud(rt, nextModel, nextProvider) {
    if (rt.deferredCloud) return;
    rt.active = false;
    dropLocalTool(rt);
    const report = rt.lastReport;
    if (reportAwaitingGuidance(report)) withdrawGuidanceToHeld(rt, report);
    // 只停止本地卡壳计数与自动触发；绝不 abort rt.inFlight，也不递增 runToken。
    rt.attempts.clear();
    rt.flags.clear();
    rt.toolCalls.clear();
    rt.failedToolSignatures.clear();
    rt.deferredCloud = { since: now(), model: nextModel, provider: nextProvider };
    if (rt.inFlight) {
      rt.detail = '模型选择暂切到非本地；在途协同继续，检测到云端实际输入/输出 token 才中止';
      rt.updatedAt = now();
    } else {
      setPhase(rt, 'replied', '协同建议已返回，暂缓交付；等待本地模型恢复或云端实际 token 判定');
    }
  }

  function resumeLocalFromDeferred(rt, nextModel, nextProvider) {
    rt.deferredCloud = null;
    rt.active = true;
    rt.model = nextModel;
    rt.provider = nextProvider;
    rt.modelLabel = localModelLabel(nextModel);
    ensureLocalTool(rt);
    const held = rt.heldGuidance;
    rt.heldGuidance = null;
    if (held) {
      const report = reports.get(held.reportId);
      if (!deliverHeldGuidance(rt, report)) rt.heldGuidance = held;
    }
    if (rt.inFlight) {
      rt.detail = '本地模型已恢复，协同请求继续中';
      rt.updatedAt = now();
    }
  }

  /** 云端确实发生 token I/O，或本轮自然结束：终止在途协同并作废尚未取用的建议。 */
  function finalizeDeferredCloud(rt, reason) {
    if (!rt.deferredCloud) return;
    const report = rt.lastReport;
    if (report) {
      if (reportAwaitingGuidance(report)) {
        try { rt.agent?.inbox?.remove?.(report.guidanceMessageId); } catch { /* 预步骤过滤器仍会拦住非本地步骤 */ }
        report.withdrawnAt = report.withdrawnAt ?? now();
        report.heldAt = report.heldAt ?? report.withdrawnAt;
        report.delivery = null;
        report.deliveredAt = null;
        report.guidanceMessageId = null;
      }
      if (report.status === 'replied' && !report.continuedAt) {
        report.status = 'cancelled';
        report.error = reason;
        report.finishedAt = now();
        persistReport(report);
      }
    }
    rt.deferredCloud = null;
    rt.active = false;
    rt.heldGuidance = null;
    dropLocalTool(rt);
    abortInflight(rt, reason);
    rt.lastGuidance = '';
    rt.lastGuidanceReportId = null;
    rt.lastReport = null;
    rt.turn = 0;
    rt.step = 0;
    rt.turnStartedAt = 0;
    rt.stepsThisTurn = 0;
    rt.callsThisTurn = 0;
    rt.correctionSignals = 0;
    rt.cooldownUntil = 0;
    setPhase(rt, 'inactive', '');
  }

  function applySelection(rt, selection) {
    const nextModel = normalizeModelId(selection?.model);
    const nextProvider = String(selection?.provider ?? '');
    const nextActive = cfg.enabled && isLocalModelId(nextModel, cfg.targetModels);
    const modelChanged = rt.model !== nextModel;

    rt.selectedModel = nextModel;
    rt.selectedProvider = nextProvider;

    if (nextActive) {
      if (rt.deferredCloud) {
        // 没有实际云端 token 的“切过去又切回来”不打断在途协同，也不丢弃暂停的建议。
        resumeLocalFromDeferred(rt, nextModel, nextProvider);
        return;
      }
      if (!rt.active || modelChanged) {
        abortInflight(rt, '主模型切换或重新激活，旧协同上下文已失效');
        rt.turn = 0;
        rt.step = 0;
        rt.stepsThisTurn = 0;
        rt.callsThisTurn = 0;
        rt.correctionSignals = 0;
        rt.cooldownUntil = 0;
        rt.lastGuidance = '';
        rt.lastGuidanceReportId = null;
        rt.lastReport = null;
        rt.heldGuidance = null;
        rt.active = true;
        rt.model = nextModel;
        rt.provider = nextProvider;
        rt.modelLabel = localModelLabel(nextModel);
        const running = rt.agent?.status === 'running';
        rt.turnStartedAt = running ? now() : 0;
        setPhase(rt, running ? 'observing' : 'standby', running ? '协同观察中' : '协同待命');
      } else {
        rt.model = nextModel;
        rt.provider = nextProvider;
        rt.modelLabel = localModelLabel(nextModel);
      }
      rt.active = true;
      ensureLocalTool(rt);
      return;
    }

    // 选择变成非本地模型：先只关闭“下一步本地暴露”（系统提示/工具/自动触发）。
    // 若有在途求助或尚未取用的自动建议，则延迟停用；其他情形照常立即 inactive。
    if (rt.active) {
      if (hasPendingCollaboration(rt)) {
        enterDeferredCloud(rt, nextModel, nextProvider);
        return;
      }
      abortInflight(rt, '主模型已切换到非本地模型');
      rt.active = false;
      rt.turnStartedAt = 0;
      rt.lastGuidance = '';
      rt.lastGuidanceReportId = null;
      rt.lastReport = null;
      rt.heldGuidance = null;
      rt.attempts.clear();
      rt.toolCalls.clear();
      rt.flags.clear();
      rt.failedToolSignatures.clear();
      setPhase(rt, 'inactive', '');
      dropLocalTool(rt);
      return;
    }

    // 本来就没有本地协同（例如新开的 DeepSeek 窗口/会话）：该会话保持 inactive，
    // 不触碰其他会话的任何状态。
    rt.active = false;
    dropLocalTool(rt);
    if (!rt.deferredCloud) setPhase(rt, 'inactive', '');
  }

  function reportDirectory(rt) {
    if (cfg.report.root) return path.resolve(cfg.report.root);
    let cwd = '';
    try { cwd = ctx.get?.('workingDirectory')?.get?.(rt.session) ?? ''; } catch { /* 使用 header.cwd */ }
    if (!cwd) cwd = String(rt.session?.header?.cwd ?? '').trim();
    if (!cwd) cwd = process.cwd();
    return path.resolve(cwd, cfg.report.directory);
  }

  function persistReport(report) {
    report.updatedAt = now();
    if (!report.filePath) return;
    try {
      fs.mkdirSync(path.dirname(report.filePath), { recursive: true });
      const tmp = `${report.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      fs.writeFileSync(tmp, formatReportMarkdown(report), 'utf8');
      fs.renameSync(tmp, report.filePath);
      report.fileError = '';
    } catch (error) {
      report.fileError = errorText(error);
      try { if (typeof tmp === 'string' && fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 清理失败不覆盖真实错误 */ }
      warn('[strata-collab] 无法写入协同沟通记录文件', report.fileError);
    }
  }

  function reportUrl(report) {
    return `/api/strata-collab/report?id=${encodeURIComponent(report.id)}`;
  }

  function reportPublic(report) {
    if (!report) return null;
    return {
      id: report.id,
      name: report.fileName,
      url: reportUrl(report),
      createdAt: report.createdAt,
      updatedAt: report.updatedAt,
      status: report.status,
      statusLabel: reportStatusText(report),
      path: report.filePath,
      fileError: report.fileError || null,
    };
  }

  function createReport(rt, spec) {
    const createdAt = now();
    const id = randomUUID();
    const fileName = `协同沟通记录_${nowStamp(createdAt)}_${safeFilenamePart(triggerLabel(spec.kind))}_${id.slice(0, 8)}.md`;
    let filePath = '';
    try { filePath = path.join(reportDirectory(rt), fileName); } catch (error) { warn('[strata-collab] 无法解析报告目录', errorText(error)); }
    const report = {
      id,
      sessionId: String(rt.session?.id ?? ''),
      createdAt,
      updatedAt: createdAt,
      status: 'requested',
      triggerKind: spec.kind,
      triggerSource: spec.source,
      triggerLabel: triggerLabel(spec.kind),
      triggerDetail: clipText(spec.detail, 500),
      primaryModel: rt.model,
      primaryLabel: rt.modelLabel,
      helperLabel: cfg.helper.displayName,
      helperModel: cfg.helper.model,
      sections: spec.sections,
      contextInfo: spec.contextInfo ?? null,
      reply: null,
      error: null,
      deliveredAt: null,
      delivery: null,
      deliveryError: null,
      guidanceMessageId: null,
      guidanceConsumedAt: null,
      heldAt: null,
      withdrawnAt: null,
      continuedAt: null,
      turnEndedAt: null,
      turnEndReason: null,
      finishedAt: null,
      fileName,
      filePath,
      fileError: '',
      // 内部生命周期字段，不进入 HTTP 状态或模型提示。
      turn: rt.turn,
      runToken: rt.runToken,
    };
    reports.set(id, report);
    rt.lastReport = report;
    persistReport(report);
    return report;
  }

  function currentLiveReasoning(rt) {
    const attempts = [...rt.attempts.values()];
    if (!attempts.length) return '';
    return attempts.slice(-1)[0].reasoning ?? '';
  }

  function summarizeContext(rt) {
    try {
      const messages = typeof rt.session?.deriveMessages === 'function' ? rt.session.deriveMessages() : [];
      return summarizeVisibleHistory(messages, {
        ...cfg.context,
        liveReasoning: currentLiveReasoning(rt),
      });
    } catch (error) {
      warn('[strata-collab] 读取会话可见历史失败，使用最小上下文', errorText(error));
      return {
        task: '（会话历史读取失败；请以主控自述为准）',
        trajectory: '（无可用的自动轨迹摘要）',
        assistantCount: 0,
        assistantStepsShown: 0,
      };
    }
  }

  function contextInfoFrom(summary) {
    return {
      taskChars: String(summary.task ?? '').length,
      trajectoryChars: String(summary.trajectory ?? '').length,
      assistantCount: summary.assistantCount ?? 0,
      source: 'DSH 可见会话轨迹与当前可见推理流（不包含未暴露的隐藏思维链）',
    };
  }

  function buildSpec(rt, args, { source, kind, detail }) {
    const summary = summarizeContext(rt);
    const sections = source === 'tool'
      ? buildToolSections({
          primaryLabel: rt.modelLabel,
          primaryModel: rt.model,
          args,
          contextSummary: summary,
        })
      : buildAutoSections({
          primaryLabel: rt.modelLabel,
          primaryModel: rt.model,
          kind,
          detail,
          contextSummary: summary,
          steps: rt.stepsThisTurn,
        });
    return {
      source,
      kind,
      detail,
      sections,
      contextInfo: contextInfoFrom(summary),
    };
  }

  function toolSummaryValue(result, report) {
    return {
      ok: true,
      guidance: String(result.guidance ?? ''),
      report_id: String(report?.id ?? ''),
      report_file: String(report?.fileName ?? ''),
      reused: result.reused === true,
      note: String(result.note ?? ''),
    };
  }

  function renderToolResult(_args, value) {
    const lines = [];
    if (value.note) lines.push(value.note, '');
    lines.push(value.guidance);
    lines.push('', '---', '以上是辅助模型的针对性建议，不是已验证的最终答案。请继续独立推导、验证并整合；最终结果由你负责。');
    if (value.report_file) lines.push(`（本次沟通已压缩保存为本地文件：${value.report_file}）`);
    return [{ type: 'text', text: lines.join('\n') }];
  }

  const toolDefinition = {
    name: COLLAB_TOOL_NAME,
    description: [
      '向辅助 AI 模型 DeepSeek 请求卡点协同（仅本地主模型可用）。',
      '当你连续多轮自我修正无进展、推理步骤超过阈值、判断超出自身能力、或发现无法自行修复的矛盾/漏洞时必须调用。',
      '它会按标准五段格式发送：身份说明、任务背景、已做工作、具体卡点、输出要求，并自动压缩附上 DSH 可见的近期轨迹。',
      '工具只返回针对性建议与关键思路；收到后必须继续独立推导验证，不得照搬。正常任务不要向用户提及辅助模型。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        trigger: {
          type: 'string',
          enum: TRIGGER_VALUES,
          description: '最符合的触发条件：self_correction=连续自我修正；step_limit=步数超过阈值；capability_boundary=能力边界；contradiction=矛盾/漏洞无法修复；stagnation=重复/原地踏步；other=其他明确卡点。',
        },
        task_background: {
          type: 'string',
          description: '复述原始用户需求与当前完成进度；要足够具体，让辅助模型无需追问就能理解任务。',
        },
        work_done: {
          type: 'string',
          description: '已完成的推理、验证过的方案、得出的中间结论和已尝试的失败路径；不要只写空泛的“试过了”。',
        },
        blocker: {
          type: 'string',
          description: '精准说明卡壳位置、无法推进的原因，以及希望得到思路提示、方案纠错还是信息补充。',
        },
        help_type: {
          type: 'string',
          enum: HELP_TYPE_VALUES,
          description: '最需要的主要支持类型。',
        },
      },
      required: ['trigger', 'task_background', 'work_done', 'blocker', 'help_type'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          guidance: { type: 'string' },
          report_id: { type: 'string' },
          report_file: { type: 'string' },
          reused: { type: 'boolean' },
          note: { type: 'string' },
        },
        required: ['ok', 'guidance', 'report_id', 'report_file'],
      },
      render: renderToolResult,
    },
    // 辅助模型调用最长 helper.timeoutMs；给工具执行器留 5 秒收尾空间。
    timeoutMs: Math.max(1000, cfg.helper.timeoutMs + 5000),
    async execute(args, exec) {
      const agent = exec?.agent;
      if (!agent?.session) throw new Error('request_collaboration 只能在本地主模型会话内调用');
      const sid = String(agent.session.id);
      let rt = sessions.get(sid);
      if (!rt) rt = ensureRuntime(agent.session, agent);
      if (!rt?.active) throw new Error('当前会话不是启用协同的本地 Qwen 主模型，不能调用 request_collaboration');
      rt.agent = agent;

      const a = args && typeof args === 'object' ? args : {};
      const validation = [];
      if (!TRIGGER_VALUES.includes(a.trigger)) validation.push('trigger 不在允许的触发类型内');
      if (!HELP_TYPE_VALUES.includes(a.help_type)) validation.push('help_type 必须是 思路提示、方案纠错 或 信息补充');
      if (!isString(a.task_background, 8, 5000)) validation.push('task_background 缺失或过长');
      if (!isString(a.work_done, 8, 8000)) validation.push('work_done 缺失或过长');
      if (!isString(a.blocker, 8, 3000)) validation.push('blocker 缺失或过长');
      if (validation.length) throw new Error(`request_collaboration 参数不完整：${validation.join('；')}`);

      // 自动求助已在进行时，不重复调用辅助模型，直接等待并复用结果。
      if (rt.inFlight) {
        const previous = await rt.inFlight.promise;
        if (previous?.ok) return toolSummaryValue({ ...previous, reused: true, note: '已有协同请求正在处理/刚返回，复用同一份建议，未重复调用辅助模型。' }, previous.report);
        if (!rt.active) throw new Error('主模型已切换，协同建议不再适用');
      }

      if (rt.callsThisTurn >= cfg.trigger.maxCallsPerTurn) {
        if (rt.lastGuidance && reports.has(rt.lastGuidanceReportId)) {
          return toolSummaryValue({ guidance: rt.lastGuidance, reused: true, note: '本轮协同求助次数已达上限，复用最近一次建议；请先继续验证，不要立刻再次求助。' }, reports.get(rt.lastGuidanceReportId));
        }
        throw new Error('本轮协同求助次数已达上限，请先继续推理验证已有思路，不要立即再次求助');
      }

      // 冷却期内不重复消耗辅助模型 token；若已有最近建议则复用并明确说明。
      if (now() < rt.cooldownUntil && rt.lastGuidance && reports.has(rt.lastGuidanceReportId)) {
        return toolSummaryValue({ guidance: rt.lastGuidance, reused: true, note: '协同冷却中：刚刚已获得协同建议，这里复用最近建议，没有再次调用辅助模型。请先继续推理验证。' }, reports.get(rt.lastGuidanceReportId));
      }

      const spec = buildSpec(rt, a, {
        source: 'tool',
        kind: a.trigger,
        detail: `主控主动调用工具：${triggerLabel(a.trigger)}；需要：${a.help_type}`,
      });
      const result = await startHelp(rt, spec);
      if (!result.ok) throw new Error(`协同模型调用未完成：${result.error ?? '未知错误'}`);
      return toolSummaryValue(result, result.report);
    },
  };

  async function executeHelp(rt, run, agent, spec, report, runToken) {
    try {
      const prompt = formatRequestPrompt(report.sections);
      const reply = await helperCaller(ctx, cfg.helper, prompt, run.controller.signal);
      if (rt.runToken !== runToken || (!rt.active && !rt.deferredCloud)) {
        throw new Error(run.cancelReason || '主模型已切换或本轮任务已结束');
      }
      const guidance = clipText(reply.text, cfg.context.maxHelperReplyChars);
      if (!guidance) throw new Error('辅助模型返回了空建议');
      report.status = 'replied';
      report.replyAt = now();
      report.reply = {
        text: guidance,
        usage: reply.usage ?? null,
        finishReason: reply.finishReason ?? 'stop',
        truncated: reply.truncated === true,
        elapsedMs: Number.isFinite(reply.elapsedMs) ? reply.elapsedMs : null,
      };
      report.error = null;
      rt.lastGuidance = guidance;
      rt.lastGuidanceReportId = report.id;

      if (spec.source === 'auto') {
        if (!rt.active && rt.deferredCloud) {
          // 模型选择暂切到云端但还没产生实际 token：先保留建议，既不注入云端步骤，
          // 也不取消辅助请求的结果。切回本地可恢复投递；云端实际 token 后才作废。
          rt.heldGuidance = { reportId: report.id };
          report.heldAt = now();
          report.delivery = null;
          report.deliveredAt = null;
          setPhase(rt, 'replied', '协同建议已返回，暂缓交付；等待本地模型恢复或云端实际 token 判定');
        } else {
          if (typeof agent.inject !== 'function') throw new Error('当前 Agent 不支持在下一步注入上下文');
          const guidanceMessage = guidanceMessageFor(report, guidance);
          agent.inject(guidanceMessage);
          report.guidanceMessageId = guidanceMessage.id;
          report.deliveredAt = now();
          report.delivery = 'agent_inject';
          setPhase(rt, 'replied', '协同建议已返回，已注入下一步上下文');
        }
      } else {
        report.deliveredAt = now();
        report.delivery = 'tool_result';
        setPhase(rt, 'replied', '协同建议已返回');
      }
      persistReport(report);
      return { ok: true, guidance, report };
    } catch (error) {
      const cancelled = run.controller.signal.aborted || rt.runToken !== runToken || (!rt.active && !rt.deferredCloud);
      report.status = cancelled ? 'cancelled' : 'failed';
      report.error = cancelled ? (run.cancelReason || errorText(error)) : errorText(error);
      report.finishedAt = now();
      persistReport(report);
      if (rt.runToken === runToken && (rt.active || rt.deferredCloud)) {
        if (cancelled) setPhase(rt, 'standby', '协同请求已取消');
        else setPhase(rt, 'error', `协同调用失败：${report.error}`);
      }
      return { ok: false, cancelled, error: report.error, report };
    }
  }

  function startHelp(rt, spec) {
    const agent = rt.agent ?? ctx.agents?.get?.(rt.session?.id);
    if (!agent || !rt.active) return Promise.resolve({ ok: false, cancelled: true, error: '当前没有可用的本地主模型 Agent', report: null });
    const report = createReport(rt, spec);
    const run = { id: randomUUID(), controller: new AbortController(), cancelReason: '', promise: null };
    rt.inFlight = run;
    rt.callsThisTurn += 1;
    rt.cooldownUntil = now() + cfg.trigger.cooldownMs;
    rt.lastGuidance = '';
    rt.lastGuidanceReportId = null;
    setPhase(rt, 'helping', `正在调用协同模型补充思路：${spec.detail}`);
    const runToken = rt.runToken;
    run.promise = (async () => executeHelp(rt, run, agent, spec, report, runToken))()
      .finally(() => { if (rt.inFlight === run) rt.inFlight = null; });
    // 自动求助不等待；若调用者忘记处理拒绝，避免未处理拒绝噪声。executeHelp 本身已捕获。
    run.promise.catch(() => {});
    return run.promise;
  }

  function requestAuto(rt, kind, detail) {
    if (!rt.active || rt.flags.has(kind)) return;
    rt.flags.add(kind);
    if (!cfg.trigger.auto || disposed) return;
    if (rt.inFlight) return;
    if (rt.callsThisTurn >= cfg.trigger.maxCallsPerTurn) return;
    if (now() < rt.cooldownUntil) return;
    if (rt.agent?.status !== 'running') return;
    const spec = buildSpec(rt, null, { source: 'auto', kind, detail });
    void startHelp(rt, spec);
  }

  function analyzeAttempt(rt, attempt, force = false) {
    if (!rt.active || !attempt.reasoning) return;
    const length = attempt.reasoning.length;
    if (!force && length - attempt.lastAnalyzedLength < 512) return;
    if (length === attempt.lastAnalyzedLength) return;
    attempt.lastAnalyzedLength = length;
    const signals = analyzeReasoning(attempt.reasoning, {
      repetitionCount: cfg.trigger.repetitionCount,
    });
    // 单步内由当前可见流的计数直接判断；跨步骤累计在 assistant/message 提交后做一次，
    // 避免把同一段可见推理在 live 流和已提交消息里重复计数。
    if (signals.correctionRounds >= cfg.trigger.selfCorrectionRounds) {
      requestAuto(rt, 'self_correction', `第 ${attempt.step} 步的可见推理中已出现 ${signals.correctionRounds} 段自我否定/修正信号，仍未结束当前步骤`);
    }
    if (signals.repetition) {
      requestAuto(rt, 'repetition', `第 ${attempt.step} 步的可见推理出现重复片段：同一段约 40 字的规范化内容已出现至少 ${cfg.trigger.repetitionCount} 次（已忽略引用/代码原文），疑似原地踏步`);
    }
  }

  function handleTurnStart(rt, data) {
    if (!rt.active) return;
    abortInflight(rt, '新的轮次开始，旧协同上下文已失效');
    rt.turn = Number.isFinite(Number(data?.turn)) ? Number(data.turn) : rt.turn;
    rt.step = 0;
    rt.turnStartedAt = now();
    rt.stepsThisTurn = 0;
    rt.callsThisTurn = 0;
    rt.correctionSignals = 0;
    rt.lastGuidance = '';
    rt.lastGuidanceReportId = null;
    setPhase(rt, 'observing', '协同观察中');
  }

  function handleUserMessage(rt, data, event) {
    if (!rt.active || data?.source?.kind !== 'user') return;
    // DSH 的真实顺序是 turn/start → step/start → user/message。这里不能再清零
    // stepsThisTurn/steps：否则每个 turn 的第 1 步刚计上就被扣回 0，36 步会拖到第 37 步。
    // 轮次级计数统一由 turn/start 重置；新的人工补充仍保留同一轮计时与进度。
    rt.updatedAt = now();
    if (event?.time) rt.lastUserAt = event.time;
  }

  function handleStepStart(rt, data) {
    if (!rt.active) return;
    rt.turn = Number.isFinite(Number(data?.turn)) ? Number(data.turn) : rt.turn;
    rt.step = Number.isFinite(Number(data?.step)) ? Number(data.step) : rt.step;
    rt.stepsThisTurn += 1;
    if (rt.phase === 'standby' || rt.phase === 'settled' || rt.phase === 'error') {
      setPhase(rt, 'observing', '协同观察中');
    }
    if (rt.stepsThisTurn >= cfg.trigger.stepThreshold) {
      requestAuto(rt, 'step_limit', `本地模型在同一任务内已达到第 ${rt.stepsThisTurn} 个模型步骤（阈值 ${cfg.trigger.stepThreshold}，从该步起求助），尚未突破核心难点`);
    }
  }

  function handleAssistantMessage(rt, data, event) {
    if (!rt.active) return;
    // 某一步真正由云端模型产出时，不拿它的正文/推理当成本地主模型的进度或求助信号。
    const messageModel = normalizeModelId(data?.message?.source?.model) || normalizeModelId(rt.model);
    if (messageModel && !isLocalModelId(messageModel, cfg.targetModels)) return;
    const report = rt.lastReport;
    const guidanceWasAdmitted = report && (report.delivery === 'tool_result' || report.guidanceConsumedAt);
    if (report && report.deliveredAt && guidanceWasAdmitted && !report.continuedAt && rt.runToken === report.runToken) {
      report.continuedAt = now();
      persistReport(report);
      if (rt.active && rt.phase !== 'helping') setPhase(rt, 'continued', '主模型已收到建议并继续处理');
    }
    const reasoning = contentReasoning(data?.message?.content);
    if (!reasoning) return;
    const signals = countCorrectionSignals(reasoning);
    if (signals > 0) rt.correctionSignals += signals;
    if (!rt.flags.has('self_correction') && rt.correctionSignals >= cfg.trigger.selfCorrectionRounds) {
      requestAuto(rt, 'self_correction', `任务内累计可见自我否定/修正信号达到 ${rt.correctionSignals} 段（阈值 ${cfg.trigger.selfCorrectionRounds}），仍未见有效突破`);
    }
    if (!rt.flags.has('repetition')) {
      const analysis = analyzeReasoning(reasoning, { repetitionCount: cfg.trigger.repetitionCount });
      if (analysis.repetition) {
        requestAuto(rt, 'repetition', `助手第 ${rt.step} 步的可见推理/正文出现重复片段（至少 ${cfg.trigger.repetitionCount} 次），疑似原地踏步`);
      }
    }
  }

  function handleToolResult(rt, data) {
    if (!rt.active) return;
    const msg = data?.message;
    const callId = String(msg?.toolCallId ?? msg?.source?.callId ?? '');
    if (!callId) return;
    const call = rt.toolCalls.get(callId);
    if (!call) return;
    const isError = msg?.isError === true || data?.error !== undefined;
    if (isError) {
      const count = (rt.failedToolSignatures.get(call.signature) ?? 0) + 1;
      rt.failedToolSignatures.set(call.signature, count);
      if (count >= cfg.trigger.stagnantToolRepeats) {
        requestAuto(rt, 'tool_repeat', `相同工具调用“${call.name}”连续失败 ${count} 次（阈值 ${cfg.trigger.stagnantToolRepeats}），疑似方案不可行或参数未修正`);
      }
    } else {
      rt.failedToolSignatures.delete(call.signature);
      // 有成功的新工具结果，视为出现实际进展；连续自我否定计数重新开始。
      rt.correctionSignals = 0;
    }
  }

  function handleTurnEnd(rt, data, event) {
    if (!rt.active) {
      if (!rt.deferredCloud) return;
      rt.turnStartedAt = 0;
      const waiting = rt.lastReport && rt.lastReport.turn === rt.turn ? rt.lastReport : null;
      if (waiting && !waiting.turnEndedAt) {
        waiting.turnEndedAt = now();
        waiting.turnEndReason = data?.reason?.kind ?? 'unknown';
        persistReport(waiting);
      }
      // 这是因为本地主任务自然结束而失效，不是被“切模型选择”切断。
      finalizeDeferredCloud(rt, '本地主任务本轮已结束，未取用的协同建议失效');
      return;
    }
    rt.turnStartedAt = 0;
    const currentReport = rt.lastReport && rt.lastReport.turn === rt.turn ? rt.lastReport : null;
    abortInflight(rt, '本轮已结束，旧协同上下文已失效');
    rt.attempts.clear();
    if (currentReport) {
      if (!currentReport.turnEndedAt) {
        currentReport.turnEndedAt = now();
        currentReport.turnEndReason = data?.reason?.kind ?? 'unknown';
        persistReport(currentReport);
      }
      setPhase(rt, 'settled', `本轮已结束：${data?.reason?.kind ?? 'unknown'}`);
    } else if (rt.phase !== 'error') {
      setPhase(rt, 'standby', '协同待命');
    }
  }

  function onSessionEvent(session, event) {
    if (disposed || !session || !event) return;
    try {
      const sid = String(session.id);
      if (event.type === 'model/selection') {
        const agent = ctx.agents?.get?.(sid) ?? sessions.get(sid)?.agent ?? null;
        const rt = ensureRuntime(session, agent);
        applySelection(rt, event.data);
        return;
      }
      const rt = sessions.get(sid);
      if (!rt) return;
      if (event.type === 'turn/start') handleTurnStart(rt, event.data);
      else if (event.type === 'user/message') {
        // 自动求助的提示通过 agent.inject 排队；只有它真正以 user/message 进入某个步骤后，
        // 后续 assistant/message 才能证明“主模型在看到建议之后继续处理”。
        if (event.data?.source?.kind === 'strata-collab' && rt.lastReport?.guidanceMessageId === event.data?.id) {
          if (!rt.lastReport.guidanceConsumedAt) {
            rt.lastReport.guidanceConsumedAt = now();
            persistReport(rt.lastReport);
          }
        }
        handleUserMessage(rt, event.data, event);
      }
      else if (event.type === 'step/start') handleStepStart(rt, event.data);
      else if (event.type === 'assistant/message') handleAssistantMessage(rt, event.data, event);
      else if (event.type === 'tool/call') {
        if (!rt.active) return;
        const callId = String(event.data?.callId ?? '');
        if (!callId) return;
        rt.toolCalls.set(callId, {
          name: String(event.data?.name ?? ''),
          signature: toolCallSignature(event.data?.name, event.data?.arguments),
        });
        if (rt.toolCalls.size > 160) rt.toolCalls.delete(rt.toolCalls.keys().next().value);
      } else if (event.type === 'tool/result') {
        handleToolResult(rt, event.data);
      } else if (event.type === 'turn/end') {
        handleTurnEnd(rt, event.data, event);
      }
    } catch (error) {
      warn('[strata-collab] 会话事件处理失败（已隔离，不影响主流程）', errorText(error));
    }
  }

  function onAgentCreated(payload) {
    if (disposed) return;
    try {
      const agent = payload?.agent;
      if (!agent?.session) return;
      const rt = ensureRuntime(agent.session, agent);
      applySelection(rt, readSelection(agent, agent.session));
    } catch (error) {
      warn('[strata-collab] 新会话协同初始化失败（已隔离）', errorText(error));
    }
  }

  function onAgentDisposed(payload) {
    try {
      const sid = String(payload?.agent?.session?.id ?? payload?.agent?.id ?? '');
      const rt = sessions.get(sid);
      if (!rt) return;
      abortInflight(rt, 'Agent 已释放');
      rt.agent = null;
      rt.toolDisposer = null; // agent.ctx 内注册的工具随 Agent 处置自动回收
      rt.active = false;
      rt.deferredCloud = null;
      rt.heldGuidance = null;
      // 不从 reports 删除：已生成的压缩记录仍可由旧标签页/状态 URL 读取，直到 Host 进程结束。
      setPhase(rt, 'inactive', '');
    } catch (error) {
      warn('[strata-collab] Agent 释放清理失败（已隔离）', errorText(error));
    }
  }

  function onAssistantStream(payload) {
    if (disposed) return;
    try {
      const agent = payload?.agent;
      const frame = payload?.frame;
      const sid = String(agent?.session?.id ?? agent?.id ?? '');
      const rt = sessions.get(sid);
      if (!rt || (!rt.active && !rt.deferredCloud) || !agent || !frame) return;
      const key = String(frame.attemptId ?? '');
      if (!key) return;

      // 延迟停用的“探针”分支：在模型选择已切到云端但尚未发生实际 token I/O 时，
      // 不分析卡壳，只等待某个真正由非本地模型发起的步骤吐出第一段 token。
      if (!rt.active && rt.deferredCloud) {
        let probe = rt.attempts.get(key);
        if (!probe) {
          probe = {
            attemptId: key, revision: frame.revision, turn: frame.turn, step: frame.step,
            startedAt: now(), reasoning: '', text: '', lastAnalyzedLength: 0,
            model: currentStepModel(rt),
          };
          rt.attempts.set(key, probe);
        }
        if (frame.type === 'chunk') {
          const actualModel = probe.model || currentStepModel(rt);
          if (!isLocalModelId(actualModel, cfg.targetModels) && isTokenActivityChunk(frame.chunk)) {
            finalizeDeferredCloud(rt, `检测到云端模型 ${actualModel || '非本地模型'} 已实际输出/输入 token，中止在途协同并撤回未取用建议`);
          }
          return;
        }
        if (frame.type === 'end') rt.attempts.delete(key);
        return;
      }

      let attempt = rt.attempts.get(key);
      if (frame.type === 'start') {
        rt.attempts.set(key, {
          attemptId: key,
          revision: frame.revision,
          turn: frame.turn,
          step: frame.step,
          startedAt: now(),
          firstTokenAt: 0,
          reasoning: '',
          text: '',
          lastAnalyzedLength: 0,
          model: currentStepModel(rt),
        });
        if (rt.phase === 'standby' || rt.phase === 'settled') setPhase(rt, 'observing', '协同观察中');
        return;
      }
      if (!attempt) {
        attempt = {
          attemptId: key, revision: frame.revision, turn: frame.turn, step: frame.step,
          startedAt: now(), firstTokenAt: 0, reasoning: '', text: '', lastAnalyzedLength: 0,
          model: currentStepModel(rt),
        };
        rt.attempts.set(key, attempt);
      }
      // 若用户刚切回本地时旧的云端步骤还没结束，它的 token 不能触发本地自动求助。
      if (!isLocalModelId(attempt.model, cfg.targetModels)) {
        if (frame.type === 'end') rt.attempts.delete(key);
        return;
      }
      if (frame.type === 'chunk') {
        const chunk = frame.chunk;
        if (!chunk || typeof chunk !== 'object') return;
        // 加载/预填充/等待首 token 的时间不计入“思考卡住”的单步超时；
        // 从模型真正产生第一个可见 token 起才开始 generation 计时。
        if (!attempt.firstTokenAt && isTokenActivityChunk(chunk)) attempt.firstTokenAt = now();
        if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          attempt.reasoning += chunk.text;
          analyzeAttempt(rt, attempt, false);
        } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          attempt.text += chunk.text;
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'reasoning'
          && typeof chunk.block.text === 'string' && !attempt.reasoning) {
          attempt.reasoning = chunk.block.text;
          analyzeAttempt(rt, attempt, false);
        }
        return;
      }
      if (frame.type === 'end') {
        analyzeAttempt(rt, attempt, true);
        rt.attempts.delete(key);
      }
    } catch (error) {
      warn('[strata-collab] 可见推理流分析失败（已隔离）', errorText(error));
    }
  }

  function sweep() {
    if (disposed) return;
    try {
      const ts = now();
      for (const rt of sessions.values()) {
        if (!rt.active) continue;
        if (rt.turnStartedAt > 0 && !rt.flags.has('turn_timeout')
          && ts - rt.turnStartedAt >= cfg.trigger.turnTimeoutMs) {
          const elapsedMinutes = Math.max(1, Math.round((ts - rt.turnStartedAt) / 60000));
          requestAuto(rt, 'turn_timeout', `单轮回答已持续 ${elapsedMinutes} 分钟仍未结束，达到 ${Math.round(cfg.trigger.turnTimeoutMs / 60000)} 分钟阈值`);
        }
        if (rt.attempts.size === 0) continue;
        for (const attempt of rt.attempts.values()) {
          const elapsed = attempt.firstTokenAt > 0 ? ts - attempt.firstTokenAt : 0;
          if (!rt.flags.has('timeout') && attempt.firstTokenAt > 0 && elapsed >= cfg.trigger.reasoningTimeoutMs) {
            requestAuto(rt, 'timeout', `当前模型步骤从首个可见 token 起已持续 ${Math.round(elapsed / 1000)} 秒未结束，超过超时阈值 ${Math.round(cfg.trigger.reasoningTimeoutMs / 1000)} 秒（加载等待时间不计入）`);
          }
          if (!rt.flags.has('long_reasoning') && attempt.reasoning.length >= cfg.trigger.longReasoningChars) {
            requestAuto(rt, 'long_reasoning', `当前步骤可见推理已达约 ${attempt.reasoning.length} 字符，超过阈值 ${cfg.trigger.longReasoningChars}，疑似思维链过长`);
          }
          analyzeAttempt(rt, attempt, true);
        }
      }
    } catch (error) {
      warn('[strata-collab] 定时卡壳检测失败（已隔离）', errorText(error));
    }
  }

  function statusForSession(sessionId) {
    const sid = String(sessionId ?? '');
    const rt = sid ? sessions.get(sid) : null;
    if (!rt || (!rt.active && !rt.deferredCloud)) {
      return { version: 1, active: false, sessionId: sid || null, generatedAt: now() };
    }
    const report = rt.lastReport;
    return {
      version: 1,
      active: true,
      generatedAt: now(),
      sessionId: sid,
      model: rt.model,
      modelLabel: rt.modelLabel,
      phase: rt.phase,
      label: PHASE_LABELS[rt.phase] ?? PHASE_LABELS.standby,
      detail: rt.detail,
      updatedAt: rt.updatedAt,
      turn: rt.turn,
      step: rt.step,
      helper: { label: cfg.helper.displayName, model: cfg.helper.model },
      triggers: { ...cfg.trigger },
      deferredCloud: !!rt.deferredCloud,
      report: reportPublic(report),
    };
  }

  function reportById(id) {
    const report = reports.get(String(id ?? ''));
    return report ?? null;
  }

  function readReportMarkdown(id) {
    const report = reportById(id);
    if (!report?.filePath) return null;
    try { return fs.readFileSync(report.filePath, 'utf8'); } catch { return null; }
  }

  function start() {
    if (started || disposed) return;
    started = true;
    const guidance = buildPrimaryGuidance(cfg);

    // 全局系统提示段仍是每步按会话动态求值；未激活会话得到空字符串，不留下任何协同指令。
    ctx.systemPrompt.section({
      name: 'strata-collab:primary-guidance',
      order: 7600,
      interpolate: false,
      text: (context) => {
        const sid = String(context?.session?.id ?? '');
        return sid && sessions.get(sid)?.active ? guidance : '';
      },
    });

    ctx.on('agent/created', onAgentCreated);
    ctx.on('agent/disposed', onAgentDisposed);
    ctx.on('agent/assistant-stream', onAssistantStream);
    ctx.on('session/event', onSessionEvent);
    // 最底层防线：任何用非本地模型开始的步骤，都不允许消费本插件的自动求助注入。
    // 正常路径下切换选择时已把消息从 inbox 撤回；这里兜底处理极小概率的竞态/残余消息。
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      if (decision?.kind !== 'enter') return decision;
      const model = normalizeModelId(payload?.modelSelection?.model);
      if (model && isLocalModelId(model, cfg.targetModels)) return decision;
      const messages = decision.messages.filter(message => message?.source?.kind !== 'strata-collab');
      if (messages.length === decision.messages.length) return decision;
      return { ...decision, messages };
    });

    try {
      const agents = [...(ctx.agents?.list?.() ?? [])];
      for (const agent of agents) onAgentCreated({ agent });
    } catch (error) {
      warn('[strata-collab] 读取已存在 Agent 失败（已隔离）', errorText(error));
    }

    timer = setInterval(sweep, 1000);
    timer.unref?.();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer) { clearInterval(timer); timer = null; }
    for (const rt of sessions.values()) {
      abortInflight(rt, '协同插件已卸载或重载');
      dropLocalTool(rt);
      rt.active = false;
      rt.deferredCloud = null;
      rt.heldGuidance = null;
    }
  }

  return {
    start,
    dispose,
    statusForSession,
    reportById,
    readReportMarkdown,
    // 以下只供测试/诊断读取，不是模型接口。
    _debug: { sessions, reports, cfg, sweep, onSessionEvent, onAssistantStream, onAgentCreated },
  };
}
