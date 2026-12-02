/* ───────── models ───────── */
const VENDOR_COLOR = {
  f: '#7fb0e8', e: '#c99a6a', j: '#9d8ae0', tencent: '#6fc4d8',
};

function parseCredits(v) {
  if (typeof v !== 'string') return null;
  const m = v.match(/([\d.]+)/);
  return m ? parseFloat(m[1]) : null;
}
function rateClass(c) {
  if (c == null) return 'none';
  if (c === 0) return 'free';
  if (c < 0.3) return 'low';
  if (c < 0.7) return 'mid';
  if (c <= 1.0) return 'high';
  return 'max';
}
function rateText(c) {
  if (c == null) return '';
  if (c === 0) return '免费';
  return '×' + c.toFixed(2);
}

/** Models that make sense in a chat picker. */
function isChatModel(m) {
  const id = String(m.id || '');
  if (!id) return false;
  if (/^(completion|codewise|wb-lite|quick-answer)/i.test(id)) return false;
  if (/(^|-)image(-|$)/i.test(id)) return false;
  if (/video/i.test(id)) return false;
  if (/^hunyuan-(3b|7b)/i.test(id)) return false;
  if (/^default-1\./i.test(id)) return false;
  return true;
}

function buildModelList(prod, acpModels) {
  const map = new Map();

  // 1. product config = authoritative, carries credits (the multiplier)
  for (const m of prod?.models || []) {
    if (!isChatModel(m)) continue;
    const c = parseCredits(m.credits);
    map.set(m.id, {
      id: m.id,
      name: m.name || m.id,
      desc: m.descriptionZh || '',
      credits: c,
      vendor: m.vendor || '',
      reasoning: !!m.supportsReasoning,
      images: m.supportsImages,
      maxIn: m.maxInputTokens || 0,
      tier: S.tiers.get(m.id) || null,
      promo: S.promos.get(m.id) || null,
    });
  }

  // ACP supplies supported thinking levels and runtime capabilities.
  for (const m of acpModels || []) {
    const id = m.modelId;
    if (!id || id.startsWith('default-model')) continue;
    const meta = m._meta || {};
    const product = map.get(id);
    map.set(id, {
      id,
      name: product?.name || m.name || id,
      desc: product?.desc || m.description || '',
      credits: product?.credits ?? parseCredits(meta.credits),
      vendor: product?.vendor || '',
      reasoning: meta.supportsReasoning ?? product?.reasoning,
      images: meta.supportsImages ?? product?.images,
      effortOptions: Array.isArray(meta.effortOptions) ? meta.effortOptions : undefined,
      maxIn: meta.maxInputTokens || product?.maxIn || 0,
      tier: S.tiers.get(id) || null,
      promo: S.promos.get(id) || null,
    });
  }

  const list = [...map.values()];
  list.sort((a, b) => {
    if (a.id === 'auto') return -1;
    if (b.id === 'auto') return 1;
    const ca = a.credits == null ? 99 : a.credits;
    const cb = b.credits == null ? 99 : b.credits;
    if (ca !== cb) return ca - cb;
    return a.name.localeCompare(b.name);
  });
  return list;
}

function updateModelList(availableModels) {
  if (Array.isArray(availableModels) && availableModels.length) S.acpModels = availableModels;
  S.models = buildModelList(S.prodConfig, S.acpModels);
}

async function loadCatalog() {
  try {
    const r = await fetch('/__wb/product-config');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    S.prodConfig = j.config || null;

    S.tiers.clear();
    for (const t of S.prodConfig?.modelTiers || []) {
      for (const id of t.modelIds || []) S.tiers.set(id, t.badge?.label || t.tier);
    }
    S.promos.clear();
    for (const p of S.prodConfig?.modelPromotions || []) {
      if (!p.enabled) continue;
      for (const id of p.modelIds || []) S.promos.set(id, p);
    }

    // Cheap-by-default: honour WorkBuddy's own default marker, but never a
    // zero-credit model (the free tier throttles with 429).
    const def = (S.prodConfig?.models || []).find(m => m.isDefault && parseCredits(m.credits) !== 0);
    S.defaultModel = def?.id || '';
    updateModelList();
    if (!S.currentModel) S.currentModel = S.defaultModel || cheapestModel(S.models);
    renderModelPill();
    renderOptions();
  } catch (e) {
    console.warn('product config unavailable:', e);
  }
}

/** Cheapest *paid* model. The free tier gets rate-limited (429), so it must
 *  never be the default — 0.03x still costs almost nothing. */
function cheapestModel(list) {
  const paid = list.filter(m => m.credits != null && m.credits > 0)
    .sort((a, b) => a.credits - b.credits);
  return paid[0]?.id || list.find(m => m.credits != null)?.id || list[0]?.id || '';
}

/** Sensible cheap default: what the desktop app is on, else cheapest paid. */
const PREFERRED_DEFAULT = 'deepseek-v4.1-flash';

async function loadAccount() {
  try {
    const j = await fetch('/__wb/account', { signal: AbortSignal.timeout(8000) }).then(r => r.json());
    const a = j?.data?.account;
    // Only a real CLI login carries a user name. Without it the gateway may
    // still report "authenticated" while the agent has no usable credential.
    if (a && a.userName) {
      S.acct = { name: a.userName, id: a.userId || '' };
      $('#acct-name').textContent = a.userName;
      $('#avatar').textContent = a.userName.slice(0, 1);
      $('#login-btn').hidden = true;
      updateEmptyTip();
      return true;
    }
  } catch (_) {}
  $('#login-btn').hidden = false;
  $('#acct-name').textContent = '未登录';
  $('#avatar').textContent = '·';
  S.acct = { name: '', id: '' };
  updateEmptyTip();
  return false;
}

/* ───────── login ─────────
   The CLI owns the account: it hands out a WorkBuddy login URL and keeps
   the flow alive while the user signs in. We open that URL in the default
   browser and poll until the account shows up. */
function hasNativeHost() { return !!window.webkit?.messageHandlers?.wbRune; }

function nativeCall(payload) {
  const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.wbRune;
  if (h) { try { h.postMessage(payload); return true; } catch (_) {} }
  return false;
}

async function startLogin() {
  const btn = $('#login-btn');
  if (btn.disabled) return;
  const browserTab = hasNativeHost() ? null : window.open('about:blank', '_blank');
  if (browserTab) browserTab.opener = null;
  btn.hidden = false;
  btn.disabled = true;
  btn.textContent = '登录中…';
  setStatus('等待登录…');
  // The CLI runs one login flow at a time: asking again while a flow is live
  // is rejected, so retry until it hands out a fresh URL. We only ever open
  // the newest URL, so the browser page always matches the live flow.
  let authUrl = '';
  for (let attempt = 0; attempt < 6 && !authUrl; attempt++) {
    try {
      const j = await fetch('/__wb/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'internal' }),
        signal: AbortSignal.timeout(12000),
      }).then(r => r.json());
      const candidate = j?.data?.authUrl;
      if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) authUrl = candidate;
    } catch (_) {}
    if (!authUrl) await new Promise(r => setTimeout(r, 1200));
  }
  if (!authUrl) {
    browserTab?.close();
    btn.disabled = false; btn.textContent = '重试登录';
    setStatus('拿不到登录地址，请再点一次登录', 'err');
    return;
  }
  // Hand the URL to the user's browser; the flow stays alive in the CLI.
  if (!nativeCall('open|' + authUrl)) {
    if (browserTab && !browserTab.closed) browserTab.location.href = authUrl;
    else if (!window.open(authUrl, '_blank')) {
      btn.disabled = false;
      btn.textContent = '重试登录';
      setStatus('浏览器阻止登录窗口，请允许弹出窗口后重试', 'err');
      return;
    }
  }
  toast('已打开登录页 · 完成登录后这里会自动更新');
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 1500));
    const ok = await loadAccount();
    if (ok) {
      btn.hidden = true;
      btn.disabled = false;
      btn.textContent = '登录';
      setStatus('已登录');
      if (!S.connected) await reconnect();
      return;
    }
  }
  btn.disabled = false; btn.textContent = '重试登录';
  setStatus('等待登录超时', 'err');
}

/* ───────── model UI ───────── */
function renderModelPill() {
  const m = S.models.find(x => x.id === S.currentModel);
  $('#model-name').textContent = m ? m.name : (S.currentModel || '选择模型');
  const rate = $('#model-rate');
  if (m && m.credits != null) {
    rate.className = 'rate ' + rateClass(m.credits);
    rate.textContent = rateText(m.credits);
  } else {
    rate.className = 'rate none';
  }
  // The CLI echoes back the model it really used; surface any divergence
  // instead of quietly showing the one we *asked* for.
  const btn = $('#model-btn');
  const mismatch = S.actualModel && S.currentModel && S.actualModel !== S.currentModel;
  btn.classList.toggle('warn', !!mismatch);
  btn.title = mismatch ? `实际请求：${S.actualModel}` : '选择模型 ⌥⌘M';
}

function renderModelList(filter = '') {
  const box = $('#model-list');
  const q = filter.trim().toLowerCase();
  const items = S.models.filter(m =>
    !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
  );
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<div class="empty-list">没有匹配的模型</div>';
    return;
  }
  for (const m of items) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'mi' + (m.id === S.currentModel ? ' sel' : '');
    const color = VENDOR_COLOR[m.vendor] || 'var(--fg-4)';
    el.innerHTML =
      `<span class="vd" style="background:${color}"></span>` +
      `<span class="nm">${esc(m.name)}</span>` +
      (m.tier ? `<span class="tag sub">${esc(m.tier)}</span>` : '') +
      (m.promo?.discount?.factor < 1 ? `<span class="tag">${Math.round(m.promo.discount.factor * 100) / 10}折</span>` : '') +
      `<span class="rate ${rateClass(m.credits)}">${rateText(m.credits) || '—'}</span>` +
      `<span class="chk">${m.id === S.currentModel ? '✓' : ''}</span>`;
    el.onclick = () => selectModel(m.id);
    box.appendChild(el);
  }
  placePop($('#model-pop'), $('#model-btn'));
}

/** Actually switch the session model. `session/prompt`'s modelId is ignored by
 *  the CLI, so this must go through config/set_model — and it must be verified
 *  by the requestModelId the CLI echoes back, not assumed. */
async function applyModel(sessionId, modelId) {
  if (!sessionId || !modelId) return false;
  try {
    const config = await acp('session/set_config_option', { sessionId, configId: 'model', value: modelId });
    const effective = config?.configOptions?.find(option => option.id === 'model')?.currentValue || modelId;
    S.currentModel = effective;
    applyConfigOptions(config?.configOptions);
    return effective === modelId;
  } catch (_) {
    try {
      const result = await acp('session/set_model', { sessionId, modelId });
      S.currentModel = result?.currentModelId || modelId;
      applyConfigOptions(result?.configOptions || S.configOptions.filter(option => option.id !== 'thought_level'));
      return S.currentModel === modelId;
    } catch (_) { return false; }
  }
}

async function selectModel(id) {
  if (S.busy || S.creating || S.navigation || S.configuring) return;
  const name = S.models.find(model => model.id === id)?.name || id;
  S.configuring = true;
  setSendState();
  try {
    if (S.sessionId && !await applyModel(S.sessionId, id)) {
      renderModelPill();
      renderOptions();
      toast('切换失败：' + name);
      return;
    }
    S.currentModel = id;
    S.actualModel = '';
    localStorage.setItem('wb.model', id);
    renderModelPill();
    renderOptions();
    toast('已选择 ' + name);
  } finally {
    S.configuring = false;
    setSendState();
    closePops(true);
  }
}

/* ───────── popovers ───────── */
/** Position an already-open popover against its anchor. Call this *after* the
 *  content is filled in — measuring an empty list yields a tiny height and the
 *  flip-up decision then never fires. */
function placePop(pop, anchor) {
  if (!pop.classList.contains('open')) return;
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth || 300;
  const ph = pop.offsetHeight || 320;

  let left = r.right - pw;
  left = Math.max(10, Math.min(left, window.innerWidth - pw - 10));

  const below = window.innerHeight - r.bottom - 12;
  const above = r.top - 12;
  let top;
  if (ph <= below) top = r.bottom + 6;
  else if (ph <= above) top = r.top - ph - 6;
  else top = below >= above ? r.bottom + 6 : Math.max(10, r.top - ph - 6);
  top = Math.max(10, Math.min(top, window.innerHeight - ph - 10));

  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

let popAnchor = null;
function openPop(pop, anchor) {
  closePops();
  if (!anchor) return;
  popAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  pop.classList.add('open');
  placePop(pop, anchor);
}
function closePops(restoreFocus = false) {
  const anchor = popAnchor;
  popAnchor = null;
  anchor?.setAttribute('aria-expanded', 'false');
  $$('.pop').forEach(pop => pop.classList.remove('open'));
  closePalette();
  if (restoreFocus) anchor?.focus();
}
