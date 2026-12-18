// Real usage telemetry shared by every DSH window.
//
// Sources:
//   * live speed/current tokens: Strata's own /api/native state for local Qwen
//   * 24h history for every model: provider-reported TokenUsage on durable DSH
//     assistant/message events (the same usage the built-in DSH footer uses). Local
//     messages carry Strata's actual reported usage too, so both IQ3 and IQ4 history survive
//     model switches and DSH restarts.
//
// No token count or speed is invented. During a cloud step most providers report usage only
// when the step finishes; until then the UI says it is generating instead of showing a guess.
// Local decode/prefill speeds come directly from Strata's live metrics.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { LOCAL_MODELS, localModelId, normalizeModelId } from './models.js';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const KEEP_MS = 26 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
// 北京时间固定 UTC+8，无夏令时；周期边界不依赖运行机器本地时区。
const BEIJING_OFFSET_MS = 8 * HOUR_MS;
const MAX_SEEN_LOCAL = 4_000;
const STORE_VERSION = 3; // v3: 今日分钟桶 + 周/月所需的北京时间每日汇总 + 忽略已停用模型
const CLOUD_LABELS = Object.freeze({
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-chat': 'DeepSeek Chat',
  'deepseek-reasoner': 'DeepSeek Reasoner',
});

// 已停用、不需要再展示或计入 24h 的旧模型/辅助模型：
//   * LM Studio 的 Qwen3.5-9B（例如 qwen/qwen3.5-9b）
//   * Qwen4 的 compact / compaction 小模型（provider/model 都可能是 qwen4-35b-a3b-compact）
// 精确到模型/provider 名字特征，不按 kind 或任意 cloud 名过滤，不影响 DeepSeek 与本地 IQ3/IQ4。
export function isIgnoredUsageModel(provider, model) {
  const p = normalizeModelId(provider);
  const m = normalizeModelId(model);
  if (!m && !p) return false;
  if (/qwen3\.5-9b/.test(m) || /qwen3\.5-9b/.test(p)) return true;
  if (/compact(?:ion)?/.test(m) || /compact(?:ion)?/.test(p)) return true;
  return false;
}
const zstdDecompress = typeof zlib.zstdDecompress === 'function'
  ? promisify(zlib.zstdDecompress)
  : null;

/** 北京时间当天 00:00:00 对应的 UTC 毫秒时间戳。 */
export function beijingDayStart(ms) {
  return Math.floor((Number(ms) + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
}

/** 北京时间自然周（周一开始）的 00:00:00；周末结束后下周一 0 点自动切换。 */
export function beijingWeekStart(ms) {
  const dayStart = beijingDayStart(ms);
  const dayOfWeek = new Date(dayStart + BEIJING_OFFSET_MS).getUTCDay(); // 0=周日, 1=周一
  return dayStart - ((dayOfWeek + 6) % 7) * DAY_MS;
}

/** 北京时间当月 1 日 00:00:00。 */
export function beijingMonthStart(ms) {
  const local = new Date(Number(ms) + BEIJING_OFFSET_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - BEIJING_OFFSET_MS;
}

/** 北京时间月份下一个月 00:00:00。 */
export function beijingNextMonthStart(ms) {
  const local = new Date(Number(ms) + BEIJING_OFFSET_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - BEIJING_OFFSET_MS;
}

/** 北京时间日期键 YYYY-MM-DD（用作 daily 汇总的键）。 */
export function beijingDateKey(ms) {
  const d = new Date(Number(ms) + BEIJING_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** 当前北京时间下的日/周/月边界与最早仍需保留的日汇总键。 */
export function beijingPeriods(ms) {
  const dayStart = beijingDayStart(ms);
  const weekStart = beijingWeekStart(ms);
  const monthStart = beijingMonthStart(ms);
  const earliestStart = Math.min(weekStart, monthStart);
  return {
    dayStart,
    dayEnd: dayStart + DAY_MS,
    weekStart,
    weekEnd: weekStart + 7 * DAY_MS,
    monthStart,
    monthEnd: beijingNextMonthStart(ms),
    earliestStart,
    dayKey: beijingDateKey(dayStart),
    earliestKey: beijingDateKey(earliestStart),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const finiteNumber = (value) => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const iso = (value) => {
  const n = finiteNumber(value);
  return n === null ? null : new Date(n).toISOString();
};
const minuteOf = (ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const sourceKey = (kind, provider, model) => kind === 'local' ? `local:${model}` : `cloud:${provider}:${model}`;

/** DSH's own definition of a token delta (text, reasoning, or tool-call fragment). */
export function isTokenDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return typeof chunk.text === 'string' && chunk.text !== '';
    case 'tool-call-delta':
      return (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '') || chunk.name !== undefined;
    default:
      return false;
  }
}

/**
 * Reconstruct the first token timestamp from DSH's compact AssistantStreamRecord[].
 * Mirrors @deepseek-ai/dsh-llm assistantStreamFirstTokenTime without importing its runtime.
 */
export function firstTokenTime(stream) {
  if (!Array.isArray(stream)) return null;
  for (const record of stream) {
    if (!record || typeof record !== 'object') continue;
    if (record.type === 'chunk') {
      if (isTokenDelta(record.chunk) && finiteNumber(record.time) !== null) return record.time;
      continue;
    }
    if (!['text-chunks', 'reasoning-chunks', 'tool-call-chunks'].includes(record.type)) continue;
    const fragments = record.type === 'tool-call-chunks' ? record.args : record.texts;
    if (!Array.isArray(fragments) || finiteNumber(record.time0) === null) continue;
    if (record.type === 'tool-call-chunks' && record.name !== undefined) return record.time0;
    let time = record.time0;
    for (let i = 0; i < fragments.length; i++) {
      if (i > 0) time += finiteNumber(record.dt?.[i - 1]) ?? 0;
      if (fragments[i] !== '') return time;
    }
  }
  return null;
}

/**
 * Normalize the two provider usage shapes into the token categories shown in the UI.
 * In DSH's normalized TokenUsage, inputTokens is uncached input and cacheRead/Write are
 * separate. `totalTokens`, when supplied, is preferred; input is made consistent with it.
 */
export function usageNumbers(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const outputTokens = finiteNumber(usage.outputTokens) ?? 0;
  const cacheReadTokens = finiteNumber(usage.cacheReadTokens) ?? 0;
  const cacheWriteTokens = finiteNumber(usage.cacheWriteTokens) ?? 0;
  const reportedInput = finiteNumber(usage.inputTokens) ?? 0;
  const reportedTotal = finiteNumber(usage.totalTokens);
  const computedTotal = reportedInput + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens = reportedTotal === null ? computedTotal : Math.max(reportedTotal, computedTotal);
  const inputTokens = Math.max(0, totalTokens - outputTokens);
  if (totalTokens <= 0 && outputTokens <= 0) return null;
  return { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens };
}

export function friendlyModelLabel(kind, provider, model) {
  if (kind === 'local') return LOCAL_MODELS[normalizeModelId(model)]?.label ?? model;
  const id = normalizeModelId(model);
  return CLOUD_LABELS[id] ?? model ?? provider ?? '云端模型';
}

function emptyStats() {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, readTokens: 0, requests: 0, decodeMs: 0, promptMs: 0 };
}

function addStats(target, add) {
  for (const key of Object.keys(emptyStats())) target[key] += finiteNumber(add[key]) ?? 0;
}

function normalizeStats(stats) {
  const out = emptyStats();
  if (!stats || typeof stats !== 'object') return out;
  addStats(out, stats);
  return out;
}

function statsWithSpeed(stats) {
  const kind = stats?.kind;
  const s = normalizeStats(stats);
  return {
    ...s,
    avgOutputTokPerSec: s.decodeMs > 0 ? s.outputTokens / (s.decodeMs / 1000) : null,
    avgInputTokPerSec: kind === 'local' && s.promptMs > 0 ? s.readTokens / (s.promptMs / 1000) : null,
  };
}

function emptyStore() {
  return { version: STORE_VERSION, buckets: {}, daily: {}, models: {}, messageCursors: {}, seenLocal: [], lastBackfillAt: 0 };
}

/**
 * @param {object} options
 * @param {() => number} [options.now]
 * @param {string | null} [options.dataFile] null disables persistence
 * @param {string | null} [options.sessionsRoot] DSH session storage root for 24h cloud backfill
 * @param {string} [options.nativeURL]
 * @param {string} [options.eventsURL]
 * @param {boolean} [options.enableMonitor] materialize native Strata SSE telemetry
 * @param {boolean} [options.enableBackfill]
 * @param {number} [options.lookbackHours]
 */
export function createTelemetry(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const lookbackMs = Math.max(1, Number(options.lookbackHours) || 24) * HOUR_MS;
  const dataFile = options.dataFile === null ? null : options.dataFile;
  const sessionsRoot = options.sessionsRoot === undefined
    ? path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
    : options.sessionsRoot;
  const nativeURL = options.nativeURL || 'http://127.0.0.1:47831/api/native';
  const eventsURL = options.eventsURL || nativeURL.replace(/\/api\/native\/?$/, '/api/events');
  const enableMonitor = options.enableMonitor !== false;
  const enableBackfill = options.enableBackfill !== false && !!zstdDecompress;
  const saveDebounceMs = Math.max(50, Number(options.saveDebounceMs) || 1200);

  let store = emptyStore();
  let disposed = false;
  let saveTimer = null;
  let startTimer = null;
  let backfillRunning = false;
  let backfillPromise = null;
  let monitorLoopPromise = null;
  let monitorAbort = null;
  let localConnected = false;
  let lastNativeAt = 0;
  let lastLocalError = '';
  let lastBackfillError = '';
  let localLive = null;
  let lastLocalMeasure = null;
  let lastCloudMeasure = null;
  let lastStreamModel = null;
  const runningAgents = new Map(); // sessionId -> last activity time
  const activeStreams = new Map();
  const selectedModels = new Map(); // sessionId -> { provider, model }
  const lastStreamModels = new Map(); // sessionId -> { provider, model }
  const seenLocal = new Set();
  let runStartedAt = 0;
  let streamId = 0;
  let dirty = false;

  if (dataFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      if (parsed && (parsed.version === 2 || parsed.version === 3)
        && parsed.buckets && typeof parsed.buckets === 'object') {
        const loadedDaily = parsed.version >= 3 && parsed.daily
          && typeof parsed.daily === 'object' && !Array.isArray(parsed.daily)
          ? { ...parsed.daily } : null;
        store = {
          ...emptyStore(), ...parsed, version: STORE_VERSION,
          buckets: parsed.buckets || {}, models: parsed.models || {}, daily: loadedDaily || {},
          messageCursors: parsed.messageCursors || {},
        };
        if (!loadedDaily) {
          // v2 → v3 平滑迁移：先把旧分钟桶合并成每日总量（至少保住正在进行的今日/本周/本月），
          // 随后后台回填会从 DSH 日志补齐当前统计周期更早的日期。
          dailyFromBuckets();
          store.lastBackfillAt = 0; // 强制升级后的首次周期回填，而不是被旧 24h 回填时间跳过。
          dirty = true;
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try { fs.renameSync(dataFile, `${dataFile}.corrupt-${Date.now()}`); } catch { /* best effort; start with an empty store */ }
      }
    }
  }
  for (const id of Array.isArray(store.seenLocal) ? store.seenLocal : []) seenLocal.add(String(id));
  for (const [id, meta] of Object.entries(store.models || {})) {
    if (meta && meta.model) store.models[id] = meta;
  }
  prune();
  // 旧 usage.json 若含已停用模型，合并清理后延迟写回干净版本。
  if (dirty) scheduleSave();

  /** 从当前 buckets 重建 daily（迁移 v2 存储；不用于常规增量更新）。 */
  function dailyFromBuckets() {
    store.daily = {};
    for (const [minuteRaw, bucket] of Object.entries(store.buckets)) {
      const minute = Number(minuteRaw);
      if (!Number.isFinite(minute) || !bucket || typeof bucket !== 'object') continue;
      let total = 0;
      for (const [key, raw] of Object.entries(bucket)) {
        const meta = store.models[key];
        let ignored = meta ? isIgnoredUsageModel(meta.provider, meta.model) : false;
        if (!ignored) {
          const value = key.replace(/^(?:local|cloud):/, '');
          const pieces = value.split(':');
          ignored = isIgnoredUsageModel(pieces[0] ?? '', pieces.slice(1).join(':') || value);
        }
        if (!ignored) total += normalizeStats(raw).totalTokens;
      }
      if (total <= 0) continue;
      const key = beijingDateKey(minute);
      store.daily[key] = (finiteNumber(store.daily[key]) ?? 0) + total;
    }
  }

  function scheduleSave() {
    dirty = true;
    if (!dataFile || disposed || saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, saveDebounceMs);
    saveTimer.unref?.();
  }

  function saveNow(force = false) {
    if (!dataFile || (disposed && !force)) return;
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      store.version = STORE_VERSION;
      store.savedAt = now();
      store.seenLocal = [...seenLocal].slice(-MAX_SEEN_LOCAL);
      const tmp = `${dataFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
      fs.renameSync(tmp, dataFile);
      dirty = false;
    } catch (error) {
      lastBackfillError = `save: ${String(error?.message || error)}`;
    }
  }

  function prune() {
    const periods = beijingPeriods(now());
    // 分钟桶只保留北京时间“今天”的 24 小时，用于今日图表与实时 24h 统计。
    // 更早的日期已进入极小的 daily 汇总，不需要在内存中保留分钟级明细。
    for (const key of Object.keys(store.buckets)) {
      if (Number(key) < periods.dayStart || Number(key) >= periods.dayEnd) delete store.buckets[key];
    }
    // 周/月只用当前周期内（含跨月的本周起始日）的每日总量；其余删除，防内存增长。
    for (const key of Object.keys(store.daily)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < periods.earliestKey || key > periods.dayKey) {
        delete store.daily[key];
      }
    }
    pruneIgnoredUsage();
  }

  // 清掉旧版本已写入磁盘的 Qwen3.5-9B / compact 桶，避免历史存量继续显示或求和。
  // 只在内存中保留允许的模型；下一次保存后磁盘也会被清理。
  function pruneIgnoredUsage() {
    let changed = false;
    for (const [key, meta] of Object.entries(store.models)) {
      if (isIgnoredUsageModel(meta?.provider ?? '', meta?.model ?? key)
        || isIgnoredUsageModel('', key.replace(/^(?:local|cloud):/, ''))) {
        delete store.models[key];
        changed = true;
      }
    }
    for (const [minute, bucket] of Object.entries(store.buckets)) {
      if (!bucket || typeof bucket !== 'object') continue;
      for (const key of Object.keys(bucket)) {
        const meta = store.models[key];
        let ignored = meta ? isIgnoredUsageModel(meta.provider, meta.model) : false;
        if (!ignored) {
          const raw = key.replace(/^(?:local|cloud):/, '');
          const pieces = raw.split(':');
          ignored = isIgnoredUsageModel(pieces[0] ?? '', pieces.slice(1).join(':') || raw);
        }
        if (ignored) {
          delete bucket[key];
          changed = true;
        }
      }
      if (Object.keys(bucket).length === 0) delete store.buckets[minute];
    }
    if (changed) dirty = true;
  }

  function ensureModel(kind, provider, model) {
    const id = sourceKey(kind, provider, model);
    if (!store.models[id]) {
      store.models[id] = { kind, provider, model, label: friendlyModelLabel(kind, provider, model) };
      dirty = true;
    }
    return id;
  }

  function addToMinute(atMs, key, add) {
    const minute = minuteOf(atMs);
    const bucket = store.buckets[minute] || (store.buckets[minute] = {});
    const stats = bucket[key] || (bucket[key] = emptyStats());
    addStats(stats, add);
    dirty = true;
  }

  function noteMeasurement(measurement) {
    if (!measurement) return;
    if (measurement.kind === 'local') lastLocalMeasure = measurement;
    else lastCloudMeasure = measurement;
    lastStreamModel = { kind: measurement.kind, provider: measurement.provider, model: measurement.model };
  }

  function activeSince() {
    if (runningAgents.size === 0 && activeStreams.size === 0) return 0;
    if (!runStartedAt) runStartedAt = now();
    return runStartedAt;
  }

  function recordUsageMessage(sessionId, event) {
    const data = event?.data;
    const message = data?.message;
    const provider = String(message?.source?.provider ?? '');
    const model = String(message?.source?.model ?? '');
    if (!provider || !model) return false;
    // 旧 Qwen3.5-9B 与 compact 模型既不读取入账，也不写入历史。
    if (isIgnoredUsageModel(provider, model)) return false;
    const seq = finiteNumber(event.seq);
    if (seq === null) return false;
    const previous = finiteNumber(store.messageCursors[sessionId]) ?? -1;
    if (seq <= previous) return false;
    const usage = usageNumbers(data.usage);
    if (!usage) return false;
    const local = localModelId(model);
    const time = finiteNumber(event.time) ?? now();
    const periods = beijingPeriods(now());
    store.messageCursors[sessionId] = seq;
    // 分钟桶只记录北京时间“今天”；更早日期由周期回填只汇总 daily。
    if (time < periods.dayStart || time >= periods.dayEnd) { scheduleSave(); return false; }
    const first = firstTokenTime(data.stream);
    const decodeMs = first === null ? 0 : Math.max(0, time - first);
    const kind = local ? 'local' : 'cloud';
    const key = ensureModel(kind, local ? 'strata' : provider, local || model);
    addToMinute(time, key, { ...usage, cachedTokens: usage.cacheReadTokens, readTokens: usage.inputTokens, requests: 1, decodeMs, promptMs: 0 });
    const dayKey = beijingDateKey(time);
    store.daily[dayKey] = (finiteNumber(store.daily[dayKey]) ?? 0) + usage.totalTokens;
    dirty = true;
    scheduleSave();
    return true;
  }

  // Strata keeps its own completed-request ledger for the currently loaded engine. We observe
  // it only as a between-tool-steps safety measurement (live speed/token totals above already
  // come straight from metrics.live). It is deliberately NOT added to the 24h buckets, because
  // DSH's durable usage events are the single history source for both IQ3 and IQ4; adding the
  // ledger on top would double-count DSH calls and still lose older IQ4 usage on model switches.
  function observeLocalRequest(raw, modelFromInstance) {
    if (!raw || typeof raw !== 'object') return false;
    const model = localModelId(raw.model ?? modelFromInstance);
    if (!model) return false;
    const rawId = raw.id ?? `${raw.time}:${raw.output_tokens}:${raw.prompt_tokens}`;
    const id = String(rawId);
    if (seenLocal.has(id)) return false;
    seenLocal.add(id);
    while (seenLocal.size > MAX_SEEN_LOCAL) seenLocal.delete(seenLocal.values().next().value);
    const seconds = finiteNumber(raw.time);
    let time = seconds === null ? now() : (seconds > 1e12 ? seconds : seconds * 1000);
    if (!Number.isFinite(time)) time = now();
    if (time < now() - KEEP_MS) { scheduleSave(); return false; }
    const promptTokens = finiteNumber(raw.prompt_tokens) ?? finiteNumber(raw.prompt_total) ?? 0;
    const reused = Math.min(promptTokens, finiteNumber(raw.reused) ?? 0);
    const outputTokens = finiteNumber(raw.output_tokens) ?? finiteNumber(raw.engine_generated) ?? 0;
    const decodeMs = finiteNumber(raw.decode_ms) ?? 0;
    const promptMs = finiteNumber(raw.prompt_ms) ?? 0;
    const readTokens = Math.max(0, promptTokens - reused);
    const totalTokens = promptTokens + outputTokens;
    if (totalTokens <= 0) return false;
    const durationMs = Math.max(0, finiteNumber(raw.duration_s) ?? 0) * 1000;
    const outputFromRecord = finiteNumber(raw.decode_tok_s);
    const outputSpeed = outputFromRecord !== null && outputFromRecord > 0
      ? outputFromRecord
      : (decodeMs > 0 && outputTokens > 0 ? outputTokens / (decodeMs / 1000) : null);
    noteMeasurement({
      kind: 'local', provider: 'strata', model, modelLabel: LOCAL_MODELS[model].label,
      phase: 'between', source: 'strata-ledger', at: Math.max(now(), time + durationMs),
      inputTokens: promptTokens, outputTokens, totalTokens,
      outputTokPerSec: outputSpeed,
      inputTokPerSec: promptMs > 0 && readTokens > 0 ? readTokens / (promptMs / 1000) : null,
      elapsedMs: durationMs || null,
    });
    return true;
  }

  function observeNative(native) {
    if (!native || !Array.isArray(native.instances)) return;
    lastNativeAt = now();
    let foundLive = null;
    for (const inst of native.instances) {
      if (!inst || typeof inst !== 'object') continue;
      const model = localModelId(inst.model ?? inst.apiModelId);
      if (!model) continue;
      const metrics = inst.metrics && typeof inst.metrics === 'object' ? inst.metrics : null;
      if (inst.status === 'ready' && metrics) {
        const live = metrics.live && typeof metrics.live === 'object' ? metrics.live : null;
        if (live && live.state && live.state !== 'idle' && live.state !== 'queued') {
          const generated = finiteNumber(live.generated) ?? 0;
          const promptTokens = finiteNumber(live.prompt_tokens) ?? 0;
          const rawState = String(live.state);
          const outputSpeed = finiteNumber(live.tok_s) ?? finiteNumber(live.tok_s_mean);
          const inputSpeed = finiteNumber(live.prefill_tok_s_mean);
          foundLive = {
            kind: 'local', provider: 'strata', model, modelLabel: LOCAL_MODELS[model].label,
            phase: rawState === 'reading' ? 'input' : rawState === 'generating' ? 'output' : rawState,
            rawState, phaseLabel: typeof live.phase === 'string' ? live.phase : null,
            source: 'strata-live', at: now(),
            inputTokens: promptTokens, outputTokens: generated, totalTokens: promptTokens + generated,
            outputTokPerSec: outputSpeed !== null && outputSpeed > 0 ? outputSpeed : null,
            inputTokPerSec: inputSpeed !== null && inputSpeed > 0 ? inputSpeed : null,
            elapsedMs: finiteNumber(live.elapsed_s) === null ? null : live.elapsed_s * 1000,
            queued: finiteNumber(live.queued) ?? 0,
          };
        }
        if (Array.isArray(metrics.requests)) {
          for (const request of metrics.requests) observeLocalRequest(request, model);
        }
      }
    }
    localLive = foundLive;
  }

  function setAgentStatus(sessionId, status) {
    const id = String(sessionId ?? '');
    if (!id) return;
    if (status === 'running') {
      const wasActive = runningAgents.size > 0 || activeStreams.size > 0;
      const isNewRun = !runningAgents.has(id);
      runningAgents.set(id, now());
      if (!wasActive || (isNewRun && runningAgents.size === 1 && activeStreams.size === 0)) {
        // A new turn starts with no current-step speed until that step produces real data.
        runStartedAt = now();
      }
    } else {
      runningAgents.delete(id);
      if (runningAgents.size === 0 && activeStreams.size === 0) runStartedAt = 0;
    }
  }

  function touchSession(sessionId, atMs = now()) {
    const id = String(sessionId ?? '');
    if (!id) return;
    if (runningAgents.has(id)) runningAgents.set(id, atMs);
  }

  function setSelection(sessionId, selection) {
    if (!sessionId || !selection || typeof selection !== 'object') return;
    const provider = String(selection.provider ?? '');
    const model = String(selection.model ?? '');
    if (isIgnoredUsageModel(provider, model)) {
      selectedModels.delete(String(sessionId));
      lastStreamModels.delete(String(sessionId));
      return;
    }
    if (model) selectedModels.set(String(sessionId), { provider, model });
  }

  function beginStream(options = {}) {
    if (disposed) return null;
    const provider = String(options.provider ?? '');
    const model = String(options.model ?? '');
    // 不给已停用的 Qwen3.5-9B / compact 辅助调用建流、算速或更新最近模型。
    if (isIgnoredUsageModel(provider, model)) return null;
    const id = ++streamId;
    const sessionId = options.sessionId ? String(options.sessionId) : '';
    const local = localModelId(model);
    const kind = local ? 'local' : 'cloud';
    const meta = { provider: local ? 'strata' : provider, model: local ? local : model };
    if (sessionId) lastStreamModels.set(sessionId, meta);
    const startedAt = now();
    if (runningAgents.size === 0 && activeStreams.size === 0) runStartedAt = startedAt;
    const entry = {
      id, kind, provider: meta.provider, model: meta.model, modelLabel: friendlyModelLabel(kind, meta.provider, meta.model),
      sessionId, purpose: options.purpose ? String(options.purpose) : '', startedAt,
      firstTokenAt: null, lastDeltaAt: null, finishedAt: null, usage: null, measured: null,
    };
    activeStreams.set(id, entry);
    return entry;
  }

  function measuredFromStream(entry, atMs) {
    if (!entry?.usage) return null;
    const outputSpeed = entry.firstTokenAt !== null && atMs > entry.firstTokenAt && entry.usage.outputTokens > 0
      ? entry.usage.outputTokens / ((atMs - entry.firstTokenAt) / 1000)
      : null;
    const ttftMs = entry.firstTokenAt !== null ? Math.max(0, entry.firstTokenAt - entry.startedAt) : null;
    return {
      kind: entry.kind, provider: entry.provider, model: entry.model, modelLabel: entry.modelLabel,
      phase: 'output', source: entry.kind === 'local' ? 'dsh-local-stream' : 'provider-usage', at: atMs,
      inputTokens: entry.usage.inputTokens, outputTokens: entry.usage.outputTokens, totalTokens: entry.usage.totalTokens,
      outputTokPerSec: outputSpeed !== null && outputSpeed > 0 ? outputSpeed : null,
      inputTokPerSec: entry.kind === 'cloud' && ttftMs > 0 && entry.usage.inputTokens > 0
        ? entry.usage.inputTokens / (ttftMs / 1000)
        : null,
      elapsedMs: Math.max(0, atMs - entry.startedAt),
    };
  }

  function chunkStream(streamHandle, chunk, atMs = now()) {
    const entry = streamHandle || activeStreams.get(streamHandle?.id ?? streamHandle);
    if (!entry || !chunk || typeof chunk !== 'object') return;
    if (isTokenDelta(chunk)) {
      if (entry.firstTokenAt === null) entry.firstTokenAt = atMs;
      entry.lastDeltaAt = atMs;
      if (entry.kind === 'cloud') lastStreamModel = { kind: 'cloud', provider: entry.provider, model: entry.model };
      if (entry.sessionId && runningAgents.has(entry.sessionId)) runningAgents.set(entry.sessionId, atMs);
      const prev = entry.measured;
      if (!prev?.usage) {
        entry.measured = {
          kind: entry.kind, provider: entry.provider, model: entry.model, modelLabel: entry.modelLabel,
          phase: entry.kind === 'cloud' ? 'output' : 'output', source: entry.kind === 'cloud' ? 'streaming-pending' : 'dsh-local-stream',
          at: atMs, inputTokens: null, outputTokens: null, totalTokens: null,
          outputTokPerSec: null, inputTokPerSec: null, elapsedMs: Math.max(0, atMs - entry.startedAt),
        };
      }
    }
    if (chunk.type === 'usage') {
      try {
        const usage = usageNumbers(chunk.usage);
        if (usage) { entry.usage = usage; entry.measured = measuredFromStream(entry, atMs); entry.measured.hasUsage = true; }
      } catch { /* a malformed provider usage chunk is ignored, never reflected into the stream */ }
    }
    if (chunk.type === 'finish') entry.finishedAt = atMs;
  }

  function endStream(streamHandle, errored = false, atMs = now()) {
    const entry = streamHandle && typeof streamHandle === 'object' ? streamHandle : activeStreams.get(streamHandle);
    if (!entry) return;
    const measured = entry.usage ? measuredFromStream(entry, entry.finishedAt ?? atMs) : null;
    if (measured) noteMeasurement({ ...measured, at: entry.finishedAt ?? atMs, errored: !!errored });
    activeStreams.delete(entry.id);
    if (runningAgents.size === 0 && activeStreams.size === 0) {
      // The last turn is over. A later run must not inherit this run's speed.
      // Measurements are already committed to the durable ledger by assistant/message events.
    }
  }

  function getWindow(nowMs) {
    const periods = beijingPeriods(nowMs);
    const start = periods.dayStart;
    const end = periods.dayEnd;
    const totals = emptyStats();
    const byKindTotals = { cloud: emptyStats(), local: emptyStats() };
    const byModel = new Map();
    const hours = Array.from({ length: 24 }, (_, i) => ({ start: start + i * HOUR_MS, stats: emptyStats() }));
    for (const [minuteRaw, bucket] of Object.entries(store.buckets)) {
      const minute = Number(minuteRaw);
      if (!Number.isFinite(minute) || minute < start || minute >= end) continue;
      const h = Math.floor((minute - start) / HOUR_MS);
      for (const [key, raw] of Object.entries(bucket || {})) {
        const meta = store.models[key];
        if (meta && isIgnoredUsageModel(meta.provider, meta.model)) continue;
        const stats = normalizeStats(raw);
        addStats(totals, stats);
        const entry = byModel.get(key) || { stats: emptyStats(), meta: store.models[key] || { kind: key.startsWith('local:') ? 'local' : 'cloud', provider: '', model: key, label: key } };
        addStats(entry.stats, stats);
        entry.meta = store.models[key] || entry.meta;
        addStats(byKindTotals[entry.meta.kind === 'local' ? 'local' : 'cloud'], stats);
        byModel.set(key, entry);
        if (h >= 0 && h < hours.length) addStats(hours[h].stats, stats);
      }
    }
    // 保持今日 daily 与分钟桶完全一致（迁移/跨零点后的安全对齐）。
    if ((finiteNumber(store.daily[periods.dayKey]) ?? 0) !== totals.totalTokens) {
      store.daily[periods.dayKey] = totals.totalTokens;
      dirty = true;
    }
    const sumDaily = (fromKey, toKey) => {
      let sum = 0;
      for (const [key, value] of Object.entries(store.daily)) {
        if (key >= fromKey && key <= toKey) sum += finiteNumber(value) ?? 0;
      }
      return sum;
    };
    const weekTotal = sumDaily(beijingDateKey(periods.weekStart), periods.dayKey);
    const monthTotal = sumDaily(beijingDateKey(periods.monthStart), periods.dayKey);
    const models = [...byModel.entries()].map(([key, entry]) => ({
      key, kind: entry.meta.kind, provider: entry.meta.provider, model: entry.meta.model,
      label: entry.meta.label || friendlyModelLabel(entry.meta.kind, entry.meta.provider, entry.meta.model),
      ...statsWithSpeed({ ...entry.stats, kind: entry.meta.kind }),
    })).sort((a, b) => b.totalTokens - a.totalTokens);
    return {
      windowStart: start, windowEnd: end, totals: statsWithSpeed(totals),
      byKind: {
        cloud: statsWithSpeed({ ...byKindTotals.cloud, kind: 'cloud' }),
        local: statsWithSpeed({ ...byKindTotals.local, kind: 'local' }),
      },
      periods, weekTotal, monthTotal,
      models,
      hours: hours.map(({ start: t, stats }) => ({ t, inputTokens: stats.inputTokens, outputTokens: stats.outputTokens, totalTokens: stats.totalTokens, requests: stats.requests })),
    };
  }

  function mostRecentSession() {
    let best = null, bestAt = -1;
    for (const [id, at] of runningAgents) if (at >= bestAt) { best = id; bestAt = at; }
    if (best) return best;
    for (const entry of activeStreams.values()) if (entry.sessionId && entry.startedAt >= bestAt) { best = entry.sessionId; bestAt = entry.startedAt; }
    return best;
  }

  function buildRun() {
    const active = runningAgents.size > 0 || activeStreams.size > 0;
    if (!active) return null;
    const since = activeSince() || now();
    const sessionId = mostRecentSession();
    const streams = [...activeStreams.values()].sort((a, b) => b.startedAt - a.startedAt);
    const primaryStream = streams.find((s) => s.sessionId === sessionId) || streams[0] || null;
    const selection = selectedModels.get(sessionId) || lastStreamModels.get(sessionId) || null;
    const localStream = streams.find((s) => s.kind === 'local');
    const localSelected = !!(selection && localModelId(selection.model)) || !!localStream;
    const runIsLocal = !!localStream || (localSelected && !primaryStream);

    if (localLive && localLive.at >= since - 50 && (localStream || runIsLocal)) {
      return { ...localLive, active: true, sessionId: sessionId || null, phase: localLive.phase, sessionCount: runningAgents.size };
    }

    if (primaryStream) {
      let measured = primaryStream.measured;
      if (!measured) {
        const fallback = primaryStream.kind === 'local' ? lastLocalMeasure : lastCloudMeasure;
        if (fallback && fallback.at >= since - 50) measured = fallback;
      }
      const base = {
        kind: primaryStream.kind, provider: primaryStream.provider, model: primaryStream.model, modelLabel: primaryStream.modelLabel,
        phase: measured?.phase ?? 'waiting', source: measured?.source ?? 'awaiting-usage',
        inputTokens: measured?.inputTokens ?? null, outputTokens: measured?.outputTokens ?? null,
        totalTokens: measured?.totalTokens ?? null,
        outputTokPerSec: measured?.outputTokPerSec ?? null, inputTokPerSec: measured?.inputTokPerSec ?? null,
        elapsedMs: measured?.elapsedMs ?? Math.max(0, now() - primaryStream.startedAt),
        at: measured?.at ?? primaryStream.startedAt, active: true, sessionId: sessionId || null,
        sessionCount: runningAgents.size, pendingFirstToken: measured?.outputTokPerSec == null && primaryStream.firstTokenAt === null,
      };
      return base;
    }

    // Between steps (tool execution, approvals, queued work): keep the last real measurement
    // from this active run, but never show it as a live decode rate.
    const candidates = [];
    if (localSelected) {
      if (lastLocalMeasure && lastLocalMeasure.at >= since - 50) candidates.push(lastLocalMeasure);
      if (lastCloudMeasure && selection && !localModelId(selection.model) && lastCloudMeasure.at >= since - 50) candidates.push(lastCloudMeasure);
    } else {
      if (lastCloudMeasure && lastCloudMeasure.at >= since - 50) candidates.push(lastCloudMeasure);
    }
    const measured = candidates.sort((a, b) => b.at - a.at)[0];
    if (measured) return { ...measured, phase: 'between', active: true, sessionId: sessionId || null, sessionCount: runningAgents.size };
    if (selection) {
      const local = localModelId(selection.model);
      return {
        kind: local ? 'local' : 'cloud', provider: local ? 'strata' : selection.provider, model: local || selection.model,
        modelLabel: friendlyModelLabel(local ? 'local' : 'cloud', selection.provider, selection.model),
        phase: 'waiting', source: 'awaiting-usage', inputTokens: null, outputTokens: null, totalTokens: null,
        outputTokPerSec: null, inputTokPerSec: null, elapsedMs: null, at: now(), active: true,
        sessionId: sessionId || null, sessionCount: runningAgents.size, pendingFirstToken: true,
      };
    }
    if (lastStreamModel) {
      return {
        ...lastStreamModel, modelLabel: friendlyModelLabel(lastStreamModel.kind, lastStreamModel.provider, lastStreamModel.model),
        phase: 'waiting', source: 'awaiting-usage', inputTokens: null, outputTokens: null, totalTokens: null,
        outputTokPerSec: null, inputTokPerSec: null, elapsedMs: null, at: now(), active: true,
        sessionId: sessionId || null, sessionCount: runningAgents.size, pendingFirstToken: true,
      };
    }
    return null;
  }

  function snapshot(includeDetail = false) {
    const at = now();
    prune();
    const window = getWindow(at);
    const run = buildRun();
    const out = {
      version: 1, generatedAt: at, active: !!run, run,
      windowHours: lookbackMs / HOUR_MS,
      timezone: 'Asia/Shanghai',
      totals24h: {
        ...window.totals, avgOutputTokPerSec: window.totals.avgOutputTokPerSec,
        byKind: window.byKind, models: window.models,
      },
      sources: {
        local: { connected: localConnected, lastNativeAt: iso(lastNativeAt), lastError: lastLocalError || null, monitor: enableMonitor ? 'sse' : 'disabled' },
        usage: { source: 'provider-reported usage in durable DSH messages (cloud and local)' },
        backfill: { running: backfillRunning, lastAt: iso(store.lastBackfillAt), error: lastBackfillError || null },
      },
    };
    if (includeDetail) {
      out.chart = { windowStart: window.windowStart, windowEnd: window.windowEnd, hours: window.hours };
      // 周/月总量只在打开详情（detail=1）时返回，且只做总数统计，不生成图表。
      out.periodTotals = {
        timezone: 'Asia/Shanghai',
        week: { start: window.periods.weekStart, end: window.periods.weekEnd, totalTokens: window.weekTotal },
        month: { start: window.periods.monthStart, end: window.periods.monthEnd, totalTokens: window.monthTotal },
      };
    }
    return out;
  }

  function parseSseChunks(buffer, onNative) {
    const blocks = buffer.split(/\r?\n\r?\n/);
    const rest = blocks.pop() ?? '';
    for (const block of blocks) {
      let name = 'message';
      const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (name === 'native' && data.length) {
        try { onNative(JSON.parse(data.join('\n'))); } catch { /* malformed frame is ignored; next snapshot still arrives */ }
      }
    }
    return rest;
  }

  async function monitorOnce(signal) {
    const response = await fetch(nativeURL, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`Strata native ${response.status}`);
    observeNative(await response.json());
    const streamResponse = await fetch(eventsURL, { signal, headers: { accept: 'text/event-stream' } });
    if (!streamResponse.ok || !streamResponse.body) throw new Error(`Strata events ${streamResponse.status}`);
    localConnected = true;
    const reader = streamResponse.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    while (!disposed) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      pending = parseSseChunks(pending, observeNative);
      if (pending.length > 4 * 1024 * 1024) pending = '';
    }
    throw new Error('Strata event stream closed');
  }

  async function monitorLoop() {
    let delay = 1000;
    while (!disposed) {
      const controller = new AbortController();
      monitorAbort = controller;
      try {
        await monitorOnce(controller.signal);
        delay = 1000;
      } catch (error) {
        if (disposed) break;
        localConnected = false;
        lastLocalError = String(error?.message || error);
        await sleep(delay);
        delay = Math.min(15000, delay * 2);
      } finally {
        if (monitorAbort === controller) monitorAbort = null;
        controller.abort();
      }
    }
  }

  async function listSessionLogs(root, sinceMs) {
    const found = [];
    const walk = async (dir, depth) => {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (disposed || depth > 4) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') {
          try {
            const stat = await fsp.stat(full);
            if (stat.mtimeMs >= sinceMs && stat.size > 0) found.push({ file: full, sessionId: path.basename(path.dirname(full)), mtime: stat.mtimeMs, size: stat.size });
          } catch { /* a session may rotate between readdir and stat */ }
        }
      }
    };
    await walk(root, 0);
    return found.sort((a, b) => b.mtime - a.mtime);
  }

  async function backfillOnce() {
    if (disposed || backfillRunning || !sessionsRoot || !zstdDecompress) return false;
    backfillRunning = true;
    lastBackfillError = '';
    try {
      const startedAt = now();
      const periods = beijingPeriods(startedAt);
      // 月度回填最多跨当前自然周期（含跨月的本周），扫描窗口最多约 40 天，且仍按 mtime 过滤。
      const files = await listSessionLogs(sessionsRoot, Math.min(periods.earliestStart, startedAt - lookbackMs));
      const dailyFromLogs = new Map();
      let failed = 0;
      for (const item of files) {
        if (disposed) break;
        try {
          const compressed = await fsp.readFile(item.file);
          const text = (await zstdDecompress(compressed)).toString('utf8');
          let changed = false;
          for (const line of text.split(/\n/)) {
            if (!line) continue;
            let event;
            try { event = JSON.parse(line); } catch { continue; }
            if (event?.type === 'assistant/message' && event.data?.usage) {
              const time = finiteNumber(event.time);
              if (time === null || time < periods.earliestStart || time >= periods.dayEnd) continue;
              if (time >= periods.dayStart) {
                // 今日用量照旧进入分钟桶 + hourly 图表（并更新今日 daily）。
                if (recordUsageMessage(item.sessionId, event)) changed = true;
              } else {
                // 当前周/月内更早的日期只汇总到每日总数，供周/月总量使用；不建分钟桶/图表。
                const provider = String(event.data?.message?.source?.provider ?? '');
                const model = String(event.data?.message?.source?.model ?? '');
                if (!provider || !model || isIgnoredUsageModel(provider, model)) continue;
                const usage = usageNumbers(event.data.usage);
                if (!usage) continue;
                const dayKey = beijingDateKey(time);
                dailyFromLogs.set(dayKey, (dailyFromLogs.get(dayKey) ?? 0) + usage.totalTokens);
              }
            }
          }
          if (changed) scheduleSave();
        } catch (error) {
          failed++;
          lastBackfillError = `${item.sessionId}: ${String(error?.message || error).slice(0, 160)}`;
        }
        // Let the host service timers and interactive requests run between large logs.
        await new Promise((resolve) => setImmediate(resolve));
      }
      // 只覆盖回填成功的较早日期；今日始终以实时分钟桶为准，避免重复累加。
      // 部分文件失败时，其他成功文件的每日汇总仍可更新（错误的日期会在下次回填重试）。
      let dailyChanged = false;
      for (const [dayKey, total] of dailyFromLogs) {
        if (dayKey < periods.dayKey && (finiteNumber(store.daily[dayKey]) ?? 0) !== total) {
          store.daily[dayKey] = total;
          dailyChanged = true;
        }
      }
      if (dailyChanged) dirty = true;
      if (failed === 0) store.lastBackfillAt = now();
      scheduleSave();
      return failed === 0;
    } catch (error) {
      lastBackfillError = String(error?.message || error).slice(0, 300);
      return false;
    } finally {
      backfillRunning = false;
    }
  }

  function start() {
    if (disposed) return;
    if (enableMonitor && !monitorLoopPromise) monitorLoopPromise = monitorLoop();
    if (enableBackfill && !backfillPromise) {
      // Initial backfill is deferred so activation never delays plugin loading / other plugins.
      startTimer = setTimeout(() => {
        startTimer = null;
        if (disposed) return;
        if (now() - (finiteNumber(store.lastBackfillAt) ?? 0) < 5 * 60_000) return;
        backfillPromise = backfillOnce();
      }, 1600);
      startTimer.unref?.();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { monitorAbort?.abort(); } catch { /* already closed */ }
    if (dataFile && dirty) saveNow(true);
    activeStreams.clear();
    runningAgents.clear();
    localLive = null;
  }

  return {
    start, dispose, snapshot, observeNative, observeLocalRequest, recordUsageMessage,
    // Explicit alias for callers/tests written before history was unified across model kinds.
    recordCloudMessage: recordUsageMessage,
    setAgentStatus, setSelection, touchSession, beginStream, chunkStream, endStream,
    get startStreamId() { return streamId; },
    get localLive() { return localLive; },
    get activeStreamCount() { return activeStreams.size; },
    get runningAgentCount() { return runningAgents.size; },
    get localConnected() { return localConnected; },
    get backfillRunning() { return backfillRunning; },
    async backfill() { if (!backfillPromise) backfillPromise = backfillOnce(); return backfillPromise; },
    async waitForBackfill() { return backfillPromise; },
  };
}
