// strata-collab Host 入口：只做 DSH 接线，协同核心逻辑在 engine.js。
// 无 npm 依赖、无构建步骤；客户端展示合并进已有的 strata-token-meter 顶部胶囊。

import { createCollabEngine } from './engine.js';

// DSH 的 Cordis 服务必须在 apply 前声明注入；没有这些核心服务时本插件不激活。
// webServer 仍由 apply 里的 ctx.inject 按可选服务处理，方便 headless profile。
export const inject = ['agents', 'llm', 'tools', 'systemPrompt'];

export function apply(ctx, config = {}) {
  const engine = createCollabEngine(ctx, config);
  engine.start();
  // 卸载/重载时停止定时器、取消在途辅助请求、回收对 Agent 上下文的临时工具限制。
  ctx.effect(() => () => engine.dispose(), 'strata-collab: 生命周期清理');

  // 是否注册 HTTP 路由不影响没有 Web 的 headless profile 中的核心协同逻辑。
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer') ?? webCtx.webServer;
    if (!webServer) return;
    const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/api/strata-collab/status',
      auth: 'required',
      handler: (req, res) => {
        const headers = jsonHeaders;
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { ...headers, allow: 'GET, HEAD' });
          res.end(JSON.stringify({ error: 'method not allowed' }));
          return;
        }
        let body;
        try {
          const u = new URL(String(req.url ?? '/'), 'http://localhost');
          body = JSON.stringify(engine.statusForSession(u.searchParams.get('sessionId') ?? ''));
        } catch (error) {
          body = JSON.stringify({ version: 1, active: false, error: String(error?.message ?? error) });
        }
        res.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(body) });
        res.end(req.method === 'HEAD' ? undefined : body);
      },
    }), 'strata-collab: 状态接口');

    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/api/strata-collab/report',
      auth: 'required',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { ...jsonHeaders, allow: 'GET, HEAD' });
          res.end(JSON.stringify({ error: 'method not allowed' }));
          return;
        }
        let report = null;
        let markdown = null;
        try {
          const u = new URL(String(req.url ?? '/'), 'http://localhost');
          report = engine.reportById(u.searchParams.get('id') ?? '');
          markdown = report ? engine.readReportMarkdown(report.id) : null;
        } catch { /* 返回 404 */ }
        if (!report || markdown === null) {
          const body = '协同沟通记录不存在，或已被移动/删除。';
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
          res.end(req.method === 'HEAD' ? undefined : body);
          return;
        }
        const filename = encodeURIComponent(report.fileName || '协同沟通记录.md');
        const headers = {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'no-store',
          'content-disposition': `inline; filename="collab-report.md"; filename*=UTF-8''${filename}`,
          'content-length': Buffer.byteLength(markdown),
        };
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : markdown);
      },
    }), 'strata-collab: 压缩记录接口');
  });
}
