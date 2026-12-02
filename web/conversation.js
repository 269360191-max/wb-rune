/* ───────── thread rendering ───────── */
function nearBottom() {
  const messages = $('#messages');
  return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 120;
}

function scrollBottom(force = false) {
  const messages = $('#messages');
  if (force || nearBottom()) messages.scrollTop = messages.scrollHeight;
  syncScrollButton();
}

function syncScrollButton() {
  $('#latest-btn').hidden = !$('#thread').children.length || nearBottom();
}

function syncEmptyState() {
  const empty = S.view !== 'session' && !S.sessionId && !S.creating && !$('#thread').firstElementChild;
  $('#empty').hidden = !empty;
  $('#messages').hidden = empty;
  syncScrollButton();
}

function resetThread() {
  $('#thread').replaceChildren();
  S.contextSize = S.contextUsed = 0;
  renderContext();
  syncEmptyState();
}

function addUserRow(text, atts, target = $('#thread')) {
  const row = document.createElement('div');
  row.className = 'row user';
  const files = (atts || []).filter(a => a.kind !== 'image');
  row.dataset.source = [text, ...atts.map(item => '[' + item.name + ']')].filter(Boolean).join('\n');
  const attHtml = files.length
    ? `<div class="att">${files.map(a =>
        `<span class="f">◈ ${esc(a.name)}</span>`).join('')}</div>` : '';
  row.innerHTML = `<div class="bubble">${attHtml}${esc(text)}</div>`;
  const imgAtts = (atts || []).filter(a => a.kind === 'image');
  if (imgAtts.length) {
    const strip = document.createElement('div');
    strip.className = 'att';
    strip.style.cssText = 'margin-top:8px;max-width:82%;justify-content:flex-end';
    for (const a of imgAtts) {
      const im = document.createElement('img');
      im.src = a.preview;
      im.style.cssText = 'width:78px;height:58px;object-fit:cover;border-radius:8px;border:1px solid var(--hair)';
      strip.appendChild(im);
    }
    row.querySelector('.bubble').appendChild(strip);
  }
  target.appendChild(row);
  if (row.isConnected) { syncEmptyState(); scrollBottom(true); }
  return row;
}

function addBotRow(target = $('#thread'), timeLabel = turnTimeLabel(Date.now())) {
  const row = document.createElement('div');
  row.className = 'row bot';
  row.innerHTML =
    `<div class="bot-head">
      <span class="meta" data-meta>${timeLabel}</span>
      <button type="button" class="icon-btn reply-copy" title="复制回复" aria-label="复制回复" hidden>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.4"/>
          <path d="M4 10.5H3.9A1.4 1.4 0 0 1 2.5 9.1V3.9A1.4 1.4 0 0 1 3.9 2.5H9.1A1.4 1.4 0 0 1 10.5 3.9V4"/>
        </svg>
      </button>
    </div>
    <div class="body"></div>`;
  target.appendChild(row);
  if (row.isConnected) { syncEmptyState(); scrollBottom(true); }
  return {
    row,
    timeLabel,
    body: row.querySelector('.body'),
    copy: row.querySelector('.reply-copy'),
    buf: '',
    visible: [],
    pending: [],
    frame: 0,
    thoughtText: '',
    tools: new Map(),
    lastCredit: null,
  };
}

function renderBot(ctx) {
  const follow = ctx.row.isConnected && nearBottom();
  const thoughtOpen = ctx.body.querySelector('.thought')?.open;
  const parts = [];
  if (ctx.thoughtText.trim()) {
    parts.push(`<details class="thought"${thoughtOpen ? ' open' : ''}><summary>思考过程</summary><div class="body">${esc(ctx.thoughtText)}</div></details>`);
  }
  const reply = ctx.done ? ctx.buf : ctx.visible.join('');
  if (reply) parts.push(`<div class="md">${md(reply)}</div>`);
  if (ctx.error) parts.push(`<p class="turn-error">${esc(ctx.error)}</p>`);
  if (!ctx.done) {
    if (!reply && !ctx.thoughtText) parts.push('<p class="turn-progress">等待回应</p>');
    parts.push('<span class="cursor" aria-hidden="true"></span>');
  }
  ctx.body.innerHTML = parts.join('');
  if (ctx.done) {
    ctx.row.dataset.source = ctx.buf;
    ctx.copy.hidden = !ctx.buf.trim();
    if (!ctx.copy.hidden) ctx.copy.onclick = () => copyText(ctx.buf, '已复制回复');
  }
  if (ctx.row.isConnected) scrollBottom(follow);
}

function renderHistory(messages, session) {
  const fragment = document.createDocumentFragment();
  const replies = [];
  let user = '';
  for (const message of messages) {
    if (message.role === 'user') {
      user = message.text;
      addUserRow(message.text, [], fragment);
    } else {
      const context = addBotRow(fragment, '');
      context.buf = message.text;
      context.done = true;
      renderBot(context);
      replies.push({ context, query: { user: message.user ?? user, reply: message.text, id: message.id } });
    }
  }
  $('#thread').replaceChildren(fragment);
  S.contextSize = S.contextUsed = 0;
  renderContext();
  syncEmptyState();
  scrollBottom(true);
  if (replies.length) loadHistoryMetrics(session, replies);
}

async function loadHistoryMetrics(session, replies) {
  try {
    const response = await fetch('/__wb/history-metrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: session.id, cwd: session.historyCwd || session.cwd,
        turns: replies.map(reply => reply.query),
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok || response.status === 204) return;
    const { turns } = await response.json();
    for (const [index, { context }] of replies.entries()) {
      const metrics = turns?.[index];
      if (!metrics || !context.row.isConnected) continue;
      context.timeLabel = turnTimeLabel(metrics.started_at);
      context.actualModel = metrics.model;
      context.lastCredit = metrics.credit;
      context.totalMs = metrics.total_ms;
      applyTurnUsage(context, metrics);
      renderMeta(context);
    }
  } catch (_) {}
}

function scheduleBot(ctx) {
  if (ctx.frame || ctx.done) return;
  const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const frame = now => {
    if (ctx.done) return;
    if (ctx.lastPaint == null || now - ctx.lastPaint >= 24) {
      const count = animate ? Math.max(2, Math.ceil(ctx.pending.length / 5)) : ctx.pending.length;
      ctx.visible.push(...ctx.pending.splice(0, count));
      renderBot(ctx);
      ctx.lastPaint = now;
      if (!ctx.pending.length) { ctx.frame = 0; return; }
    }
    ctx.frame = requestAnimationFrame(frame);
  };
  ctx.frame = requestAnimationFrame(frame);
}

function handleUpdate(event, ctx) {
  const update = event.params?.update;
  if (!update || (event.params.sessionId && event.params.sessionId !== S.sessionId)) return;
  const type = update.sessionUpdate;
  readAgentCommands(event);
  if (ctx.imageIdle && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(type)) {
    clearTimeout(ctx.imageIdle);
    ctx.imageIdle = null;
    if (!S.stopping) setStatus('正在生成…', 'busy');
  }
  const routed = update._meta?.['codebuddy.ai/requestModelId'];
  if (routed && routed !== ctx.actualModel) {
    ctx.actualModel = S.actualModel = routed;
    renderModelPill();
  }
  if (type === 'agent_message_chunk' && typeof update.content?.text === 'string') {
    ctx.tFirst ??= Date.now();
    ctx.buf += update.content.text;
    for (const char of update.content.text) ctx.pending.push(char);
    scheduleBot(ctx);
  } else if (type === 'agent_thought_chunk' && typeof update.content?.text === 'string') {
    ctx.tFirst ??= Date.now();
    ctx.tThink ??= Date.now();
    ctx.tThinkEnd = Date.now();
    ctx.thoughtText += update.content.text;
    scheduleBot(ctx);
  } else if (type === 'tool_call' || type === 'tool_call_update') {
    const id = update.toolCallId || update.title;
    if (!id) return;
    let tool = ctx.tools.get(id);
    if (!tool) {
      tool = document.createElement('div');
      tool.className = 'tool';
      tool.innerHTML = '<span class="st spin">◐</span><span class="nm"></span>';
      ctx.row.insertBefore(tool, ctx.body);
      ctx.tools.set(id, tool);
    }
    if (update.title) tool.querySelector('.nm').textContent = update.title;
    if (['completed', 'ok', 'failed'].includes(update.status)) {
      tool.classList.add('done');
      const status = tool.querySelector('.st');
      status.textContent = update.status === 'failed' ? '✕' : '✓';
      status.classList.remove('spin');
    }
    syncScrollButton();
  } else if (type === 'usage_update') {
    const cost = update.cost?.amount ?? deepFindCredit(update._meta);
    if (Number.isFinite(cost) && cost >= 0) ctx.lastCredit = cost;
    ctx.usage = deepFindUsage(update) || ctx.usage;
    if (Number.isFinite(update.used)) S.contextUsed = update.used;
    if (Number.isFinite(update.size)) S.contextSize = update.size;
    renderContext();
  } else if (type === 'session_info_update' && update.title) {
    const session = sessionById(S.sessionId);
    if (session && !session.named && session.title !== update.title) {
      session.title = update.title;
      saveSessions();
      renderSessions();
    }
  } else if (type === 'model_update' && Array.isArray(update.availableModels) && update.availableModels.length) {
    updateModelList(update.availableModels);
    if (update.currentModelId) S.currentModel = update.currentModelId;
    renderModelPill();
    renderOptions();
    renderModelList($('#model-filter').value);
  } else if (type === 'config_option_update') {
    applyConfigOptions(update.configOptions);
  }
}

/** Pull token counts out of whatever shape the CLI reports usage in. */
function deepFindUsage(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  const pick = (keys) => {
    for (const k of keys) {
      if (typeof obj[k] === 'number' && isFinite(obj[k])) return obj[k];
    }
    return null;
  };
  out.out = pick(['output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens']);
  out.total = pick(['total_tokens', 'totalTokens']);
  if (out.out != null || out.total != null) return out;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object') {
      const r = deepFindUsage(v);
      if (r) return r;
    }
  }
  return null;
}

function createTurnId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let time = Date.now();
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function loadTurnSpeed(ctx) {
  for (const delay of [0, 600, 1600]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (!ctx.row.isConnected) return;
    try {
      const response = await fetch('/__wb/usage?turn=' + ctx.turnId, { signal: AbortSignal.timeout(2500) });
      if (!response.ok || response.status === 204) continue;
      const usage = await response.json();
      if (applyTurnUsage(ctx, usage)) {
        renderMeta(ctx);
        return;
      }
    } catch (_) {}
  }
}

function applyTurnUsage(ctx, usage) {
  if (usage.thinking_ms > 0) ctx.thinkingMs = usage.thinking_ms;
  if (!(usage.output_tokens > 0 && usage.generation_ms > 0)) return false;
  ctx.speed = usage.output_tokens * 1000 / usage.generation_ms;
  return true;
}

function turnTimeLabel(timestamp) {
  return timestamp > 0 ? new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit', minute: '2-digit', hour12: false,
  }) : '';
}

function renderMeta(ctx) {
  const metaEl = ctx.row.querySelector('[data-meta]');
  if (!metaEl) return;
  const labels = [ctx.timeLabel, ctx.actualModel].filter(Boolean);
  if (Number.isFinite(ctx.lastCredit)) labels.push(`◆ ${ctx.lastCredit.toFixed(2)}`);
  const end = ctx.tEnd || Date.now();
  const total = ctx.totalMs ?? (ctx.t0 ? end - ctx.t0 : 0);
  const thinking = ctx.thinkingMs ?? (ctx.tThink == null ? 0 : ctx.tThinkEnd - ctx.tThink);
  if (thinking > 0) {
    const label = thinking < 100 ? '不到 0.1 秒'
      : thinking < 1000 ? (thinking / 1000).toFixed(1) + ' 秒' : humanSeconds(thinking / 1000);
    labels.push('思考 ' + label);
  }
  if (total >= 1000) labels.push(humanSeconds(total / 1000));
  const observedDuration = ctx.tFirst == null ? 0 : end - ctx.tFirst;
  const speed = ctx.speed ?? (observedDuration > 0 && ctx.usage?.out > 0
    ? ctx.usage.out * 1000 / observedDuration : null);
  if (speed != null) {
    labels.push(`${speed.toFixed(1)} tok/s`);
    metaEl.title = ctx.speed != null ? 'CLI 记录的输出 token 生成速度，含思考 token'
      : '按 CLI 回报的输出 token 和本机收到首段至回合结束的时间计算';
  }
  metaEl.textContent = labels.join(' · ');
}

function humanSeconds(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return s + ' 秒';
  return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
}

function deepFindCredit(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.credit === 'number' && isFinite(obj.credit)) return obj.credit;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object') {
      const r = deepFindCredit(v);
      if (r != null) return r;
    }
  }
  return null;
}

function bumpSpent(delta) {
  if (!Number.isFinite(delta) || delta <= 0) return;
  S.spent += delta;
  localStorage.setItem('wb.spent', String(S.spent));
  $('#spent').textContent = '本地记录 ' + S.spent.toFixed(2);
}

function buildPrompt(text, attachments) {
  const files = attachments.filter(item => item.kind === 'file');
  const linked = attachments.filter(item => item.kind !== 'image' && item.path);
  const images = attachments.filter(item => item.kind === 'image');
  const inline = files.map(item => `<file name="${esc(item.name)}">
${item.text}
</file>`);
  const references = linked.map(item => `[文件 ${item.name}：${item.path}]`);
  const body = [text, ...inline, ...references].filter(Boolean).join('\n\n');
  const prompt = [{ type: 'text', text: body || '请查看附件。' }];
  for (const item of linked) {
    const uri = 'file://' + item.path.split('/').map(encodeURIComponent).join('/');
    prompt.push({ type: 'resource_link', uri, name: item.name, mimeType: item.mime });
  }
  let imageBytes = 0;
  for (const item of images) {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z\d+/=]+)$/i.exec(item.preview || '');
    if (!match) throw new Error(`无法读取图片「${item.name}」，请重新添加 PNG 或 JPEG。`);
    imageBytes += match[2].length;
    if (imageBytes > 10 * 1024 * 1024) throw new Error('本次图片体积过大，请减少附件或拆分发送。');
    prompt.push({ type: 'image', mimeType: match[1].toLowerCase(), data: match[2] });
  }
  return prompt;
}

function imageSupportError() {
  if (S.promptCapabilities.image === false) return '当前 CodeBuddy CLI 未启用图片输入。';
  if (S.models.find(item => item.id === S.currentModel)?.images === false) {
    return '当前模型未启用图片输入，请选择支持图片的模型。';
  }
  return '';
}

async function send() {
  if (S.busy || S.navigation || S.creating || S.configuring || S.attaching || S.restoringDraft) return;
  const input = $('#input');
  const original = input.value;
  const text = original.trim();
  const attachments = S.attachments.slice();
  if (!text && !attachments.length) return;
  const containsImages = attachments.some(item => item.kind === 'image');
  let prompt;
  try { prompt = buildPrompt(text, attachments); }
  catch (error) { toast(error.message); return; }
  if (containsImages && imageSupportError()) { toast(imageSupportError()); return; }
  const previousKey = draftKey();
  if (!await createSession() || S.busy) return;
  if (containsImages && imageSupportError()) { toast(imageSupportError()); return; }
  S.view = 'session';
  S.busy = true;
  S.stopping = false;
  const id = S.sessionId;
  const key = draftKey();
  const time = Date.now();
  let session = sessionById(id);
  if (!session) {
    session = { id, cwd: S.cwd, workspace: S.cwd, title: (text || attachments[0].name).slice(0, 60), at: time };
    S.sessions.unshift(session);
  }
  session.at = time;
  openTab(id);
  saveSessions();
  saveView();
  writeDraft(key, original, attachments);
  if (key !== previousKey) writeDraft(previousKey, '', []);
  const version = ++draftVersion;
  input.value = '';
  S.attachments = [];
  renderAttachments();
  resizeInput();
  closePops();
  setSendState();
  renderSessions();
  addUserRow(text, attachments);
  const ctx = addBotRow();
  const controller = new AbortController();
  S.abort = controller;
  ctx.t0 = Date.now();
  ctx.turnId = createTurnId();
  const timeout = setTimeout(() => cancelPrompt('timeout'), 180000);
  if (containsImages) ctx.imageIdle = setTimeout(() => cancelPrompt('image-timeout'), 45000);
  setStatus(containsImages ? '正在发送图片…' : '正在生成…', 'busy');
  renderBot(ctx);
  let failed = false;
  try {
    const result = await acp('session/prompt', { sessionId: id, prompt, _meta: { 'codebuddy.ai/conversationRequestId': ctx.turnId } }, {
      signal: controller.signal,
      onEvent: event => { if (event.method === 'session/update') handleUpdate(event, ctx); },
    });
    if (result?.stopReason === 'cancelled' || controller.signal.aborted) throw new DOMException('已停止', 'AbortError');
    if (result?.stopReason === 'refusal') {
      failed = true;
      ctx.error = '模型拒绝了这条请求';
    }
    const quota = /(?:Quota exceeded|frequency limit|频率限制|使用量已超出)/i;
    if (quota.test(ctx.buf) && ctx.buf.length < 600) throw new Error('429 ' + ctx.buf);
    ctx.lastCredit = deepFindCredit(result) ?? ctx.lastCredit;
    ctx.usage = deepFindUsage(result) || ctx.usage;
    if (!ctx.buf && !ctx.thoughtText && !ctx.error) ctx.buf = '本轮已结束，CLI 未返回文本回复。';
  } catch (error) {
    failed = true;
    if (error.name === 'AbortError' || controller.signal.aborted) {
      const reason = S.stopReason;
      ctx.error = reason === 'image-timeout' ? '图片请求等待响应超时，已中断。'
        : reason === 'timeout' ? '生成超时，已中断。' : '已停止生成。';
    } else if (error.code === 429 || /(?:\b429\b|Quota exceeded|frequency limit|频率限制|使用量已超出)/i.test(error.message)) {
      ctx.error = '当前模型已限流。可在输入框下方切换模型后重试。';
    } else if (/Authentication required|AUTH_REQUIRED|HTTP 401/i.test(error.message)) {
      ctx.error = '请登录后重试。';
      $('#login-btn').hidden = false;
    } else {
      ctx.error = '生成失败：' + error.message;
    }
  } finally {
    clearTimeout(timeout);
    clearTimeout(ctx.imageIdle);
    ctx.tEnd = Date.now();
    cancelAnimationFrame(ctx.frame);
    ctx.done = true;
    for (const tool of ctx.tools.values()) {
      const icon = tool.querySelector('.spin');
      if (icon) { icon.classList.remove('spin'); icon.textContent = '–'; }
    }
    if (ctx.lastCredit != null) bumpSpent(ctx.lastCredit);
    renderBot(ctx);
    renderMeta(ctx);
    if (!failed && ctx.tFirst != null) loadTurnSpeed(ctx);
    if (draftVersion === version) {
      if (failed) {
        input.value = original;
        S.attachments = attachments;
        renderAttachments();
        resizeInput();
      } else writeDraft(key, '', []);
    } else if (failed) {
      ctx.body.append(elementButton('btn-ghost', '将上一条请求放回输入框', () => {
        input.value = [input.value, original].filter(Boolean).join('\n\n');
        for (const item of attachments) if (!S.attachments.some(other => other.name === item.name && other.path === item.path)) S.attachments.push(item);
        renderAttachments();
        input.dispatchEvent(new Event('input'));
        saveDraft(true);
        input.focus();
      }));
    }
    S.busy = S.stopping = false;
    S.stopReason = null;
    S.abort = null;
    setSendState();
    setStatus(failed ? ctx.error : '就绪', failed ? 'err' : undefined);
  }
}

const SEND_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.5v-9M4 7l4-3.5L12 7"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="5" y="5" width="6" height="6" rx="1.2"/></svg>';

function setSendState() {
  const button = $('#send');
  const label = S.busy ? (S.stopping ? '正在停止' : '停止生成') : '发送';
  if (button.title !== label) button.innerHTML = S.busy ? STOP_ICON : SEND_ICON;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.classList.toggle('stop', S.busy);
  const locked = S.navigation || !!S.creating || S.configuring;
  button.disabled = S.busy ? S.stopping : locked || S.restoringDraft || !!S.attaching || !($('#input').value.trim() || S.attachments.length);
  $('#input').readOnly = locked;
  $('#attach-btn').disabled = locked;
  const pendingResume = S.view === 'session' && S.loadedSessionId !== S.sessionId;
  for (const selector of ['#model-btn', '#mode-btn', '#think-btn']) $(selector).disabled = locked || S.busy || pendingResume;
}

async function cancelPrompt(reason = 'user') {
  if (!S.busy || !S.abort || S.stopping) return;
  const controller = S.abort;
  S.stopping = true;
  S.stopReason = reason;
  setSendState();
  try {
    await acp('session/cancel', { sessionId: S.sessionId }, { notification: true, signal: AbortSignal.timeout(1800) });
  } catch (_) {
  } finally { controller.abort(reason); }
}

/* ───────── attachments ───────── */
const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|log|py|js|mjs|cjs|ts|tsx|jsx|rs|go|java|c|cc|cpp|h|hpp|css|scss|html|htm|xml|yml|yaml|toml|ini|conf|sh|bash|zsh|sql|rb|php|swift|kt)$/i;
const MAX_IMG = 32 * 1024 * 1024;
const MAX_TXT = 400 * 1024;

function renderAttachments() {
  const box = $('#attachments');
  box.innerHTML = '';
  if (!S.attachments.length) { box.classList.remove('on'); return; }
  box.classList.add('on');
  S.attachments.forEach((a, i) => {
    const el = document.createElement('div');
    el.className = 'chip';
    const ic = a.kind === 'image'
      ? `<img src="${a.preview}" alt="">`
      : `<span class="ic">◈</span>`;
    el.innerHTML = `${ic}<span class="nm">${esc(a.name)}</span><button class="x" title="移除附件" aria-label="移除附件：${esc(a.name)}">×</button>`;
    el.querySelector('.x').onclick = () => {
      S.attachments.splice(i, 1);
      renderAttachments(); saveDraft(true); setSendState();
    };
    box.appendChild(el);
  });
}
function readImageData(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const timeout = setTimeout(() => reader.abort(), 10000);
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onabort = () => reject(new Error('图片读取超时'));
    reader.onloadend = () => clearTimeout(timeout);
    reader.readAsDataURL(blob);
  });
}

async function prepareImage(file) {
  const type = file.type || ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' })[file.name.split('.').pop().toLowerCase()];
  if (file.size <= 350 * 1024 && /^image\/(png|jpeg|webp|gif)$/.test(type || '')) {
    return readImageData(file.slice(0, file.size, type));
  }

  const url = URL.createObjectURL(file);
  const image = new Image();
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('图片解码超时')), 10000);
      image.onload = resolve;
      image.onerror = () => reject(new Error('图片格式无法解码，请使用 PNG 或 JPEG'));
      image.src = url;
    });
    const scale = Math.min(1, 1568 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('无法压缩图片');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88);
  } finally {
    clearTimeout(timer);
    URL.revokeObjectURL(url);
  }
}

async function addFiles(fileList) {
  if (!fileList.length || S.creating || S.navigation || S.configuring) return;
  S.attaching++;
  setSendState();
  try {
    for (const f of fileList) {
      try {
        if (f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|avif|tiff?)$/i.test(f.name)) {
          if (f.size > MAX_IMG) { toast(`${f.name} 超过 32MB`); continue; }
          const preview = await prepareImage(f);
          S.attachments.push({ kind: 'image', name: f.name, preview });
        } else if (TEXT_EXT.test(f.name) || f.type.startsWith('text/')) {
          if (f.size > MAX_TXT) { toast(`${f.name} 超过 400KB`); continue; }
          S.attachments.push({ kind: 'file', name: f.name, mime: f.type || 'text/plain', text: await f.text() });
        } else toast(`${f.name}：暂不支持该类型`);
      } catch (error) {
        toast(`${f.name}：${error.message}`);
      }
    }
  } finally {
    S.attaching--;
    renderAttachments();
    saveDraft(true);
    setSendState();
  }
}
