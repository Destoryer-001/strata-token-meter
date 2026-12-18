import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTelemetry,
  isIgnoredUsageModel,
  beijingDayStart,
  beijingWeekStart,
  beijingMonthStart,
  beijingDateKey,
} from '../telemetry.js';

const NOW = Date.parse('2026-12-19T01:00:00+08:00');
const MINUTE = Math.floor(NOW / 60000) * 60000;

function usageEvent({ seq, time, provider, model, total }) {
  return {
    seq,
    time,
    type: 'assistant/message',
    data: {
      message: { source: { provider, model } },
      usage: { inputTokens: total - 100, outputTokens: 100, totalTokens: total },
      stream: [],
    },
  };
}

test('只忽略旧 Qwen3.5-9B 与 compact/compaction 模型，不影响 DeepSeek 和两个本地 IQ3/IQ4', () => {
  assert.equal(isIgnoredUsageModel('lmstudio', 'qwen/qwen3.5-9b'), true);
  assert.equal(isIgnoredUsageModel('anything', 'Qwen3.5-9B'), true);
  assert.equal(isIgnoredUsageModel('qwen4-35b-a3b-compact', 'qwen4-35b-a3b-compact'), true);
  assert.equal(isIgnoredUsageModel('x', 'some-compaction-model'), true);
  assert.equal(isIgnoredUsageModel('deepseek-account', 'deepseek-flash'), false);
  assert.equal(isIgnoredUsageModel('qwen4-35b-a3b-ud-iq4xs', 'qwen4-35b-a3b-ud-iq4_xs'), false);
  assert.equal(isIgnoredUsageModel('qwen4-35b-a3b-ud-iq4xs', 'qwen4-35b-a3b-ud-iq3_xxs'), false);
});

test('24h 用量忽略旧模型，并把云端与本地总量分开返回', () => {
  const telemetry = createTelemetry({
    now: () => NOW, dataFile: null, enableMonitor: false, enableBackfill: false,
  });
  let seq = 1;
  assert.equal(telemetry.recordUsageMessage('s1', usageEvent({ seq: seq++, time: NOW - 60000, provider: 'deepseek-account', model: 'deepseek-flash', total: 1000 })), true);
  assert.equal(telemetry.recordUsageMessage('s1', usageEvent({ seq: seq++, time: NOW - 60000, provider: 'qwen4-35b-a3b-ud-iq4xs', model: 'qwen4-35b-a3b-ud-iq4_xs', total: 500 })), true);
  assert.equal(telemetry.recordUsageMessage('s1', usageEvent({ seq: seq++, time: NOW - 60000, provider: 'qwen4-35b-a3b-ud-iq4xs', model: 'qwen4-35b-a3b-ud-iq3_xxs', total: 300 })), true);
  assert.equal(telemetry.recordUsageMessage('s1', usageEvent({ seq: seq++, time: NOW - 60000, provider: 'lmstudio', model: 'qwen/qwen3.5-9b', total: 99999 })), false);
  assert.equal(telemetry.recordUsageMessage('s1', usageEvent({ seq: seq++, time: NOW - 60000, provider: 'qwen4-35b-a3b-compact', model: 'qwen4-35b-a3b-compact', total: 88888 })), false);

  const snapshot = telemetry.snapshot(true);
  assert.equal(snapshot.totals24h.totalTokens, 1800);
  assert.equal(snapshot.totals24h.byKind.cloud.totalTokens, 1000);
  assert.equal(snapshot.totals24h.byKind.cloud.requests, 1);
  assert.equal(snapshot.totals24h.byKind.local.totalTokens, 800);
  assert.equal(snapshot.totals24h.byKind.local.requests, 2);
  assert.deepEqual(snapshot.totals24h.models.map(m => m.model).sort(), [
    'deepseek-flash', 'qwen4-35b-a3b-ud-iq3_xxs', 'qwen4-35b-a3b-ud-iq4_xs',
  ]);
  assert.equal(snapshot.totals24h.models.some(m => /qwen3\.5-9b|compact/i.test(`${m.provider}:${m.model}`)), false);
  assert.equal(snapshot.chart.hours.reduce((sum, hour) => sum + hour.totalTokens, 0), 1800);
});

test('持久化的旧模型桶在加载时被清理，下一次保存写回干净版本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-meter-test-'));
  const file = path.join(dir, 'usage.json');
  const allowedKey = 'cloud:deepseek-account:deepseek-flash';
  const ignoredQwenKey = 'cloud:lmstudio:qwen/qwen3.5-9b';
  const ignoredCompactKey = 'cloud:qwen4-35b-a3b-compact:qwen4-35b-a3b-compact';
  const stat = { inputTokens: 90, outputTokens: 10, totalTokens: 100, cachedTokens: 0, readTokens: 90, requests: 1, decodeMs: 0, promptMs: 0 };
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    buckets: { [MINUTE]: { [allowedKey]: stat, [ignoredQwenKey]: stat, [ignoredCompactKey]: stat } },
    models: {
      [allowedKey]: { kind: 'cloud', provider: 'deepseek-account', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
      [ignoredQwenKey]: { kind: 'cloud', provider: 'lmstudio', model: 'qwen/qwen3.5-9b', label: 'qwen/qwen3.5-9b' },
      [ignoredCompactKey]: { kind: 'cloud', provider: 'qwen4-35b-a3b-compact', model: 'qwen4-35b-a3b-compact', label: 'compact' },
    },
    messageCursors: {}, seenLocal: [], lastBackfillAt: 0,
  }), 'utf8');
  try {
    const telemetry = createTelemetry({
      now: () => NOW, dataFile: file, enableMonitor: false, enableBackfill: false, saveDebounceMs: 60000,
    });
    const snap = telemetry.snapshot(true);
    assert.equal(snap.totals24h.totalTokens, 100);
    assert.equal(snap.totals24h.byKind.cloud.totalTokens, 100);
    assert.equal(snap.totals24h.byKind.local.totalTokens, 0);
    assert.deepEqual(snap.totals24h.models.map(m => m.model), ['deepseek-flash']);
    telemetry.dispose();
    const saved = fs.readFileSync(file, 'utf8');
    assert.equal(/qwen3\.5-9b|compact/i.test(saved), false);
    assert.ok(saved.includes('deepseek-flash'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('已停用模型的流不进入遥测，不参与 activeStream/速度/用量', () => {
  const telemetry = createTelemetry({
    now: () => NOW, dataFile: null, enableMonitor: false, enableBackfill: false,
  });
  assert.equal(telemetry.beginStream({ provider: 'lmstudio', model: 'qwen/qwen3.5-9b', sessionId: 's' }), null);
  assert.equal(telemetry.beginStream({ provider: 'qwen4-35b-a3b-compact', model: 'qwen4-35b-a3b-compact', sessionId: 's' }), null);
  assert.equal(telemetry.activeStreamCount, 0);
  const allowed = telemetry.beginStream({ provider: 'deepseek-account', model: 'deepseek-flash', sessionId: 's' });
  assert.ok(allowed);
  telemetry.chunkStream(allowed, { type: 'text-delta', index: 0, text: 'hi' }, NOW);
  telemetry.endStream(allowed, false, NOW);
  assert.equal(telemetry.activeStreamCount, 0);
});

test('北京时间零点懒切换日/周/月：今日清零、周一零点换周、月初换月，不靠轮询复位', () => {
  let clock = Date.parse('2026-12-19T23:59:30+08:00'); // 周六，属于 12-14 开始的这一周
  const telemetry = createTelemetry({
    now: () => clock, dataFile: null, enableMonitor: false, enableBackfill: false,
  });
  let seq = 1;
  const add = (total) => {
    const eventTime = clock - 1000;
    const ok = telemetry.recordUsageMessage('s-cycle', usageEvent({
      seq: seq++, time: eventTime, provider: 'deepseek-account', model: 'deepseek-flash', total,
    }));
    assert.equal(ok, true);
  };
  const detail = () => telemetry.snapshot(true);

  assert.equal(beijingWeekStart(clock), Date.parse('2026-12-14T00:00:00+08:00'));
  assert.equal(beijingMonthStart(clock), Date.parse('2026-12-01T00:00:00+08:00'));
  add(1000);
  let s = detail();
  assert.equal(s.totals24h.totalTokens, 1000);
  assert.equal(s.totals24h.byKind.cloud.totalTokens, 1000);
  assert.equal(s.periodTotals.week.totalTokens, 1000);
  assert.equal(s.periodTotals.month.totalTokens, 1000);
  assert.equal(s.chart.windowStart, beijingDayStart(clock));
  assert.equal(s.chart.hours.reduce((sum, hour) => sum + hour.totalTokens, 0), 1000);
  assert.equal('periodTotals' in telemetry.snapshot(false), false); // 周/月只在详情请求返回

  // 12-20 周日 00:00：今日清零；仍在同一自然周，所以周总量保留；月仍保留。
  clock = Date.parse('2026-12-20T00:00:10+08:00');
  s = detail();
  assert.equal(s.totals24h.totalTokens, 0);
  assert.equal(s.chart.hours.reduce((sum, hour) => sum + hour.totalTokens, 0), 0);
  assert.equal(s.periodTotals.week.totalTokens, 1000);
  assert.equal(s.periodTotals.month.totalTokens, 1000);
  add(200);
  assert.equal(detail().periodTotals.week.totalTokens, 1200);
  assert.equal(detail().periodTotals.month.totalTokens, 1200);

  // 12-21 周一 00:00：换新自然周，周总量清零；月总量仍含本周之前的数据。
  clock = Date.parse('2026-12-21T00:00:10+08:00');
  s = detail();
  assert.equal(s.totals24h.totalTokens, 0);
  assert.equal(s.periodTotals.week.totalTokens, 0);
  assert.equal(s.periodTotals.month.totalTokens, 1200);
  add(300);
  s = detail();
  assert.equal(s.totals24h.totalTokens, 300);
  assert.equal(s.periodTotals.week.totalTokens, 300);
  assert.equal(s.periodTotals.month.totalTokens, 1500);

  // 2027-01-01 00:00：换自然月，月总量清零；跨月/跨年不会残留旧日汇总。
  clock = Date.parse('2027-01-01T00:00:10+08:00');
  s = detail();
  assert.equal(s.totals24h.totalTokens, 0);
  assert.equal(s.periodTotals.week.totalTokens, 0);
  assert.equal(s.periodTotals.month.totalTokens, 0);
});

test('后台周期回填只读当前周/月日志：历史日汇总给周月，今日仍按分钟桶与图表', async (t) => {
  const zlib = await import('node:zlib');
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompress !== 'function') {
    t.skip('该 Node 运行时没有 zstd');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-meter-backfill-'));
  try {
    const sessionDir = path.join(dir, '--test--', 'session-periodic');
    fs.mkdirSync(sessionDir, { recursive: true });
    const event = (seq, iso, total, provider, model) => JSON.stringify(usageEvent({
      seq, time: Date.parse(iso), provider, model, total,
    }));
    const lines = [
      event(1, '2026-12-02T10:00:00+08:00', 100, 'deepseek-account', 'deepseek-flash'),
      event(2, '2026-12-15T10:00:00+08:00', 200, 'deepseek-account', 'deepseek-flash'),
      event(3, '2026-12-18T10:00:00+08:00', 300, 'deepseek-account', 'deepseek-flash'),
      event(4, '2026-12-19T00:30:00+08:00', 400, 'deepseek-account', 'deepseek-flash'),
      event(5, '2026-12-18T11:00:00+08:00', 9999, 'qwen4-35b-a3b-compact', 'qwen4-35b-a3b-compact'),
    ];
    const file = path.join(sessionDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
    fs.utimesSync(file, new Date(NOW), new Date(NOW));

    const telemetry = createTelemetry({
      now: () => NOW, sessionsRoot: dir, dataFile: null,
      enableMonitor: false, enableBackfill: false,
    });
    assert.equal(await telemetry.backfill(), true);
    const s = telemetry.snapshot(true);
    assert.equal(beijingDateKey(Date.parse('2026-12-02T10:00:00+08:00')), '2026-12-02');
    assert.equal(s.totals24h.totalTokens, 400);
    assert.equal(s.chart.hours.reduce((sum, hour) => sum + hour.totalTokens, 0), 400);
    assert.equal(s.periodTotals.week.totalTokens, 900); // 12-15 + 12-18 + 今日 12-19
    assert.equal(s.periodTotals.month.totalTokens, 1000); // 12-02 + 本周 900
    assert.equal(s.totals24h.models.some(m => /compact/i.test(m.model)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
