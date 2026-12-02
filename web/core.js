const API = '/api/v1';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

function stored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch (_) { return fallback; }
}

function persist(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch (_) { toast('无法写入本地存储'); }
}

function settingMeta(name, fallback) {
  const value = document.querySelector(`meta[name="wb-${name}"]`)?.content;
  return value && !value.startsWith('__WB_') ? value : fallback;
}

const HOME = settingMeta('home', '/');
const S = {
  cid: null,
  connected: false,
  promptCapabilities: {},
  sessionId: null,
  loadedSessionId: null,
  view: 'home',
  navigation: false,
  creating: null,
  busy: false,
  stopping: false,
  stopReason: null,
  configuring: false,
  abort: null,
  cwd: localStorage.getItem('wb.cwd') || settingMeta('workspace', HOME),
  models: [],
  acpModels: [],
  currentModel: localStorage.getItem('wb.model') || '',
  actualModel: '',
  defaultModel: '',
  prodConfig: null,
  tiers: new Map(),
  promos: new Map(),
  configOptions: [],
  agentCommands: [],
  draftMode: null,
  sessions: [],
  tabs: stored('wb.tabs', []),
  pinned: new Set(stored('wb.pinned', [])),
  sessQuery: '',
  attachments: [],
  attaching: 0,
  restoringDraft: false,
  spent: Number(localStorage.getItem('wb.spent')) || 0,
  contextUsed: 0,
  contextSize: 0,
  draftThought: stored('wb.thoughtByModel', {}),
  projects: stored('wb.projects', []),
  removedProjects: new Set(stored('wb.removedProjects', [])),
  collapsedProjects: new Set(stored('wb.collapsedProjects', [])),
  acct: { name: '', id: '' },
};

/* ───────── utilities ───────── */
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), ms);
}
function setStatus(text, kind) {
  const el = $('#status');
  if (!el) return;
  el.textContent = text;
  el.title = text;
  el.dataset.state = kind === 'err' ? 'err' : kind === 'busy' ? 'busy' : 'ok';
  el.style.color = kind === 'err' ? 'var(--err)' : 'var(--fg-4)';
}
function baseName(p) { return String(p).split('/').filter(Boolean).pop() || p; }

function updateEmptyTip() {
  const status = $('#status');
  $('#empty .tip').textContent = S.connected
    ? (S.acct.name ? '官方 CLI 驱动 · 模型与账号已就绪' : '官方 CLI 驱动 · 可在侧栏登录')
    : status.dataset.state === 'err' ? '未能连接官方 CLI · 可在侧栏重新连接' : '正在连接官方 CLI…';
}

function fmtK(n) {
  const v = Number(n) || 0;
  if (v >= 1000000) return (v / 1000000).toFixed(v % 1000000 === 0 ? 0 : 1) + 'M';
  if (v >= 1000) return Math.round(v / 1000) + 'K';
  return String(v);
}

/** Context usage the CLI reports via usage_update (used/size). */
function renderContext() {
  const el = $('#ctx');
  if (!el) return;
  if (!S.contextSize) { el.innerHTML = ''; return; }
  const pct = Math.max(0, Math.min(100, Math.round((S.contextUsed / S.contextSize) * 100)));
  const cls = pct >= 90 ? 'full' : pct >= 70 ? 'warn' : '';
  el.innerHTML = `<span class="bar"><i class="${cls}" style="width:${pct}%"></i></span>` +
                 `<span>上下文 ${fmtK(S.contextUsed)} / ${fmtK(S.contextSize)}</span>`;
  el.title = `已用 ${S.contextUsed} / 窗口 ${S.contextSize} tokens (${pct}%)`;
}

/* ───────── markdown ───────── */
function md(src) {
  const blocks = [];
  let s = String(src).replaceAll('\u0000', '').replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push({ lang: lang || '', code });
    return `\u0000B${blocks.length - 1}\u0000`;
  });
  s = esc(s);

  // inline
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');

  // block structure, line by line
  const lines = s.split('\n');
  const out = [];
  let list = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { closeList(); continue; }
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
      closeList();
      const lv = m[1].length;
      out.push(`<h${lv}>${m[2]}</h${lv}>`);
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      closeList(); out.push(`<blockquote>${m[1]}</blockquote>`);
    } else if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      closeList(); out.push('<hr>');
    } else if ((m = line.match(/^[-*+]\s+(.*)$/))) {
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push(`<li>${m[1]}</li>`);
    } else if ((m = line.match(/^\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push(`<li>${m[1]}</li>`);
    } else if (line.startsWith('\u0000B')) {
      closeList(); out.push(line);
    } else {
      closeList(); out.push(`<p>${line}</p>`);
    }
  }
  closeList();
  s = out.join('\n');

  s = s.replace(/\u0000B(\d+)\u0000/g, (_, i) => {
    const b = blocks[+i];
    if (!b) return '';
    return `<div class="code"><div class="code-head"><span>${esc(b.lang || 'text')}</span>` +
           `<button class="copy" data-copy="${+i}">复制</button></div>` +
           `<pre><code>${esc(b.code.replace(/\n$/, ''))}</code></pre></div>`;
  });
  return s;
}

/* ───────── SSE / ACP ───────── */
let rpcId = 0;

async function api(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(API + path, {
    method, signal: signal || AbortSignal.timeout(15000),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = response.status === 204 ? {} : await response.json().catch(() => null);
  if (!response.ok || result?.error || result?.success === false || result?.data?.success === false) {
    const detail = result?.error?.message || result?.error || result?.message;
    throw new Error(typeof detail === 'string' ? detail : 'HTTP ' + response.status);
  }
  if (!result) throw new Error('CLI 返回了无效响应');
  return result;
}

async function* sseEvents(body) {
  if (!body) throw new Error('CLI 响应为空');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += '\n\n';
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        else if (!line && data.length) {
          let event;
          try { event = JSON.parse(data.join('\n')); } catch (_) {}
          data = [];
          if (event) yield event;
        }
      }
      if (done) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function acp(method, params, { signal, onEvent, notification = false } = {}) {
  const id = ++rpcId;
  const response = await fetch(API + '/acp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'acp-connection-id': S.cid || '',
    },
    signal: signal || AbortSignal.timeout(20000),
    body: JSON.stringify({ jsonrpc: '2.0', id: notification ? undefined : id, method, params }),
  });
  if (!response.ok) {
    const error = new Error('HTTP ' + response.status);
    error.code = response.status;
    throw error;
  }
  if (notification) { response.body?.cancel().catch(() => {}); return; }
  const unwrap = event => {
    if (event.error) {
      const error = new Error(event.error.message || JSON.stringify(event.error));
      error.code = event.error.code;
      throw error;
    }
    if (!('result' in event)) throw new Error('CLI 返回了无效响应');
    return event.result;
  };
  if (!(response.headers.get('content-type') || '').includes('event-stream')) {
    return unwrap(await response.json());
  }
  for await (const event of sseEvents(response.body)) {
    if (event.id === id) return unwrap(event);
    onEvent?.(event);
  }
  throw new Error('CLI 连接在返回结果前关闭');
}
