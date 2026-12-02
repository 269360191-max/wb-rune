let cwdDraft;
let cwdMode = 'cwd';
let cwdAnchor;
let cwdRequest = 0;

function parentPath(path) {
  return path.replace(/\/[^/]+\/?$/, '') || '/';
}

async function listAll(path, depth = 1) {
  const result = await api('/fs/list', { method: 'POST', body: { path, depth } });
  const entries = result.data?.entries;
  if (!Array.isArray(entries)) throw new Error('CLI 返回了无效目录');
  return entries.filter(entry => entry.name && entry.path && !entry.path.slice(path.length).split('/').some(part => part.startsWith('.') || part === 'node_modules'));
}

function relPath(path) {
  if (path === S.cwd) return '';
  const prefix = S.cwd.replace(/\/$/, '') + '/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function openCwdPop(mode, anchor) {
  const pop = $('#cwd-pop');
  if (pop.classList.contains('open') && popAnchor === anchor) { closePops(true); return; }
  cwdMode = mode;
  cwdAnchor = anchor;
  cwdDraft = S.cwd;
  $('#cwd-pick').textContent = mode === 'project' ? '打开项目' : '使用此目录';
  $('#cwd-native').hidden = !window.webkit?.messageHandlers?.wbRune;
  openPop(pop, anchor);
  renderCwd();
  ($('#cwd-up').disabled ? $('#cwd-home') : $('#cwd-up')).focus();
}

async function renderCwd() {
  const request = ++cwdRequest;
  const path = cwdDraft;
  const refocus = $('#cwd-list').contains(document.activeElement);
  if (refocus) $('#cwd-up').focus({ preventScroll: true });
  $('#cwd-cur').textContent = path;
  $('#cwd-cur').title = path;
  $('#cwd-up').disabled = path === '/';
  const list = $('#cwd-list');
  list.textContent = '正在读取…';
  $('#cwd-pick').disabled = true;
  try {
    const entries = await listAll(path);
    if (request !== cwdRequest || !$('#cwd-pop').classList.contains('open')) return;
    const dirs = entries.filter(entry => entry.type === 'directory').sort((a, b) => a.name.localeCompare(b.name));
    const quick = path === S.cwd ? projectList().filter(project => project.path !== path).slice(0, 5) : [];
    list.replaceChildren();
    for (const project of quick) {
      list.append(elementButton('mi', '⌂  ' + project.name, () => { cwdDraft = project.path; renderCwd(); }, project.path));
    }
    for (const entry of dirs) {
      list.append(elementButton('mi', '▸  ' + entry.name, () => { cwdDraft = entry.path; renderCwd(); }, entry.path));
    }
    if (!list.children.length) list.textContent = '没有子目录';
    $('#cwd-pick').disabled = false;
  } catch (error) {
    if (request === cwdRequest) list.textContent = '读取失败：' + error.message;
  }
  placePop($('#cwd-pop'), cwdAnchor);
}

const THINK_LABEL = {
  disabled: '不思考', minimal: '极简', low: '低', medium: '中', high: '高',
  xhigh: '超高', max: '最大', enabled: '默认',
};
const draftModes = [
  { value: 'default', name: 'Build', description: '使用 CLI 默认权限策略' },
  { value: 'plan', name: 'Plan', description: '规划任务，由 CLI 执行权限限制' },
];

const draftEfforts = new Map();
let draftCatalogRequest;

function draftThoughtLevel(modelId) {
  return Object.hasOwn(S.draftThought, modelId) ? S.draftThought[modelId] : 'enabled';
}

function loadDraftCatalog() {
  if (draftCatalogRequest) return draftCatalogRequest;
  draftCatalogRequest = (async () => {
    if (!S.connected && !await connect()) throw new Error('请先连接 CodeBuddy');
    const probe = await acp('session/new', { cwd: S.cwd, mcpServers: [] }, { signal: AbortSignal.timeout(10000) });
    const modelId = probe?.configOptions?.find(option => option.id === 'model')?.currentValue || probe?.models?.currentModelId;
    const effort = probe?.configOptions?.find(option => option.id === 'thought_level');
    if (modelId && effort) draftEfforts.set(modelId, effort.options || []);
    updateModelList(probe?.models?.availableModels);
    if (probe?.sessionId) {
      api('/sessions/' + encodeURIComponent(probe.sessionId), { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  })().finally(() => { draftCatalogRequest = null; });
  return draftCatalogRequest;
}

function optionState(id) {
  const config = S.configOptions.find(option => option.id === id);
  if (id === 'mode') {
    return S.sessionId ? { options: config?.options || [], value: config?.currentValue || '' }
      : { options: config?.options || draftModes, value: S.draftMode || 'default' };
  }
  if (S.sessionId && config) {
    return { options: config.options || [], value: config.currentValue || 'enabled' };
  }
  const model = S.models.find(item => item.id === S.currentModel);
  const metadata = model?.effortOptions;
  const options = draftEfforts.get(S.currentModel) || (metadata
    ? [...metadata.filter(item => item.value !== 'enabled'), { value: 'enabled', name: '默认' }]
    : [{ value: 'enabled', name: '默认' }]);
  const preferred = draftThoughtLevel(S.currentModel);
  const value = options.some(item => item.value === preferred) ? preferred : 'enabled';
  return { options, value: S.sessionId ? 'enabled' : value,
    loading: !S.sessionId && !metadata && !draftEfforts.has(S.currentModel) && !S.acpModels.length };
}

function renderOptions() {
  const mode = optionState('mode');
  $('#mode-btn').firstChild.textContent = (mode.options.find(item => item.value === mode.value)?.name || mode.value || '权限模式') + ' ';
  $('#mode-btn').dataset.mode = mode.value;
  const thought = optionState('thought_level');
  $('#think-btn').firstChild.textContent = (THINK_LABEL[thought.value] || thought.value || '思考') + ' ';
  $('#think-btn').title = '思考程度 · ' + (THINK_LABEL[thought.value] || '默认');
}

function renderOptionPop(id, prefix, label, message = '') {
  const anchor = $('#' + prefix + '-btn');
  const pop = $('#' + prefix + '-pop');
  const list = $('#' + prefix + '-list');
  const { options, value, loading } = optionState(id);
  const header = document.createElement('div');
  header.className = 'pop-label';
  header.textContent = label;
  list.replaceChildren(header);
  if (message || loading || !options.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-list';
    empty.textContent = message || (loading ? '正在读取当前模型的思考档位…' : '当前模型未提供该选项');
    list.append(empty);
  }
  for (const item of options) {
    const selected = item.value === value;
    const name = THINK_LABEL[item.value] || item.name || item.value;
    const button = elementButton('mi' + (selected ? ' sel' : ''), '', () => setSessionOption(id, item.value, name));
    button.setAttribute('aria-pressed', String(selected));
    button.innerHTML = `<span class="option-text"><span class="nm">${esc(name)}</span>${item.description ? `<span class="sub2">${esc(item.description)}</span>` : ''}</span><span class="chk">${selected ? '✓' : ''}</span>`;
    list.append(button);
  }
  placePop(pop, anchor);
  (list.querySelector('.sel') || list.querySelector('button'))?.focus();
}

function openOptionPop(id, prefix, label) {
  if (S.busy || S.creating || S.navigation || S.configuring) return;
  const anchor = $('#' + prefix + '-btn');
  const pop = $('#' + prefix + '-pop');
  if (pop.classList.contains('open')) { closePops(true); return; }
  openPop(pop, anchor);
  renderOptionPop(id, prefix, label);
  if (id === 'thought_level' && optionState(id).loading) {
    loadDraftCatalog().then(() => {
      renderOptions();
      if (pop.classList.contains('open')) renderOptionPop(id, prefix, label);
    }).catch(error => {
      if (pop.classList.contains('open')) renderOptionPop(id, prefix, label, '读取档位失败：' + error.message);
    });
  }
}
function openModePop() { openOptionPop('mode', 'mode', '权限模式'); }
function openThinkPop() { openOptionPop('thought_level', 'think', '思考程度'); }

async function setSessionOption(id, value, name) {
  if (S.busy || S.creating || S.navigation || S.configuring) return;
  S.configuring = true;
  setSendState();
  try {
    if (S.sessionId) {
      const result = await acp('session/set_config_option', { sessionId: S.sessionId, configId: id, value });
      const config = S.configOptions.find(item => item.id === id);
      if (config) config.currentValue = value;
      applyConfigOptions(result?.configOptions);
    } else if (id === 'mode') S.draftMode = value;
    if (id === 'thought_level') {
      Object.defineProperty(S.draftThought, S.currentModel, { value, enumerable: true, configurable: true });
      persist('wb.thoughtByModel', S.draftThought);
    }
    renderOptions();
    toast('已选择 ' + name);
  } catch (error) { toast('设置失败：' + error.message); }
  finally {
    S.configuring = false;
    setSendState();
    closePops(true);
  }
}

const PAL = { token: null, items: [], index: 0 };
let palTimer;

function palToken() {
  const input = $('#input');
  const caret = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, caret);
  const command = /^\/([^\s]*)$/.exec(before);
  if (command) return { kind: 'command', query: command[1], start: 0, end: caret, cwd: S.cwd };
  const file = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (file) return { kind: 'file', query: file[1], start: caret - file[1].length - 1, end: caret, cwd: S.cwd };
  return null;
}

function closePalette() {
  clearTimeout(palTimer);
  PAL.token = null;
  PAL.items = [];
  PAL.index = 0;
  $('#cmd-pop')?.classList.remove('open');
}

function paintPalette() {
  const list = $('#cmd-list');
  [...list.children].forEach((row, index) => row.classList.toggle('on', index === PAL.index));
  list.children[PAL.index]?.scrollIntoView({ block: 'nearest' });
}

function showInline(items, empty) {
  PAL.items = items;
  PAL.index = 0;
  const list = $('#cmd-list');
  list.replaceChildren();
  for (const [index, item] of items.entries()) {
    const button = elementButton('mi', '', () => acceptPalette(index));
    button.tabIndex = -1;
    button.onmousedown = event => event.preventDefault();
    button.innerHTML = `<span class="mtxt"><span class="mn">${esc(item.label)}</span><span class="md">${esc(item.detail || '')}</span></span>`;
    list.append(button);
  }
  if (!items.length) list.textContent = empty;
  const pop = $('#cmd-pop');
  const box = $('#box');
  pop.classList.add('open');
  const bounds = box.getBoundingClientRect();
  pop.style.width = Math.min(bounds.width, 475) + 'px';
  placePop(pop, box);
  pop.style.left = Math.max(10, bounds.left) + 'px';
  paintPalette();
}

function paletteOnInput() {
  const token = palToken();
  if (!token) { closePalette(); return; }
  if (popAnchor) closePops();
  clearTimeout(palTimer);
  PAL.token = token;
  if (token.kind === 'command') {
    const local = COMMANDS.filter(item => item.palette !== false && availableCommand(item)).map(item => ({
      label: '/' + item.id, detail: item.label, run: item.run,
    }));
    const used = new Set(local.map(item => item.label));
    const remote = S.agentCommands.filter(item => typeof item.name === 'string').map(item => ({
      label: '/' + item.name.replace(/^\//, ''), detail: item.description || 'CLI 命令',
      append: item.input?.hint ? ' ' : '',
    })).filter(item => !used.has(item.label));
    const query = token.query.toLowerCase();
    showInline([...local, ...remote].filter(item => item.label.slice(1).startsWith(query) || item.detail.toLowerCase().includes(query)), '没有匹配的命令');
    return;
  }
  showInline([], '正在搜索项目文件…');
  palTimer = setTimeout(() => searchInlineFiles(token), 100);
}

async function searchInlineFiles(token) {
  const split = token.query.lastIndexOf('/');
  const trail = split < 0 ? '' : token.query.slice(0, split + 1);
  const query = token.query.slice(split + 1).toLowerCase();
  if (trail.split('/').includes('..') || trail.startsWith('/')) { showInline([], '请输入项目内的相对路径'); return; }
  const path = trail ? token.cwd.replace(/\/$/, '') + '/' + trail.slice(0, -1) : token.cwd;
  try {
    let entries = await listAll(path);
    if (PAL.token !== token || token.cwd !== S.cwd) return;
    entries = entries.filter(item => item.name.toLowerCase().includes(query))
      .sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    showInline(entries.slice(0, 60).map(entry => ({
      label: entry.name + (entry.type === 'directory' ? '/' : ''), detail: relPath(entry.path), entry,
    })), '没有匹配的文件');
  } catch (error) {
    if (PAL.token === token) showInline([], '搜索失败：' + error.message);
  }
}

function acceptPalette(index = PAL.index) {
  const item = PAL.items[index];
  const token = PAL.token;
  if (!item || !token) return;
  const input = $('#input');
  closePalette();
  if (item.entry?.type === 'directory') {
    input.setRangeText('@' + relPath(item.entry.path) + '/', token.start, token.end, 'end');
    input.dispatchEvent(new Event('input'));
    return;
  }
  input.setRangeText(item.run || item.entry ? '' : item.label + (item.append || ''), token.start, token.end, 'end');
  resizeInput();
  saveDraft();
  setSendState();
  if (item.entry) addReference(item.entry);
  else item.run?.();
}
