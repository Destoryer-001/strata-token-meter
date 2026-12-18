// Strata Token Meter (Host half)
//
// Independent, optional companion to strata-autostart. It only observes:
//   * real live Strata metrics for local IQ3/IQ4
//   * real provider-reported usage on DSH's durable assistant messages and live LLM stream
// It never starts/switches a model and never edits Strata or DSH configuration.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTelemetry } from './telemetry.js';

const PORT = 47831;

export function apply(ctx, config = {}) {
  const base = `http://127.0.0.1:${PORT}`;
  const pluginDir = dirname(fileURLToPath(import.meta.url));
  const configuredDataFile = config?.dataFile !== undefined
    ? config.dataFile
    : (process.env.STRATA_TOKEN_METER_DATA_FILE ?? join(pluginDir, '.data', 'usage.json'));
  const telemetry = createTelemetry({
    nativeURL: `${base}/api/native`,
    eventsURL: `${base}/api/events`,
    dataFile: configuredDataFile,
    sessionsRoot: config?.sessionsRoot,
    enableMonitor: config?.enableMonitor !== false,
    enableBackfill: config?.enableBackfill !== false,
    lookbackHours: config?.lookbackHours ?? 24,
    ...(config?.telemetry && typeof config.telemetry === 'object' ? config.telemetry : {}),
  });
  ctx.effect(() => () => telemetry.dispose(), 'strata-token-meter: usage store');
  try { telemetry.start(); } catch { /* a telemetry start problem must not affect other plugins */ }

  async function* trackedStream(options, inner) {
    // 辅助模型的协同求助调用有专属 purpose。它属于本地主模型的协作流程，
    // 不应被算成主模型生成速度，也不能污染本地 token 状态栏。
    if (options?.purpose === 'strata-collab') {
      for await (const chunk of inner) yield chunk;
      return;
    }
    let entry = null;
    let failed = false;
    try { entry = telemetry.beginStream(options); } catch { /* observation is best effort */ }
    try {
      for await (const chunk of inner) {
        try { if (entry) telemetry.chunkStream(entry, chunk, Date.now()); } catch { /* never alter the stream */ }
        yield chunk;
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try { if (entry) telemetry.endStream(entry, failed, Date.now()); } catch { /* never mask the real outcome */ }
    }
  }

  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session?.id ?? null;
      if (sessionId) telemetry.touchSession(sessionId, event?.time ?? Date.now());
      if (event?.type === 'model/selection') telemetry.setSelection(sessionId, event.data);
      if (event?.type === 'request/header') telemetry.setSelection(sessionId, event.data?.header?.config);
      if (event?.type === 'assistant/message' && sessionId) telemetry.recordUsageMessage(sessionId, event);
    } catch { /* usage history must never affect session commits */ }
  });

  ctx.on('agent/status', (payload) => {
    try { telemetry.setAgentStatus(payload?.agent?.id, payload?.status); } catch { /* best effort */ }
  });

  // Hot reload can land mid-turn after the one-shot idle→running event. Real assistant
  // stream frames only come from an active agent turn, so they safely restore that state;
  // the normal idle transition still clears it.
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      if (payload?.agent?.id) telemetry.setAgentStatus(payload.agent.id, 'running');
    } catch { /* best effort */ }
  });

  // Waterfall observer: call next() once and return the original chunks/errors unchanged.
  ctx.on('llm/stream', (options, next) => {
    const inner = next();
    return trackedStream(options, inner);
  });

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer') ?? webCtx.webServer;
    if (!webServer) return;
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/api/strata-token-meter/telemetry',
      auth: 'required',
      handler: (req, res) => {
        const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { ...headers, allow: 'GET, HEAD' });
          res.end(JSON.stringify({ error: 'method not allowed' }));
          return;
        }
        let body;
        try {
          const detail = new URL(String(req.url ?? '/'), 'http://localhost').searchParams.get('detail') === '1';
          body = JSON.stringify(telemetry.snapshot(detail));
        } catch (error) {
          body = JSON.stringify({ version: 2, active: false, run: null, error: String(error?.message ?? error) });
        }
        res.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(body) });
        res.end(req.method === 'HEAD' ? undefined : body);
      },
    }), 'strata-token-meter: telemetry route');
  });
}
