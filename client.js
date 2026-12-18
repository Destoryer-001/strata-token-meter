// Strata Token Meter — independent top overlay plugin (client half).
// Appears only while DSH is running; click for lazily-loaded 24h totals and chart.
window.__ModuleLoader__.load({
  id: 'strata-token-meter',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'strata-token-meter';
    const zh = {
      output: '输出',
      input: '输入',
      generating: '生成中…',
      reading: '读取提示词…',
      waiting: '准备中…',
      between: '执行工具中',
      idle: '已空闲',
      thisRequest: '本次',
      recent24: '24h',
      cloud24: '云端 24h',
      local24: '本地 24h',
      cloud24Short: '云端',
      local24Short: '本地',
      'usage-title': '用量 · 今日 / 本周 / 本月',
      'total-consumed': '今日合计',
      'avg-output': '平均输出',
      'input-breakdown': '输入',
      'cache-hit': '其中缓存',
      'output-breakdown': '输出',
      'hourly-output': '今日每小时词元消耗',
      legendInput: '输入',
      legendOutput: '输出',
      'chart-loading': '正在生成 24 小时图表…',
      'no-usage': '最近 24 小时暂无完成用量',
      'close-detail': '收起用量详情',
      ago24: '24 小时前',
      now: '现在',
      sourceNote: '本地：Strata 原生计量 · 云端：DSH 服务商回报',
      reconnecting: '数据重连中',
      'pill-title': '顶部实时 token 状态。点击查看 24 小时用量；本地速度为实时值，云端为 DSH 服务商实际回报。',
      'chart-label': '今日每小时 token 消耗柱状图',
      'week-total': '本周总量',
      'month-total': '本月总量',
      'period-note': '北京时间：每日 0 点切换今日统计 · 每周一 0 点切换本周 · 每月 1 日 0 点切换本月',
      tokens: '词元',
      details: '详情',
      collapse: '收起',
      'collab-standby': '协同待命',
      'collab-observing': '协同观察中',
      'collab-helping': '正在调用协同模型补充思路',
      'collab-replied': '协同建议已返回',
      'collab-continued': '主模型已继续处理',
      'collab-settled': '本轮协同已结束',
      'collab-error': '协同调用失败',
      'collab-title': '本地主模型协同状态',
      'report-link': '查看协同沟通压缩记录',
      'report-hint': '每次触发均保存到会话工作区的 .dsh-collab/reports。',
      'report-path': '最新压缩文件',
      'report-file-error': '记录文件写入失败',
    };
    const en = {
      output: 'Output',
      input: 'Input',
      generating: 'Generating…',
      reading: 'Reading prompt…',
      waiting: 'Preparing…',
      between: 'Running tools',
      idle: 'Idle',
      thisRequest: 'Step',
      recent24: '24h',
      cloud24: 'Cloud · 24h',
      local24: 'Local · 24h',
      cloud24Short: 'Cloud',
      local24Short: 'Local',
      'usage-title': 'Usage · today, week and month',
      'total-consumed': 'Today total',
      'avg-output': 'Avg. output',
      'input-breakdown': 'Input',
      'cache-hit': 'cached',
      'output-breakdown': 'Output',
      'hourly-output': "Today's hourly token consumption",
      legendInput: 'Input',
      legendOutput: 'Output',
      'chart-loading': 'Building the 24-hour chart…',
      'no-usage': 'No completed usage in the last 24 hours',
      'close-detail': 'Close usage details',
      ago24: '24h ago',
      now: 'Now',
      sourceNote: 'Local: native Strata metrics · Cloud: usage reported to DSH',
      reconnecting: 'reconnecting',
      'pill-title': 'Live token status at the top. Click for 24-hour usage. Local speed is live; cloud speed is measured from actual provider-reported usage.',
      'chart-label': "Today's hourly token consumption",
      'week-total': 'This week',
      'month-total': 'This month',
      'period-note': 'Beijing time: today resets at 00:00 daily · week at Monday 00:00 · month at day 1 00:00',
      tokens: 'tokens',
      details: 'Details',
      collapse: 'Collapse',
      'collab-standby': 'Collaboration standby',
      'collab-observing': 'Watching for stalls',
      'collab-helping': 'Asking the helper model for ideas…',
      'collab-replied': 'Helper suggestions returned',
      'collab-continued': 'Primary model continued',
      'collab-settled': 'Collaboration finished for this turn',
      'collab-error': 'Helper call failed',
      'collab-title': 'Local primary collaboration status',
      'report-link': 'View compressed collaboration record',
      'report-hint': 'Each trigger saves a record under .dsh-collab/reports in the session workspace.',
      'report-path': 'Latest compressed file',
      'report-file-error': 'Could not write the record file',
    };

    const inject = ['slots', 'locale'];

    function number(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
    function fmtInt(value) {
      const n = number(value);
      return n === null ? '—' : Math.round(n).toLocaleString('en-US');
    }
    function fmtCompact(value) {
      const n = number(value);
      if (n === null) return '—';
      if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)}B`;
      if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`;
      if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
      return Math.round(n).toLocaleString('en-US');
    }
    function fmtSpeed(value) {
      const n = number(value);
      if (n === null || n <= 0) return null;
      if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
      if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
      if (n >= 100) return n.toFixed(0);
      if (n >= 10) return n.toFixed(1);
      return n.toFixed(2);
    }
    function clock(value) {
      const n = number(value);
      if (n === null) return '';
      try { return new Date(n).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }); } catch { return ''; }
    }

    const CSS = [
      '.dsh-strata-meter{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483000;display:flex;flex-direction:column;align-items:center;gap:7px;pointer-events:none;font-family:inherit;color:var(--dsw-alias-label-primary);text-align:left}',
      '.dsh-strata-meter *{box-sizing:border-box}',
      '.dsh-strata-pill{pointer-events:auto;display:inline-flex;align-items:center;gap:7px;max-width:calc(100vw - 24px);height:32px;padding:0 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 72%,transparent);-webkit-backdrop-filter:blur(16px) saturate(1.35);backdrop-filter:blur(16px) saturate(1.35);box-shadow:0 4px 20px rgba(15,23,42,.14),inset 0 1px 0 rgba(255,255,255,.10);color:inherit;font:inherit;font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap;transition:background .18s ease,box-shadow .18s ease}',
      '.dsh-strata-pill:hover{background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 90%,transparent);box-shadow:0 5px 24px rgba(15,23,42,.20),inset 0 1px 0 rgba(255,255,255,.12)}',
      '.dsh-strata-pill:focus-visible,.dsh-strata-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.dsh-strata-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary);box-shadow:none}',
      '.dsh-strata-pill.is-live .dsh-strata-dot,.dsh-strata-pill.is-input .dsh-strata-dot{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 18%,transparent);animation:dshStrataPulse 1.8s ease-in-out infinite}',
      '.dsh-strata-pill.is-waiting .dsh-strata-dot{background:var(--dsw-alias-state-warn-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-warn-primary) 18%,transparent);animation:dshStrataPulse 1.35s ease-in-out infinite}',
      '.dsh-strata-model{font-weight:650;letter-spacing:.01em;max-width:185px;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-strata-metric{font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-strata-muted{color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.dsh-strata-sep{width:1px;height:12px;background:var(--dsw-alias-border-l2);opacity:.55;flex:none}',
      '.dsh-strata-chevron{font-size:10.5px;opacity:.62;margin-left:1px;font-weight:500}',
      '.dsh-strata-card{pointer-events:auto;width:min(430px,calc(100vw - 20px));max-height:min(72vh,540px);overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;padding:14px 16px 12px;background:var(--dsw-alias-bg-overlay);background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 94%,transparent);-webkit-backdrop-filter:blur(22px) saturate(1.3);backdrop-filter:blur(22px) saturate(1.3);box-shadow:0 14px 44px rgba(15,23,42,.22),inset 0 1px 0 rgba(255,255,255,.10);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}',
      '.dsh-strata-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.dsh-strata-eyebrow{font-size:10.5px;line-height:15px;color:var(--dsw-alias-label-secondary);margin-bottom:2px}',
      '.dsh-strata-title{font-size:15px;line-height:21px;font-weight:650;letter-spacing:.01em}',
      '.dsh-strata-close{width:25px;height:25px;flex:none;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:19px;line-height:1;cursor:pointer}',
      '.dsh-strata-close:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dsh-strata-stats{display:grid;grid-template-columns:1.15fr 1fr;gap:8px;margin:11px 0 8px}',
      '.dsh-strata-stat{padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.dsh-strata-stat-label{font-size:10.5px;line-height:15px;color:var(--dsw-alias-label-secondary);margin-bottom:2px}',
      '.dsh-strata-stat-value{display:flex;align-items:baseline;gap:4px;min-width:0}',
      '.dsh-strata-stat-value strong{font-size:21px;line-height:26px;font-weight:650;letter-spacing:-.02em}',
      '.dsh-strata-stat-unit{font-size:10.5px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-strata-kinds{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 8px}',
      '.dsh-strata-kind{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;padding:7px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 45%,transparent)}',
      '.dsh-strata-kind-label{display:inline-flex;align-items:center;gap:6px;font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dsh-strata-kinddot{width:6px;height:6px;border-radius:50%;flex:none}',
      '.dsh-strata-kinddot.cloud{background:var(--dsw-alias-brand-primary)}',
      '.dsh-strata-kinddot.local{background:var(--dsw-alias-state-success-primary)}',
      '.dsh-strata-kind strong{font-size:11.5px;line-height:17px;font-weight:650;color:var(--dsw-alias-label-primary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.dsh-strata-periods{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 8px}',
      '.dsh-strata-periodnote{grid-column:1/-1;font-size:10px;line-height:15px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-strata-breakdown{display:flex;flex-wrap:wrap;gap:3px 10px;font-size:11px;line-height:17px;color:var(--dsw-alias-label-secondary);margin-bottom:8px}',
      '.dsh-strata-breakdown b{font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-strata-models{display:grid;gap:4px;padding:7px 0 8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dsh-strata-modelrow{display:flex;align-items:center;gap:7px;min-width:0;font-size:11.5px;line-height:18px}',
      '.dsh-strata-modeldot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-brand-primary)}',
      '.dsh-strata-modeldot.local{background:var(--dsw-alias-state-success-primary)}',
      '.dsh-strata-modelname{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:80px}',
      '.dsh-strata-modelmeta{color:var(--dsw-alias-label-secondary);white-space:nowrap;font-size:11px}',
      '.dsh-strata-chart-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px;font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-strata-legend{display:inline-flex;align-items:center;gap:9px;font-size:10px;white-space:nowrap}',
      '.dsh-strata-legend i{display:inline-block;width:6px;height:6px;border-radius:2px;margin-right:3px;vertical-align:0}',
      '.dsh-strata-bars{display:grid;grid-template-columns:repeat(24,minmax(0,1fr));gap:3px;align-items:end;height:78px;margin-top:3px}',
      '.dsh-strata-bartrack{height:70px;display:flex;align-items:flex-end;border-radius:3px 3px 1px 1px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 7%,transparent);overflow:hidden}',
      '.dsh-strata-bar{width:100%;min-height:0;border-radius:3px 3px 1px 1px;overflow:hidden;position:relative;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 32%,transparent);transition:height .25s ease}',
      '.dsh-strata-bar-out{position:absolute;left:0;right:0;bottom:0;background:var(--dsw-alias-brand-primary)}',
      '.dsh-strata-axis{display:flex;justify-content:space-between;margin-top:4px;font-size:9.5px;line-height:13px;color:var(--dsw-alias-label-secondary);opacity:.9}',
      '.dsh-strata-footer{display:flex;justify-content:space-between;flex-wrap:wrap;gap:3px 8px;margin-top:9px;padding-top:7px;border-top:1px solid var(--dsw-alias-border-l1);font-size:10px;line-height:15px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-strata-footer .warn{color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-strata-empty{font-size:11px;color:var(--dsw-alias-label-secondary);padding:8px 0 2px}',
      '.dsh-strata-collabchip{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:11px;line-height:16px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:min(260px,46vw)}',
      '.dsh-strata-collabchip.is-helping{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 11%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-strata-collabchip.is-replied,.dsh-strata-collabchip.is-continued,.dsh-strata-collabchip.is-settled{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent)}',
      '.dsh-strata-collabchip.is-error{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-strata-collabdetail{display:grid;gap:7px;margin:10px 0 2px;padding:10px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent)}',
      '.dsh-strata-collabhead{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-strata-collabstate{font-size:12px;line-height:18px;font-weight:650;color:var(--dsw-alias-label-primary)}',
      '.dsh-strata-collabstate.is-helping,.dsh-strata-collabstate.is-error{color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-strata-collabdetailtext{font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-strata-reportlink{display:inline-block;font-size:11px;line-height:17px;color:var(--dsw-alias-brand-primary);text-decoration:none;font-weight:600;overflow-wrap:anywhere}',
      '.dsh-strata-reportlink:hover{text-decoration:underline}',
      '.dsh-strata-reportpath{font-size:10px;line-height:15px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-strata-reportnote{font-size:10px;line-height:15px;color:var(--dsw-alias-label-secondary)}',
      '@keyframes dshStrataPulse{0%,100%{opacity:1}50%{opacity:.5}}',
      '@media (max-width:720px){.dsh-strata-meter{top:6px;max-width:calc(100vw - 12px)}.dsh-strata-pill{height:30px;padding:0 9px;gap:5px;font-size:11px}.dsh-strata-hide-sm{display:none}.dsh-strata-sep.hide-sm{display:none}.dsh-strata-card{padding:12px 13px 10px}.dsh-strata-model{max-width:135px}.dsh-strata-collabchip{max-width:170px;font-size:10.5px;padding:0 6px}.dsh-strata-kinds,.dsh-strata-periods{gap:5px}.dsh-strata-kind{padding:6px 7px;gap:4px}.dsh-strata-kind-label{font-size:10px}}',
      '@media (prefers-reduced-motion:reduce){.dsh-strata-dot,.dsh-strata-bar{animation:none!important;transition:none!important}}',
    ].join('');

    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'strata-autostart: dictionaries');

      function TelemetryBar(props) {
        const [data, setData] = React.useState(null);
        const [open, setOpen] = React.useState(false);
        const [error, setError] = React.useState(false);
        const [collab, setCollab] = React.useState(null);
        // 顶部胶囊是 root 作用域的 shell.overlay；用 DSH 的标准 root hooks 取得当前主视图
        // 真正打开的会话，协同项只跟随这个会话，而不是跟随全局最近一次运行。
        const activePanelId = props.usePanelInfo(info => info.activePanelId);
        const retainedSessionId = props.useSessions((state) => {
          const sessions = state && state.byId ? Object.values(state.byId) : [];
          const current = sessions.find(session => ((session && session.retainedBy && session.retainedBy.mainView) || 0) > 0);
          return current ? current.id : null;
        });
        const currentSessionId = activePanelId === null ? retainedSessionId : null;

        React.useEffect(() => {
          let alive = true;
          let inFlight = false;
          const poll = async () => {
            if (inFlight || !alive) return;
            inFlight = true;
            try {
              const res = await fetch(`/api/strata-token-meter/telemetry${open ? '?detail=1' : ''}`, { credentials: 'same-origin', cache: 'no-store' });
              if (!res.ok) throw new Error(`telemetry ${res.status}`);
              const json = await res.json();
              if (!alive || !json || typeof json !== 'object') return;
              setData(json);
              setError(false);
            } catch {
              if (alive) setError(true); // Keep the last good snapshot visible while reconnecting.
            } finally {
              inFlight = false;
            }
          };
          poll();
          // The host store is shared by all windows; poll only this tiny snapshot. The chart
          // payload is requested only while the user has opened the details.
          const timer = setInterval(poll, open ? 1000 : 650);
          return () => { alive = false; clearInterval(timer); };
        }, [open]);

        React.useEffect(() => {
          let alive = true;
          let inFlight = false;
          setCollab(null);
          if (!currentSessionId) return () => { alive = false; };
          const pollCollab = async () => {
            if (inFlight || !alive) return;
            inFlight = true;
            try {
              const res = await fetch(`/api/strata-collab/status?sessionId=${encodeURIComponent(currentSessionId)}`, { credentials: 'same-origin', cache: 'no-store' });
              if (res.status === 404) {
                // 新插件可独立关闭/卸载；没有它时 Token 状态栏维持原行为，不报错。
                if (alive) setCollab(null);
                return;
              }
              if (!res.ok) return;
              const json = await res.json();
              if (!alive || !json || typeof json !== 'object') return;
              if (json.sessionId === currentSessionId) setCollab(json);
            } catch {
              // 暂时断线时保留上一份已验证状态；切换会话时 effect 会清空，不会串会话。
            } finally {
              inFlight = false;
            }
          };
          pollCollab();
          // 会话选择/窗口切换最多在一个很短的轮询间隔内反映到协同提示；不新增推送通道。
          const collabTimer = setInterval(pollCollab, 400);
          return () => { alive = false; clearInterval(collabTimer); };
        }, [currentSessionId]);

        const collabNow = collab && collab.active === true && collab.sessionId === currentSessionId ? collab : null;
        const collabLabel = collabNow ? (() => {
          const key = `collab-${collabNow.phase}`;
          const text = t(key);
          return text && text !== key ? text : String(collabNow.label || t('collab-standby'));
        })() : '';
        const runSessionId = data && data.run && data.run.sessionId ? String(data.run.sessionId) : null;
        const runBelongs = !currentSessionId || !runSessionId || runSessionId === currentSessionId;
        const active = !!(data && data.active && data.run && runBelongs);
        // 有任务运行时显示；本地主模型空闲时也保留协同状态胶囊；
        // 用户展开详情后，即使运行结束也保留到用户主动收起。
        if (!active && !open && !collabNow) return null;
        const run = active ? data.run : null;
        const totals = data && data.totals24h ? data.totals24h : null;
        const chart = data && data.chart && Array.isArray(data.chart.hours) ? data.chart.hours : null;

        const outSpeed = run ? fmtSpeed(run.outputTokPerSec) : null;
        const inSpeed = run ? fmtSpeed(run.inputTokPerSec) : null;
        let metric;
        let stateClass = 'is-idle';
        if (!run) {
          if (collabNow) {
            metric = collabLabel;
            stateClass = collabNow.phase === 'helping' || collabNow.phase === 'error'
              ? 'is-waiting'
              : (collabNow.phase === 'replied' || collabNow.phase === 'continued' || collabNow.phase === 'settled' ? 'is-live' : 'is-idle');
          } else {
            metric = t('idle');
          }
        } else if (run.phase === 'input') {
          metric = inSpeed ? `${t('input')} ${inSpeed} tok/s` : t('reading');
          stateClass = inSpeed ? 'is-input' : 'is-waiting';
        } else if (outSpeed) {
          metric = `${t('output')} ${outSpeed} tok/s`;
          stateClass = run.phase === 'between' ? 'is-live' : 'is-live';
        } else if (run.phase === 'output' || run.phase === 'between') {
          metric = run.phase === 'between' ? t('between') : t('generating');
          stateClass = 'is-waiting';
        } else if (run.phase === 'waiting') {
          metric = run.kind === 'cloud' ? t('generating') : t('waiting');
          stateClass = 'is-waiting';
        } else {
          metric = inSpeed ? `${t('input')} ${inSpeed} tok/s` : t('reading');
          stateClass = inSpeed ? 'is-input' : 'is-waiting';
        }
        const modelName = run ? String(run.modelLabel || run.model || '') : (collabNow ? String(collabNow.modelLabel || collabNow.model || '') : '');
        const showSecondaryInput = !!run && run.phase !== 'input' && !!inSpeed;
        const requestTotal = run && number(run.totalTokens) !== null ? fmtCompact(run.totalTokens) : null;
        const total24 = totals ? fmtCompact(totals.totalTokens) : null;
        const cloudKind = totals && totals.byKind && totals.byKind.cloud ? totals.byKind.cloud : null;
        const localKind = totals && totals.byKind && totals.byKind.local ? totals.byKind.local : null;
        const hasSplit24 = !!(cloudKind || localKind);
        const cloud24 = cloudKind ? fmtCompact(cloudKind.totalTokens) : null;
        const local24 = localKind ? fmtCompact(localKind.totalTokens) : null;
        const split24Text = hasSplit24
          ? `${t('cloud24Short')} 24h ${cloud24 ?? '—'} tok · ${t('local24Short')} 24h ${local24 ?? '—'} tok`
          : '';

        const collabTitle = collabNow
          ? `${t('collab-title')}：${collabLabel}${collabNow.detail ? ` · ${collabNow.detail}` : ''}${collabNow.report && collabNow.report.path ? `\n${t('report-hint')}\n${collabNow.report.path}` : ''}`
          : '';
        const title = `${modelName ? `${modelName} · ` : ''}${metric}${requestTotal ? ` · ${t('thisRequest')} ${requestTotal} tok` : ''}${hasSplit24 ? ` · ${split24Text}` : (total24 ? ` · ${t('recent24')} ${total24} tok` : '')}\n${t('pill-title')}${collabTitle ? `\n${collabTitle}` : ''}`;

        const pillChildren = [
          h('span', { key: 'dot', className: 'dsh-strata-dot' }),
          (active || collabNow) ? h('span', { key: 'model', className: 'dsh-strata-model', title: modelName || undefined }, modelName) : null,
          h('span', { key: 'sep1', className: 'dsh-strata-sep' }),
          h('span', { key: 'metric', className: 'dsh-strata-metric' }, metric),
        ];
        if (collabNow && run) pillChildren.push(
          h('span', { key: 'collabsep', className: 'dsh-strata-sep' }),
          h('span', { key: 'collab', className: `dsh-strata-collabchip is-${collabNow.phase}`, title: collabNow.detail || collabLabel }, collabLabel),
        );
        if (showSecondaryInput) pillChildren.push(h('span', { key: 'in', className: 'dsh-strata-muted dsh-strata-hide-sm' }, `${t('input')} ${inSpeed} tok/s`));
        if (requestTotal !== null) pillChildren.push(h('span', { key: 'reqsep', className: 'dsh-strata-sep dsh-strata-hide-sm' }), h('span', { key: 'req', className: 'dsh-strata-muted dsh-strata-hide-sm' }, `${t('thisRequest')} ${requestTotal} tok`));
        if (hasSplit24) {
          pillChildren.push(h('span', { key: 'daysep', className: 'dsh-strata-sep' }), h('span', { key: 'day', className: 'dsh-strata-muted dsh-strata-hide-sm' }, split24Text));
        } else if (total24 !== null) {
          pillChildren.push(h('span', { key: 'daysep', className: 'dsh-strata-sep' }), h('span', { key: 'day', className: 'dsh-strata-muted dsh-strata-hide-sm' }, `${t('recent24')} ${total24} tok`));
        }
        pillChildren.push(h('span', { key: 'chev', className: 'dsh-strata-chevron' }, open ? t('collapse') : t('details')));

        const blocks = [
          h('style', { key: 'css' }, CSS),
          h('button', {
            key: 'pill', type: 'button', className: `dsh-strata-pill ${stateClass}`,
            onClick: () => setOpen((value) => !value), 'aria-expanded': open,
            'aria-controls': open ? 'dsh-strata-detail' : undefined, title,
          }, ...pillChildren),
        ];

        if (open) {
          const report = collabNow && collabNow.report ? collabNow.report : null;
          const collabBlock = collabNow ? h('div', { key: 'collab-detail', className: 'dsh-strata-collabdetail' },
            h('div', { className: 'dsh-strata-collabhead' },
              h('span', null, t('collab-title')),
              h('span', { title: collabNow.detail || '' }, `${collabNow.helper && collabNow.helper.label ? collabNow.helper.label : 'DeepSeek'} · ${collabNow.modelLabel || ''}`),
            ),
            h('div', { className: `dsh-strata-collabstate is-${collabNow.phase}` }, collabLabel),
            collabNow.detail ? h('div', { className: 'dsh-strata-collabdetailtext' }, collabNow.detail) : null,
            report ? h('div', null,
              h('a', {
                className: 'dsh-strata-reportlink', href: report.url, target: '_blank', rel: 'noopener noreferrer',
                title: report.path || report.name,
              }, `${t('report-link')}：${report.name}`),
              report.path ? h('div', { className: 'dsh-strata-reportpath', title: report.path }, report.path) : null,
              report.fileError ? h('div', { className: 'dsh-strata-collabdetailtext', style: { color: 'var(--dsw-alias-state-warn-primary)' } }, `${t('report-file-error')}：${report.fileError}`) : null,
            ) : null,
            h('div', { className: 'dsh-strata-reportnote' }, t('report-hint')),
          ) : null;
          const statCards = h('div', { key: 'stats', className: 'dsh-strata-stats' },
            h('div', { className: 'dsh-strata-stat' },
              h('div', { className: 'dsh-strata-stat-label' }, t('total-consumed')),
              h('div', { className: 'dsh-strata-stat-value' }, h('strong', null, totals ? fmtInt(totals.totalTokens) : '—'), h('span', { className: 'dsh-strata-stat-unit' }, 'tok')),
            ),
            h('div', { className: 'dsh-strata-stat' },
              h('div', { className: 'dsh-strata-stat-label' }, t('avg-output')),
              h('div', { className: 'dsh-strata-stat-value' }, h('strong', null, totals && fmtSpeed(totals.avgOutputTokPerSec) ? fmtSpeed(totals.avgOutputTokPerSec) : '—'), h('span', { className: 'dsh-strata-stat-unit' }, 'tok/s')),
            ),
          );
          const breakdown = h('div', { key: 'breakdown', className: 'dsh-strata-breakdown' },
            h('span', null, `${t('input-breakdown')} `, h('b', null, totals ? fmtInt(totals.inputTokens) : '—'), totals && totals.cachedTokens > 0 ? `（${t('cache-hit')} ${fmtInt(totals.cachedTokens)}）` : ''),
            h('span', null, `${t('output-breakdown')} `, h('b', null, totals ? fmtInt(totals.outputTokens) : '—')),
          );
          const kindSplit = hasSplit24 ? h('div', { key: 'kinds', className: 'dsh-strata-kinds' },
            h('div', { className: 'dsh-strata-kind' },
              h('span', { className: 'dsh-strata-kind-label' }, h('i', { className: 'dsh-strata-kinddot cloud' }), t('cloud24')),
              h('strong', null, `${cloudKind ? fmtInt(cloudKind.totalTokens) : '—'} tok`),
            ),
            h('div', { className: 'dsh-strata-kind' },
              h('span', { className: 'dsh-strata-kind-label' }, h('i', { className: 'dsh-strata-kinddot local' }), t('local24')),
              h('strong', null, `${localKind ? fmtInt(localKind.totalTokens) : '—'} tok`),
            ),
          ) : null;
          const periodTotals = data && data.periodTotals ? data.periodTotals : null;
          const weekTotal = periodTotals && periodTotals.week && number(periodTotals.week.totalTokens) !== null
            ? fmtInt(periodTotals.week.totalTokens) : null;
          const monthTotal = periodTotals && periodTotals.month && number(periodTotals.month.totalTokens) !== null
            ? fmtInt(periodTotals.month.totalTokens) : null;
          const periodBlock = (weekTotal !== null || monthTotal !== null) ? h('div', { key: 'periods', className: 'dsh-strata-periods' },
            h('div', { className: 'dsh-strata-kind' },
              h('span', { className: 'dsh-strata-kind-label' }, t('week-total')),
              h('strong', null, `${weekTotal ?? '—'} tok`),
            ),
            h('div', { className: 'dsh-strata-kind' },
              h('span', { className: 'dsh-strata-kind-label' }, t('month-total')),
              h('strong', null, `${monthTotal ?? '—'} tok`),
            ),
            h('div', { className: 'dsh-strata-periodnote' }, t('period-note')),
          ) : null;
          const models = totals && Array.isArray(totals.models) && totals.models.length
            ? h('div', { key: 'models', className: 'dsh-strata-models' }, ...totals.models.map((m, i) => h('div', { key: `${m.key || m.model || i}`, className: 'dsh-strata-modelrow' },
              h('i', { className: `dsh-strata-modeldot${m.kind === 'local' ? ' local' : ''}` }),
              h('span', { className: 'dsh-strata-modelname', title: m.label }, m.label || m.model || ''),
              h('span', { className: 'dsh-strata-modelmeta' }, `${fmtCompact(m.totalTokens)} tok · ${fmtSpeed(m.avgOutputTokPerSec) || '—'} tok/s`),
            )))
            : h('div', { key: 'models-empty', className: 'dsh-strata-empty' }, t('no-usage'));

          let chartBlock;
          if (!chart) {
            chartBlock = h('div', { key: 'chart-loading', className: 'dsh-strata-empty' }, t('chart-loading'));
          } else {
            const max = Math.max(1, ...chart.map((part) => number(part.totalTokens) || 0));
            const bars = chart.map((part, hourIndex) => {
              const total = Math.max(0, number(part.totalTokens) || 0);
              const output = Math.max(0, number(part.outputTokens) || 0);
              const input = Math.max(0, number(part.inputTokens) || 0);
              const height = total > 0 ? Math.max(2, Math.round((total / max) * 100)) : 0;
              const outRatio = total > 0 ? Math.max(0, Math.min(100, (output / total) * 100)) : 0;
              const startLabel = `${String(hourIndex).padStart(2, '0')}:00`;
              const endLabel = `${String(hourIndex + 1).padStart(2, '0')}:00`;
              const tooltip = `${startLabel}–${endLabel} · ${t('input-breakdown')} ${fmtInt(input)} · ${t('output-breakdown')} ${fmtInt(output)} · ${t('tokens')} ${fmtInt(total)}`;
              return h('div', { key: part.t, className: 'dsh-strata-bartrack', title: tooltip },
                total > 0 ? h('div', { className: 'dsh-strata-bar', style: { height: `${height}%` } },
                  output > 0 ? h('div', { className: 'dsh-strata-bar-out', style: { height: `max(2px, ${outRatio}%)` } }) : null,
                ) : null,
              );
            });
            chartBlock = h('div', { key: 'chart' },
              h('div', { className: 'dsh-strata-chart-head' },
                h('span', null, t('hourly-output')),
                h('span', { className: 'dsh-strata-legend' },
                  h('span', null, h('i', { style: { background: 'color-mix(in srgb, var(--dsw-alias-label-secondary) 32%, transparent)' } }), t('legendInput')),
                  h('span', null, h('i', { style: { background: 'var(--dsw-alias-brand-primary)' } }), t('legendOutput')),
                ),
              ),
              h('div', { className: 'dsh-strata-bars', role: 'img', 'aria-label': t('chart-label') }, ...bars),
              h('div', { className: 'dsh-strata-axis' }, h('span', null, '00:00'), h('span', null, ''), h('span', null, '24:00')),
            );
          }

          const footer = h('div', { key: 'footer', className: 'dsh-strata-footer' },
            h('span', null, t('sourceNote')),
            h('span', { className: error ? 'warn' : undefined }, error ? t('reconnecting') : (data && data.generatedAt ? clock(data.generatedAt) : '')),
          );

          blocks.push(h('section', {
            key: 'detail', id: 'dsh-strata-detail', className: 'dsh-strata-card', role: 'region', 'aria-label': t('usage-title'),
          },
            h('div', { className: 'dsh-strata-head' },
              h('div', null,
                h('div', { className: 'dsh-strata-eyebrow' }, run || collabNow ? modelName : t('idle')),
                h('div', { className: 'dsh-strata-title' }, t('usage-title')),
              ),
              h('button', { type: 'button', className: 'dsh-strata-close', 'aria-label': t('close-detail'), title: t('close-detail'), onClick: () => setOpen(false) }, '×'),
            ),
            collabBlock, statCards, kindSplit, periodBlock, breakdown, models, chartBlock, footer,
          ));
        }

        return h('div', { className: 'dsh-strata-meter', 'data-strata-telemetry': '1' }, ...blocks);
      }

      // Frame-wide top overlay. A fresh id is added beside shipped entries; pointer events stay
      // confined to our pill/card, so the layer remains click-through everywhere else.
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'strata-token-meter', order: 20,
      }, TelemetryBar));
    }

    return { inject, apply };
  },
});
