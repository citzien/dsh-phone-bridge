#!/usr/bin/env node
/**
 * dsh-phone-bridge — 把 DSH 的「审批请求」和「提问（选择选项）」推送到手机，
 * 并在手机上用极简网页完成批准 / 拒绝 / 选择。
 *
 * 架构：本程序是 DSH 的「旁路客户端」——像第二个浏览器标签页一样，
 * 通过 DSH 自带的 HTTP API 工作，零侵入宿主：
 *   - GET  {DSH}/api/events.mux   （SSE 事件流：收到 approval/requested、question/requested 等帧）
 *   - POST {DSH}/api/respond      （回显 rpcId + 决策，先到先得；与桌面 GUI 互不冲突）
 *
 * 依赖：Node.js >= 18（内置 fetch）。零 npm 依赖。
 *
 * 用法：
 *   node bridge.mjs
 * 首次运行自动生成 config.json（含随机 accessKey 与 ntfy topic），并打印手机访问地址。
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(ROOT, 'config.json');
const EXAMPLE_PATH = join(ROOT, 'config.example.json');
const LOG_PATH = join(ROOT, 'bridge.log');

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { appendFileSync(LOG_PATH, line + '\n'); } catch { /* 日志失败不致命 */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function lanIP() {
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/* ------------------------------------------------------------------ */
/* 配置                                                               */
/* ------------------------------------------------------------------ */

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    let example = {};
    try { example = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')); } catch { /* 无样例则用默认 */ }
    const cfg = structuredClone(DEFAULTS);
    const merged = { ...cfg, ...example, web: { ...cfg.web, ...(example.web ?? {}) }, dsh: { ...cfg.dsh, ...(example.dsh ?? {}) }, push: { ...cfg.push, ...(example.push ?? {}) } };
    merged.web.accessKey ||= randomBytes(16).toString('hex');
    merged.push.ntfy.topic ||= 'dsh-' + randomBytes(6).toString('hex');
    merged.web.publicBaseUrl ||= `http://${lanIP()}:${merged.web.port}`;
    writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2));
    log(`已生成配置文件 ${CONFIG_PATH}`);
  }
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  cfg.web ??= {};
  cfg.web.accessKey ||= randomBytes(16).toString('hex');
  cfg.push ??= {};
  cfg.push.ntfy ??= {};
  cfg.push.ntfy.topic ||= 'dsh-' + randomBytes(6).toString('hex');
  return cfg;
}

const DEFAULTS = {
  dsh: { baseUrl: 'http://127.0.0.1:3080', timeoutMs: 10000 },
  web: { host: '0.0.0.0', port: 3377, publicBaseUrl: '', accessKey: '' },
  push: {
    enabled: true,
    channel: 'ntfy', // ntfy | bark | serverchan | wecom
    ntfy: { url: 'https://ntfy.sh', topic: '' },
    bark: { url: '' },
    serverchan: { sendKey: '' },
    wecom: { webhookUrl: '' },
  },
  ttlMinutes: 1440, // 条目（含已处理）保留时长
};

const cfg = loadConfig();
const KEY = cfg.web.accessKey;

/* ------------------------------------------------------------------ */
/* 条目注册表：token -> item                                            */
/* ------------------------------------------------------------------ */

/** @type {Map<string, object>} */
const items = new Map();
/** 重连重放去重：approvalId / 提问 rpcId */
const seen = { approval: new Set(), question: new Set() };
let connected = false;

function newItem(kind, { rpcId, sessionId, approvalId, toolName, callId, reason, questions }) {
  return {
    token: randomUUID().replace(/-/g, ''),
    kind, // 'approval' | 'question'
    rpcId,
    sessionId,
    approvalId,
    toolName,
    callId,
    reason,
    questions,
    status: 'pending', // pending | decided | expired
    outcome: null,     // allowed-once | rejected | cancelled | answered | ...
    createdAt: Date.now(),
    decidedAt: null,
    pushError: null,
  };
}

function addItem(item, pushedKey) {
  items.set(item.token, item);
  seen[pushedKey].add(item.kind === 'approval' ? item.approvalId : item.rpcId);
  return item;
}

function itemByApproval(approvalId) {
  for (const it of items.values()) if (it.kind === 'approval' && it.approvalId === approvalId) return it;
  return undefined;
}

function itemByQuestion(rpcId) {
  for (const it of items.values()) if (it.kind === 'question' && it.rpcId === rpcId) return it;
  return undefined;
}

function markDecided(item, outcome) {
  item.status = 'decided';
  item.outcome = outcome;
  item.decidedAt = Date.now();
}

/* ------------------------------------------------------------------ */
/* 事件帧处理                                                           */
/* ------------------------------------------------------------------ */

function handleFrame(rpcId, frame) {
  switch (frame.type) {
    case 'approval/requested': onApprovalRequested(rpcId, frame); break;
    case 'question/requested': onQuestionRequested(rpcId, frame); break;
    case 'approval/resolved': {
      const it = itemByApproval(frame.approvalId);
      if (it && it.status === 'pending') markDecided(it, frame.outcome);
      break;
    }
    case 'question/resolved': {
      const it = itemByQuestion(frame.questionRpcId);
      if (it && it.status === 'pending') markDecided(it, frame.outcome);
      break;
    }
    default: break; // session/event 等其它帧与本桥无关
  }
}

function onApprovalRequested(rpcId, frame) {
  const { sessionId, approvalId, toolName, callId, reason } = frame;
  const existing = itemByApproval(approvalId);
  if (existing) return; // 重连重放，已跟踪
  const item = addItem(newItem('approval', { rpcId, sessionId, approvalId, toolName, callId, reason }), 'approval');
  log(`收到审批请求 #${approvalId.slice(0, 8)} tool=${toolName} session=${sessionId}`);
  void pushItem(item);
}

function onQuestionRequested(rpcId, frame) {
  const { sessionId, questions } = frame;
  if (itemByQuestion(rpcId)) return; // 重放去重（rpcId 是稳定逻辑 id）
  const item = addItem(newItem('question', { rpcId, sessionId, questions }), 'question');
  log(`收到提问请求 ${questions.length} 个问题 session=${sessionId}`);
  void pushItem(item);
}

/* ------------------------------------------------------------------ */
/* 推送（ntfy / bark / serverchan / wecom）                             */
/* ------------------------------------------------------------------ */

function decisionUrl(item) {
  return `${cfg.web.publicBaseUrl}/a/${item.token}?k=${encodeURIComponent(KEY)}`;
}

function summaryOf(item) {
  if (item.kind === 'approval') {
    const why = item.reason ? `：${item.reason}` : '';
    return `需要批准操作【${item.toolName}】${why}`;
  }
  const q = item.questions?.[0];
  const head = q?.header ?? 'DSH 提问';
  const more = item.questions.length > 1 ? `（共 ${item.questions.length} 个问题）` : '';
  return `${head}${more}：${q?.question ?? ''}`.slice(0, 120);
}

/** 解析启用的推送通道列表：优先 push.channels 数组，回退到单值 push.channel，最后默认 ntfy。 */
function enabledChannels() {
  if (Array.isArray(cfg.push.channels) && cfg.push.channels.length > 0) return cfg.push.channels;
  if (cfg.push.channel) return [cfg.push.channel];
  return ['ntfy'];
}

async function pushItem(item) {
  if (cfg.push.enabled !== true) return;
  const click = decisionUrl(item);
  const title = item.kind === 'approval' ? '🔔 DSH 需要批准' : '❓ DSH 需要选择';
  const message = summaryOf(item);
  const failures = [];
  for (const ch of enabledChannels()) {
    try {
      await pushChannel(ch, title, message, click);
      log(`已推送 → ${ch}`);
    } catch (e) {
      const reason = String(e.message ?? e);
      failures.push(`${ch}: ${reason}`);
      log(`推送失败 [${ch}]: ${reason}`);
    }
  }
  if (failures.length > 0) item.pushError = failures.join(' | ');
}

async function pushChannel(channel, title, message, click) {
  const timeout = { signal: AbortSignal.timeout(8000) };
  if (channel === 'bark') {
    const base = cfg.push.bark?.url;
    if (!base) throw new Error('未配置 push.bark.url');
    const resp = await fetch(base, { ...timeout, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, body: message, url: click }) });
    const body = await resp.json().catch(() => ({}));
    // bark：code === 200 表示成功（其返回体为 {code, message, timestamp}）
    if (!resp.ok || body.code !== 200) throw new Error(`bark 发送失败: ${body.message || `HTTP ${resp.status}`}`);
    return;
  }
  if (channel === 'serverchan') {
    const key = cfg.push.serverchan?.sendKey;
    if (!key) throw new Error('未配置 push.serverchan.sendKey');
    const desp = `${message}\n\n[👉 点击处理](${click})`;
    const resp = await fetch(`https://sctapi.ftqq.com/${key}.send`, {
      ...timeout, method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title, desp }).toString(),
    });
    const body = await resp.json().catch(() => ({}));
    // Server酱：code === 0 表示发送成功；非 0 是错误（key 无效/超额等）
    if (!resp.ok || body.code !== 0) throw new Error(`serverchan 发送失败: ${body.message || `HTTP ${resp.status}`}`);
    return;
  }
  if (channel === 'wecom') {
    const hook = cfg.push.wecom?.webhookUrl;
    if (!hook) throw new Error('未配置 push.wecom.webhookUrl');
    const content = `**${title}**\n> ${message.replace(/\n/g, '\n> ')}\n> [👉 点击处理](${click})`;
    const resp = await fetch(hook, { ...timeout, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }) });
    const body = await resp.json().catch(() => ({}));
    // 企业微信：errcode === 0 表示成功
    if (!resp.ok || body.errcode !== 0) throw new Error(`wecom 发送失败: ${body.errmsg || `HTTP ${resp.status}`}`);
    return;
  }
  if (channel === 'ntfy') {
    // 注意：发布到「根路径」并把 topic 放进 JSON body（ntfy.sh 实测只有这种形式
    // 会解析 title/click 等字段；URL 带 topic 时 body 会被当纯文本）。
    const ntfyUrl = cfg.push.ntfy?.url || 'https://ntfy.sh';
    const topic = cfg.push.ntfy.topic;
    if (!topic) throw new Error('未配置 push.ntfy.topic');
    const resp = await fetch(`${ntfyUrl}/`, {
      ...timeout, method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic, title, message, click, tags: ['dsh'], priority: 4 }),
    });
    if (!resp.ok) throw new Error(`ntfy HTTP ${resp.status}`);
    return;
  }
  throw new Error(`未知推送通道: ${channel}`);
}

/* ------------------------------------------------------------------ */
/* DSH 事件流（WebSocket + 自动重连；本部署 SSE 被 426 拒绝，仅支持 WS）  */
/* ------------------------------------------------------------------ */

function wsUrl(base, path) {
  const u = new URL(path, base);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

function connectOnce() {
  return new Promise((resolve, reject) => {
    let opened = false;
    let ws;
    try {
      ws = new WebSocket(wsUrl(cfg.dsh.baseUrl, '/api/events.mux'));
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      if (!opened) { try { ws.close(); } catch { /* 已关闭 */ } reject(new Error('websocket 打开超时')); }
    }, 10000);
    ws.onopen = () => {
      opened = true;
      clearTimeout(timer);
      connected = true;
      log(`已连接 DSH 事件流 ${cfg.dsh.baseUrl}`);
    };
    ws.onerror = () => {
      if (!opened) { clearTimeout(timer); reject(new Error('websocket 连接失败')); }
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let env;
      try { env = JSON.parse(ev.data); } catch { return; }
      handleFrame(env.rpcId, env.payload);
    };
    ws.onclose = (ev) => {
      clearTimeout(timer);
      if (opened) resolve();
      else reject(new Error(`websocket 在打开前关闭 (code ${ev.code})`));
    };
  });
}

async function muxLoop() {
  let delay = 1000;
  while (true) {
    try {
      await connectOnce();
      delay = 1000;
    } catch (e) {
      connected = false;
      log(`事件流断开: ${e.message ?? e}，${delay / 1000}s 后重连`);
      await sleep(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 决策转发 → DSH /api/respond                                          */
/* ------------------------------------------------------------------ */

async function respondToDsh(clientResponse) {
  const resp = await fetch(`${cfg.dsh.baseUrl}/api/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(clientResponse),
    signal: AbortSignal.timeout(10000),
  });
  return resp.json().catch(() => ({ accepted: false, reason: 'bad-http-response' }));
}

async function decide(token, body) {
  const item = items.get(token);
  if (!item) return { accepted: false, reason: 'unknown-token' };
  if (item.status !== 'pending') return { accepted: false, reason: 'not-pending', status: item.status };

  let clientResponse;
  let outcome;
  if (item.kind === 'approval') {
    outcome = body.action === 'reject' ? 'rejected' : 'allowed-once';
    clientResponse = {
      type: 'client-response', rpcId: item.rpcId,
      result: { ok: true, value: { sessionId: item.sessionId, approvalId: item.approvalId, outcome } },
    };
  } else {
    if (body.cancel === true) {
      clientResponse = {
        type: 'client-response', rpcId: item.rpcId,
        result: { ok: false, error: { code: 'cancelled', message: 'phone bridge: user cancelled', details: {} } },
      };
      outcome = 'cancelled';
    } else {
      clientResponse = {
        type: 'client-response', rpcId: item.rpcId,
        result: { ok: true, value: { sessionId: item.sessionId, answer: { answers: body.answers ?? [] } } },
      };
      outcome = 'answered';
    }
  }

  const receipt = await respondToDsh(clientResponse);
  if (receipt.accepted === true) {
    markDecided(item, outcome);
    log(`已在手机端处理 ${item.kind} #${item.token.slice(0, 8)} → ${outcome}`);
  } else {
    log(`处理未生效（可能已被其他端处理）: ${receipt.reason ?? 'unknown'}`);
  }
  return receipt;
}

/* ------------------------------------------------------------------ */
/* 手机 Web 界面                                                        */
/* ------------------------------------------------------------------ */

const CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin: 0; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #0f1115; color: #e8eaf0; }
  .wrap { max-width: 560px; margin: 0 auto; padding: 16px 14px 48px; }
  h1 { font-size: 20px; margin: 8px 0 4px; }
  .sub { color: #8b93a7; font-size: 13px; margin: 0 0 16px; }
  .card { background: #181c24; border: 1px solid #262c38; border-radius: 12px;
          padding: 14px; margin-bottom: 12px; }
  .badge { display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px;
           background: #24304a; color: #9db8ff; margin-right: 8px; }
  .badge.q { background: #3a2f22; color: #ffd28a; }
  .badge.done { background: #223a2a; color: #7ee2a8; }
  .badge.cancel { background: #3a2226; color: #ff9da8; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .meta { color: #8b93a7; font-size: 12px; margin-top: 8px; }
  .tool, .qtext { font-size: 15px; line-height: 1.5; margin: 6px 0 2px; word-break: break-word; }
  .reason { color: #aab2c5; font-size: 13px; margin: 4px 0 0; word-break: break-word; white-space: pre-wrap; }
  a.btn { display: block; text-align: center; text-decoration: none; border-radius: 10px;
          padding: 12px; font-size: 15px; margin-top: 10px; background: #2b6de8; color: #fff; }
  .empty { color: #8b93a7; text-align: center; padding: 40px 0; }
  button { font: inherit; border: 0; border-radius: 10px; padding: 13px; font-size: 15px;
           cursor: pointer; }
  .btn-allow { background: #2b6de8; color: #fff; width: 100%; margin-bottom: 10px; }
  .btn-reject { background: #3a2226; color: #ff9da8; width: 100%; }
  .btn-ok { background: #2b6de8; color: #fff; width: 100%; margin-bottom: 10px; }
  .btn-cancel { background: #262c38; color: #aab2c5; width: 100%; }
  button:disabled { opacity: .5; }
  fieldset { border: 0; padding: 0; margin: 0 0 14px; }
  legend { font-weight: 600; margin-bottom: 6px; }
  .detail { color: #8b93a7; font-size: 13px; margin: 0 0 8px; }
  label.opt { display: flex; align-items: flex-start; gap: 10px; background: #181c24;
              border: 1px solid #262c38; border-radius: 10px; padding: 12px; margin-bottom: 8px; }
  label.opt input { margin-top: 3px; accent-color: #2b6de8; width: 18px; height: 18px; }
  label.opt .desc { color: #8b93a7; font-size: 12px; margin-top: 2px; }
  input[type=text] { width: 100%; background: #181c24; border: 1px solid #262c38; color: #e8eaf0;
                     border-radius: 10px; padding: 12px; font: inherit; }
  .result { margin-top: 12px; padding: 12px; border-radius: 10px; font-size: 14px; text-align: center; }
  .result.ok { background: #223a2a; color: #7ee2a8; }
  .result.bad { background: #3a2226; color: #ff9da8; }
  .result.info { background: #262c38; color: #aab2c5; }
  pre { white-space: pre-wrap; word-break: break-word; }
  .footer { color: #5b6273; font-size: 12px; text-align: center; margin-top: 24px; }
`;

function pageShell(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f1115"><title>${esc(title)}</title>
<style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

function listPage() {
  const now = Date.now();
  const pend = [...items.values()].filter((i) => i.status === 'pending');
  const done = [...items.values()].filter((i) => i.status !== 'pending').sort((a, b) => b.decidedAt - a.decidedAt);
  const card = (item) => {
    const badgeCls = item.kind === 'approval' ? '' : ' q';
    const badgeTxt = item.kind === 'approval' ? '审批' : '提问';
    const title = item.kind === 'approval'
      ? esc(item.toolName)
      : esc((item.questions?.[0]?.header ?? '问题') + (item.questions.length > 1 ? `（${item.questions.length}）` : ''));
    const sub = item.kind === 'approval' ? esc(item.reason ?? '') : esc(item.questions?.[0]?.question ?? '');
    const statusBadge = item.status === 'pending'
      ? `<span class="badge">待处理</span>`
      : `<span class="badge done">已处理 · ${esc(item.outcome ?? '')}</span>`;
    const link = item.status === 'pending' ? `<a class="btn" href="/a/${item.token}?k=${encodeURIComponent(KEY)}">${item.kind === 'approval' ? '去批准' : '去选择'}</a>` : '';
    return `<div class="card"><div class="row">
      <span><span class="badge${badgeCls}">${badgeTxt}</span>${statusBadge}</span>
      <span class="meta">${Math.round((now - item.createdAt) / 60000)} 分钟前</span></div>
      <div class="tool">${title}</div><div class="reason">${sub}</div>
      <div class="meta">会话 ${esc(String(item.sessionId).slice(0, 12))}…</div>${link}</div>`;
  };
  const body = `
    <h1>DSH 手机桥</h1>
    <p class="sub">${connected ? '● 事件流已连接' : '○ 事件流断开，等待重连…'} · ${pend.length} 条待处理</p>
    <div id="list">${pend.map(card).join('') || '<div class="empty">暂无待处理审批 / 提问</div>'}</div>
    ${done.length ? `<h1 style="font-size:16px">最近处理</h1>${done.slice(0, 10).map(card).join('')}` : ''}
    <div class="footer">dsh-phone-bridge · 每隔 5 秒自动刷新</div>
    <button id="test" style="width:100%;background:#262c38;color:#aab2c5;margin-top:12px">📤 发送测试推送</button>
    <div id="tres" class="meta" style="text-align:center"></div>
    <script>
      const k = new URLSearchParams(location.search).get('k');
      setInterval(() => location.href = '/?k=' + encodeURIComponent(k), 5000);
      document.getElementById('test').onclick = async () => {
        const t = document.getElementById('test'); t.disabled = true;
        const r = await fetch('/test?k=' + encodeURIComponent(k)).then(x => x.json()).catch(() => ({ ok: false, message: '请求失败' }));
        document.getElementById('tres').textContent = r.ok ? '✅ 已发送（' + r.channel + '），请看手机' : '❌ ' + r.message;
        setTimeout(() => { t.disabled = false; }, 3000);
      };
    </script>`;
  return pageShell('DSH 手机桥', body);
}

function itemPage(item) {
  if (!item) return pageShell('未找到', '<div class="empty">链接无效或已过期</div>');
  if (item.status !== 'pending') {
    const ok = item.outcome === 'allowed-once' || item.outcome === 'answered';
    return pageShell('已处理', `
      <h1>${item.kind === 'approval' ? '审批' : '提问'}已处理</h1>
      <div class="result ${ok ? 'ok' : 'info'}">结果：${esc(item.outcome ?? '')}</div>
      <div class="meta">此链接为一次性链接，处理完毕即失效。</div>`);
  }
  if (item.kind === 'approval') {
    const body = `
      <h1>批准操作</h1>
      <div class="card"><span class="badge">${esc(item.toolName)}</span>
      <div class="tool">${esc(item.toolName)}</div>
      ${item.reason ? `<div class="reason">${esc(item.reason)}</div>` : ''}
      <div class="meta">会话 ${esc(String(item.sessionId).slice(0, 12))}…</div></div>
      <button class="btn-allow" id="allow">✅ 批准（仅此一次）</button>
      <button class="btn-reject" id="reject">🚫 拒绝</button>
      <div id="res"></div>
      <script>
        const k = new URLSearchParams(location.search).get('k');
        async function go(action) {
          const btn = document.querySelectorAll('button'); btn.forEach(b => b.disabled = true);
          const r = await fetch('/a/${item.token}?k=' + encodeURIComponent(k), { method: 'POST', headers: {'content-type':'application/json'},
            body: JSON.stringify({ k, action }) });
          const j = await r.json().catch(() => ({}));
          const ok = j.accepted === true;
          const res = document.getElementById('res');
          res.className = 'result ' + (ok ? 'ok' : 'bad');
          res.textContent = ok ? '已提交 ✓ 决策已生效' : '未生效：' + (j.reason === 'not-pending' ? '该请求已被其他端处理' : '链接已失效');
        }
        document.getElementById('allow').onclick = () => go('allow-once');
        document.getElementById('reject').onclick = () => go('reject');
      </script>`;
    return pageShell('批准操作', body);
  }
  // question（pending）由 buildQuestionPage 渲染；这里兜底
  return pageShell('回答问题', '<div class="empty">该提问暂不可用</div>');
}

/* 上面 itemPage 的 question 渲染需要带 data-qid；在渲染时统一补上 */
function buildQuestionPage(item) {
  if (!item || item.status !== 'pending' || item.kind !== 'question') return itemPage(item);
  const qs = (item.questions ?? []).map((q, i) => {
    const opts = (q.options ?? []).map((o) => {
      const input = q.multiSelect === true
        ? `<input type="checkbox" name="q${i}" value="${esc(o.label)}">`
        : `<input type="radio" name="q${i}" value="${esc(o.label)}">`;
      return `<label class="opt">${input}<div><div>${esc(o.label)}</div>${o.description ? `<div class="desc">${esc(o.description)}</div>` : ''}</div></label>`;
    }).join('');
    return `<fieldset data-qid="${esc(q.id)}"><legend>${esc(q.header ?? `问题 ${i + 1}`)}${q.multiSelect === true ? '（可多选）' : ''}</legend>
      <p class="qtext">${esc(q.question)}</p>${q.detail ? `<p class="detail">${esc(q.detail)}</p>` : ''}
      ${opts}
      <input type="text" data-custom="q${i}" placeholder="其他答案（可选）"></fieldset>`;
  }).join('');
  const body = `
    <h1>回答问题</h1>
    <div class="card"><div class="meta">会话 ${esc(String(item.sessionId).slice(0, 12))}…</div>
    <div id="qs">${qs}</div></div>
    <button class="btn-ok" id="submit">✅ 提交答案</button>
    <button class="btn-cancel" id="cancel">取消提问</button>
    <div id="res"></div>
    <script>
      const k = new URLSearchParams(location.search).get('k');
      async function post(payload) {
        const btn = document.querySelectorAll('button'); btn.forEach(b => b.disabled = true);
        const r = await fetch('/a/${item.token}?k=' + encodeURIComponent(k), { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(payload) });
        const j = await r.json().catch(() => ({}));
        const ok = j.accepted === true;
        const res = document.getElementById('res');
        res.className = 'result ' + (ok ? 'ok' : 'bad');
        res.textContent = ok ? '已提交 ✓ 答案已送达' : '未生效：' + (j.reason === 'not-pending' ? '该请求已被其他端处理' : '链接已失效');
      }
      document.getElementById('submit').onclick = () => {
        const answers = [];
        document.querySelectorAll('fieldset').forEach(fs => {
          const selected = [...fs.querySelectorAll('input[type=radio]:checked, input[type=checkbox]:checked')].map(x => x.value);
          const custom = fs.querySelector('[data-custom]').value.trim();
          const multi = fs.querySelector('input[type=checkbox]') !== null;
          const a = { id: fs.dataset.qid, selected: [] };
          if (multi) { a.selected = selected; if (custom) a.custom = custom; }
          else if (selected.length) { a.selected = selected; }
          else if (custom) { a.custom = custom; }
          answers.push(a);
        });
        post({ k, answers });
      };
      document.getElementById('cancel').onclick = () => post({ k, cancel: true });
    </script>`;
  return pageShell('回答问题', body);
}

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                           */
/* ------------------------------------------------------------------ */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const k = url.searchParams.get('k');

  const send = (code, contentType, data) => {
    res.writeHead(code, { 'content-type': contentType, 'cache-control': 'no-store' });
    res.end(data);
  };
  const json = (code, obj) => send(code, 'application/json; charset=utf-8', JSON.stringify(obj));

  if (req.method === 'GET' && path === '/healthz') {
    return json(200, { ok: true, dshConnected: connected, pending: [...items.values()].filter((i) => i.status === 'pending').length, uptimeSec: Math.round(process.uptime()) });
  }

  if (req.method === 'GET' && path === '/test') {
    if (!(k !== null && safeEqual(k, KEY))) return json(401, { ok: false, message: '未授权' });
    const link = `${cfg.web.publicBaseUrl}/?k=${encodeURIComponent(KEY)}`;
    const results = [];
    for (const ch of enabledChannels()) {
      try {
        await pushChannel(ch, '🔔 DSH 手机桥 · 测试推送', '如果你能在手机上看到这条通知并点开链接，链路就通了。', link);
        log(`测试推送已发送 → ${ch}`);
        results.push({ channel: ch, ok: true });
      } catch (e) {
        const message = String(e.message ?? e);
        log(`测试推送失败 [${ch}]: ${message}`);
        results.push({ channel: ch, ok: false, message });
      }
    }
    const allOk = results.length > 0 && results.every((r) => r.ok);
    return json(allOk ? 200 : 500, { ok: allOk, channels: results, link });
  }

  const authed = k !== null && safeEqual(k, KEY);
  if (!authed) return send(401, 'text/plain; charset=utf-8', '未授权：链接缺少正确的访问密钥（k）');

  if (req.method === 'GET' && path === '/api/items') {
    return json(200, { pending: [...items.values()].filter((i) => i.status === 'pending').map((i) => ({ token: i.token, kind: i.kind, summary: summaryOf(i), createdAt: i.createdAt })) });
  }

  if (req.method === 'GET' && (path === '/' || path === '')) {
    return send(200, 'text/html; charset=utf-8', listPage());
  }

  if (req.method === 'GET' && path.startsWith('/a/')) {
    const token = path.slice(3);
    const item = items.get(token);
    if (!item) {
      // 令牌不存在：桥重启或条目已过期。给友好提示 + 回主页按钮，而不是光秃秃的 404。
      const home = `/?k=${encodeURIComponent(KEY)}`;
      return send(404, 'text/html; charset=utf-8', pageShell('链接已过期', `
        <h1>这条通知的链接已过期</h1>
        <p class="reason">可能原因：桥在收到这条通知后重启过，或该审批/提问已在其它端处理完毕。<br>
        请打开批准页主页查看当前待处理项（页面每 5 秒自动刷新）。</p>
        <a class="btn" href="${home}">📋 打开批准页主页</a>
        <div class="footer">dsh-phone-bridge</div>`));
    }
    return send(200, 'text/html; charset=utf-8', buildQuestionPage(item));
  }

  if (req.method === 'POST' && path.startsWith('/a/')) {
    const token = path.slice(3);
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* 非法 JSON */ }
    // key 可来自 URL 查询参数（全局检查已放行）或请求体
    const bodyK = body && typeof body.k === 'string' ? body.k : k;
    if (!body || !safeEqual(bodyK ?? '', KEY)) return json(401, { accepted: false, reason: 'unauthorized' });
    try {
      const receipt = await decide(token, body);
      return json(200, receipt);
    } catch (e) {
      return json(500, { accepted: false, reason: 'error', message: String(e.message ?? e) });
    }
  }

  if (req.method === 'GET' && path === '/favicon.ico') return send(204, 'text/plain', '');
  return send(404, 'text/plain; charset=utf-8', 'not found');
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* 清理                                                               */
/* ------------------------------------------------------------------ */

function cleanup() {
  const cutoff = Date.now() - cfg.ttlMinutes * 60 * 1000;
  for (const [token, item] of items) {
    if (item.createdAt < cutoff) items.delete(token);
  }
}

/* ------------------------------------------------------------------ */
/* 启动                                                               */
/* ------------------------------------------------------------------ */

server.on('error', (e) => {
  log(`HTTP 服务启动失败: ${e.message ?? e}（端口 ${cfg.web.port} 可能被占用，或已有另一个 bridge 实例在运行）`);
  process.exit(1);
});

server.listen(cfg.web.port, cfg.web.host, () => {
  log('======================================================');
  log(' dsh-phone-bridge 已启动');
  log(` 手机访问地址   ${cfg.web.publicBaseUrl}/?k=${KEY}`);
  log(` 本机访问       http://${cfg.web.host}:${cfg.web.port}/?k=${KEY}`);
  log(` 事件流目标     ${cfg.dsh.baseUrl}`);
  log(` 推送通道       ${cfg.push.enabled ? enabledChannels().join(', ') : '关闭'}`);
  if (cfg.push.enabled && cfg.push.ntfy.topic) log(` ntfy topic     ${cfg.push.ntfy.url || 'https://ntfy.sh'}/${cfg.push.ntfy.topic}`);
  log(' 提示: 把 publicBaseUrl 改成手机可达的地址（如 Tailscale IP），');
  log('       并确保该端口对手机可达，推送里的链接才能打开。');
  log('======================================================');
});

setInterval(cleanup, 10 * 60 * 1000).unref();

void muxLoop();
