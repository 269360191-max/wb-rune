function saveSessions() {
  persist('wb.sessions', S.sessions.slice(0, 250));
}

function loadSessionsLocal() {
  S.sessions = stored('wb.sessions', []).filter(session => session?.id && session.title);
}

let sessionsRequest = 0;
async function refreshSessions() {
  const request = ++sessionsRequest;
  try {
    const result = await api('/sessions?cwd=*');
    const sessions = result.data?.sessions ?? result.sessions;
    if (!Array.isArray(sessions)) throw new Error('CLI 返回了无效的会话列表');
    if (request !== sessionsRequest) return;
    const previous = new Map(S.sessions.map(session => [session.id, session]));
    S.sessions = sessions.filter(item => item.id).map(item => {
      const workspace = previous.get(item.id)?.workspace;
      return {
        id: item.id,
        title: item.name || '未命名会话',
        // CodeBuddy may list the server's cwd for sessions created over ACP.
        cwd: workspace || item.cwd || '',
        workspace,
        historyCwd: item.cwd || previous.get(item.id)?.historyCwd || '',
        at: sessionTimestamp(item.updatedAt || item.createdAt),
        count: item.messageCount || 0,
        named: !!item.isUserDefinedTitle,
      };
    }).sort((a, b) => b.at - a.at);
    saveSessions();
    renderSessions();
  } catch (error) {
    if (request === sessionsRequest) toast('无法刷新会话：' + error.message);
  }
}

function sessionTimestamp(value) {
  const number = Number(value);
  if (number > 0) return number < 1e11 ? number * 1000 : number;
  return Date.parse(value) || 0;
}

const sessionById = id => S.sessions.find(session => session.id === id);
const compareSessions = (a, b) => Number(S.pinned.has(b.id)) - Number(S.pinned.has(a.id)) || b.at - a.at;

function projectList(includeRemoved = false) {
  const paths = new Set([...S.projects.map(project => project?.path), ...S.sessions.map(session => session.cwd), S.cwd]);
  paths.delete(undefined);
  paths.delete('');
  return [...paths].filter(path => includeRemoved || !S.removedProjects.has(path))
    .map(path => ({ path, name: baseName(path) }));
}

function canNavigate() {
  if (!S.busy && !S.navigation && !S.creating && !S.configuring && !S.attaching) return true;
  toast(S.busy ? '请先停止生成或等待本轮结束' : '当前操作完成后即可切换');
  return false;
}

function setWorkspace(path) {
  S.cwd = path;
  localStorage.setItem('wb.cwd', path);
  if (!$('#file-pane').hidden) loadFiles(path);
}

function startDraft(view = 'draft', path = S.cwd) {
  cancelHistoryOpen();
  if (!canNavigate() || !path) return false;
  const previous = draftKey();
  S.view = view;
  cancelSessionResume();
  S.sessionId = S.loadedSessionId = null;
  if (S.cwd !== path) {
    setWorkspace(path);
    S.configOptions = [];
  }
  S.agentCommands = [];
  S.actualModel = '';
  S.contextSize = S.contextUsed = 0;
  renderContext();
  resetThread();
  if (draftKey() !== previous) restoreDraft();
  saveView();
  renderSessions();
  renderOptions();
  if (S.connected) setStatus('就绪');
  if (view === 'draft') $('#input').focus();
  return true;
}

function newSession() { return startDraft(); }

function addProject(path) {
  if (!startDraft('home', path)) return;
  if (S.removedProjects.delete(path)) persist('wb.removedProjects', [...S.removedProjects]);
  if (!S.projects.some(project => project.path === path)) {
    S.projects.push({ path });
    persist('wb.projects', S.projects);
  }
  S.collapsedProjects.delete(path);
  persist('wb.collapsedProjects', [...S.collapsedProjects]);
  renderSessions();
}

function saveView() {
  persist('wb.view', { name: S.view, id: S.sessionId });
}

function openTab(id) {
  if (!S.tabs.includes(id)) {
    S.tabs.push(id);
    persist('wb.tabs', S.tabs);
  }
}

let closedTabs = stored('wb.closedTabs', []).filter(item => item?.kind === 'files' || item?.kind === 'session' && item.id);

function rememberClosed(item) {
  closedTabs = [item, ...closedTabs.filter(entry => entry.kind !== item.kind || item.id && entry.id !== item.id)].slice(0, 20);
  persist('wb.closedTabs', closedTabs);
}

function discardClosed(predicate) {
  closedTabs = closedTabs.filter(entry => !predicate(entry));
  persist('wb.closedTabs', closedTabs);
}

async function closeTab(id) {
  if (!S.tabs.includes(id) || (id === S.sessionId && !canNavigate())) return;
  const position = S.tabs.indexOf(id);
  S.tabs = S.tabs.filter(tab => tab !== id);
  rememberClosed({ kind: 'session', id, position });
  persist('wb.tabs', S.tabs);
  if (S.sessionId === id) {
    const next = S.tabs[Math.min(position, S.tabs.length - 1)];
    // Load the successor before rendering home so the current view never flashes.
    if (next && await openSession(next)) return;
    startDraft('home');
  } else renderTabs();
}

async function reopenTab() {
  if (!canNavigate()) return;
  discardClosed(entry => entry.kind === 'session' && (!sessionById(entry.id) || S.tabs.includes(entry.id)));
  const entry = closedTabs[0];
  if (!entry) { toast('没有可恢复的标签'); return; }
  if (entry.kind === 'session') {
    if (!await openSession(entry.id)) return;
    S.tabs = S.tabs.filter(id => id !== entry.id);
    S.tabs.splice(entry.position, 0, entry.id);
    persist('wb.tabs', S.tabs);
    renderTabs();
  } else {
    toggleFiles(true, entry.cwd === S.cwd ? entry.path : S.cwd);
  }
  discardClosed(item => item === entry);
}

function cycleTabs(step) {
  const tabs = S.tabs.filter(id => sessionById(id));
  if (!tabs.length) return;
  const index = tabs.indexOf(S.sessionId);
  openSession(tabs[index === -1 ? (step > 0 ? 0 : tabs.length - 1) : (index + step + tabs.length) % tabs.length]);
}

function renderTabs() {
  const box = $('#tabs');
  box.replaceChildren();
  for (const id of S.tabs) {
    const session = sessionById(id);
    if (!session) continue;
    const tab = document.createElement('div');
    tab.className = 'tab' + (id === S.sessionId ? ' active' : '');
    const open = elementButton('tt', session.title, () => openSession(id), session.title);
    if (id === S.sessionId) open.setAttribute('aria-current', 'page');
    const close = elementButton('tx', '×', () => closeTab(id), '关闭标签：' + session.title);
    tab.append(open, close);
    tab.oncontextmenu = event => { event.preventDefault(); openSessionMenu(session, tab); };
    box.append(tab);
  }
  box.append(elementButton('tab add', '+', newSession, '新建会话 ⌘N'));
  box.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderProjLine() {
  const path = S.cwd;
  $('#proj-name').textContent = baseName(path);
  $('#proj-path').textContent = path;
  $('#proj-path').title = path;
  const title = sessionById(S.sessionId)?.title || (S.view === 'home' ? '主页' : '新会话');
  $('#crumb-sess').textContent = title;
  $('#crumb-sess').title = title;
  $('#session-actions').hidden = !sessionById(S.sessionId);
  $('#new-chat').classList.toggle('selected', S.view === 'home');
  $('#new-chat-2').classList.toggle('selected', S.view === 'draft');
  updateEmptyTip();
}

function toggleSessionSearch(force) {
  const box = $('#sess-search');
  box.hidden = typeof force === 'boolean' ? !force : !box.hidden;
  if (!box.hidden) {
    setSidebar(false);
    $('#sess-q').focus();
  } else {
    S.sessQuery = '';
    $('#sess-q').value = '';
    box.classList.remove('filled');
  }
  $('#search-sess').setAttribute('aria-expanded', String(!box.hidden));
  renderSessions();
}

function sessionMatches(session, query) {
  const fields = [session.title, session.cwd, session.id].join(' ').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(term => fields.includes(term));
}

function renderSessions() {
  const box = $('#sessions');
  box.replaceChildren();
  const query = S.sessQuery.trim();
  const visible = S.sessions.filter(session => sessionMatches(session, query)).sort(compareSessions);
  const groups = new Map();
  for (const session of visible) {
    if (!groups.has(session.cwd)) groups.set(session.cwd, []);
    groups.get(session.cwd).push(session);
  }
  for (const project of projectList(!!query)) {
    const sessions = groups.get(project.path) || [];
    if (query && !sessions.length) continue;
    const collapsed = !query && S.collapsedProjects.has(project.path);
    const header = document.createElement('div');
    header.className = 'group-label' + (project.path === S.cwd ? ' current' : '');
    const toggle = elementButton('group-toggle', '', () => {
      if (query) { startDraft('home', project.path); return; }
      if (S.collapsedProjects.has(project.path)) S.collapsedProjects.delete(project.path);
      else S.collapsedProjects.add(project.path);
      persist('wb.collapsedProjects', [...S.collapsedProjects]);
      renderSessions();
      [...box.querySelectorAll('.group-toggle')].find(button => button.title === project.path)?.focus();
    }, project.path);
    toggle.innerHTML = `<span class="tw" aria-hidden="true">${collapsed ? '▸' : '▾'}</span><span class="gname">${esc(project.name)}</span>`;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    const add = elementButton('group-add', '+', () => startDraft('draft', project.path), '在 ' + project.name + ' 新建会话');
    const count = document.createElement('span');
    count.className = 'gcount';
    count.textContent = String(sessions.length);
    if (S.removedProjects.has(project.path)) {
      header.append(toggle, count);
    } else {
      const menu = elementButton('group-add dots', '···',
        event => openProjectMenu(project, event.currentTarget), '项目操作：' + project.name);
      header.append(toggle, count, add, menu);
      header.oncontextmenu = event => { event.preventDefault(); openProjectMenu(project, menu); };
    }
    box.append(header);
    if (!collapsed) for (const session of sessions) box.append(sessionRow(session));
  }
  for (const session of groups.get('') || []) box.append(sessionRow(session));
  if (!box.children.length) box.textContent = '没有匹配的会话';
  renderTabs();
  renderProjLine();
}

function sessionRow(session) {
  const row = document.createElement('div');
  row.className = 'sess' + (session.id === S.sessionId ? ' active' : '');
  const label = (S.pinned.has(session.id) ? '◆  ' : '') + session.title;
  const open = elementButton('txt', label, () => openSession(session.id), session.title);
  if (session.id === S.sessionId) open.setAttribute('aria-current', 'page');
  const menu = elementButton('icon-btn dots sess-menu', '···', event => openSessionMenu(session, event.currentTarget), '会话操作：' + session.title);
  row.append(open, menu);
  row.oncontextmenu = event => { event.preventDefault(); openSessionMenu(session, menu); };
  return row;
}

let connecting = null;
function connect() {
  if (connecting) return connecting;
  connecting = (async () => {
    setStatus('连接中…', 'busy');
    S.connected = false;
    cancelSessionResume();
    S.loadedSessionId = null;
    const previous = S.cid;
    S.cid = null;
    try {
      if (previous) {
        await fetch(API + '/acp', {
          method: 'DELETE', headers: { 'acp-connection-id': previous },
          signal: AbortSignal.timeout(2000),
        }).catch(() => {});
      }
      const auth = await api('/auth/status');
      if (auth.authEnabled && !auth.authenticated) throw new Error('需要登录');
      const conn = await api('/acp/connect', { method: 'POST', body: {} });
      S.cid = conn.connectionId || conn.data?.connectionId;
      if (!S.cid) throw new Error('CLI 未返回连接 ID');
      const initialization = await acp('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'wb-rune', version: '0.3.0' },
        clientCapabilities: {},
      });
      S.promptCapabilities = initialization?.agentCapabilities?.promptCapabilities || {};
      S.connected = true;
      setStatus('已连接');
      updateEmptyTip();
      return true;
    } catch (error) {
      setStatus('连接失败：' + error.message, 'err');
      updateEmptyTip();
      return false;
    }
  })().finally(() => { connecting = null; });
  return connecting;
}

function applyConfigOptions(options) {
  if (!Array.isArray(options)) return;
  S.configOptions = options;
  renderOptions();
}

function readAgentCommands(event) {
  const update = event.params?.update;
  if (event.method !== 'session/update' || update?.sessionUpdate !== 'available_commands_update') return;
  if (Array.isArray(update.availableCommands)) S.agentCommands = update.availableCommands;
}

function configureSession(result) {
  applyConfigOptions(result?.configOptions || []);
  if (Array.isArray(result?.models?.availableModels) && result.models.availableModels.length) {
    updateModelList(result.models.availableModels);
  }
  const model = S.configOptions.find(option => option.id === 'model');
  S.currentModel = model?.currentValue || result?.models?.currentModelId || S.currentModel;
  S.actualModel = '';
  renderOptions();
  renderModelPill();
}

async function createSession() {
  if (S.creating) return S.creating;
  if (S.connected && S.sessionId && S.loadedSessionId === S.sessionId) return true;
  S.creating = (async () => {
    if (!S.connected && !await connect()) return false;
    if (S.sessionId) {
      setStatus('正在恢复会话…', 'busy');
      const attempt = resumeSession(S.sessionId, S.cwd);
      return applySessionResume(attempt, await attempt.finished);
    }
    setStatus('创建会话…', 'busy');
    const preference = localStorage.getItem('wb.model') || S.currentModel;
    try {
      const result = await acp('session/new', { cwd: S.cwd, mcpServers: [] }, { onEvent: readAgentCommands });
      if (!result?.sessionId) throw new Error('CLI 未返回会话 ID');
      S.sessionId = S.loadedSessionId = result.sessionId;
      configureSession(result);
      const model = [preference, S.defaultModel, PREFERRED_DEFAULT, cheapestModel(S.models)]
        .find(id => S.models.some(item => item.id === id));
      if (model && model !== S.currentModel) {
        if (!await applyModel(S.sessionId, model)) toast('模型切换失败，当前使用 ' + (S.currentModel || 'CLI 默认模型'));
      }
      for (const [id, value] of [['mode', S.draftMode], ['thought_level', draftThoughtLevel(S.currentModel)]]) {
        const option = S.configOptions.find(item => item.id === id);
        if (!value || !option?.options?.some(item => item.value === value) || option.currentValue === value) continue;
        try {
          const config = await acp('session/set_config_option', { sessionId: S.sessionId, configId: id, value });
          option.currentValue = value;
          applyConfigOptions(config?.configOptions);
        } catch (error) { toast('设置未生效：' + error.message); }
      }
      renderModelPill();
      renderOptions();
      setStatus('就绪');
      return true;
    } catch (error) {
      setStatus('创建失败：' + error.message, 'err');
      return false;
    }
  })();
  setSendState();
  syncEmptyState();
  try { return await S.creating; }
  finally { S.creating = null; syncEmptyState(); setSendState(); }
}

async function fetchSessionHistory(session, signal) {
  const cwd = session.historyCwd || session.cwd;
  const scope = cwd ? '?' + new URLSearchParams({ cwd }) : '';
  const history = await api('/sessions/' + encodeURIComponent(session.id) + '/history' + scope, { signal });
  if (!Array.isArray(history.data?.requests)) throw new Error('CLI 返回了无效的历史记录');
  return history.data.requests;
}

let historyOpen;
let sessionResume;

function cancelHistoryOpen() {
  if (!historyOpen) return;
  historyOpen.abort();
  historyOpen = null;
  S.navigation = false;
  cancelSessionResume();
}

function cancelSessionResume() {
  sessionResume?.controller.abort();
  sessionResume = null;
}

function collectReplay(event, attempt) {
  const update = event.params?.update;
  if (event.method !== 'session/update' || !update
    || (event.params.sessionId && event.params.sessionId !== attempt.id)) return;
  if (update.sessionUpdate === 'available_commands_update') {
    if (Array.isArray(update.availableCommands)) attempt.commands = update.availableCommands;
    return;
  }
  const role = { user_message_chunk: 'user', agent_message_chunk: 'assistant' }[update.sessionUpdate];
  const content = update.content;
  if (!role || !content || !attempt.collectHistory) return;
  const text = content.type === 'text' || !content.type ? content.text
    : content.type === 'resource_link' ? '[' + (content.name || '附件') + ']'
    : content.type === 'image' ? '[图片]' : '';
  if (typeof text !== 'string' || !text) return;
  const messageId = update._meta?.['codebuddy.ai/messageId'];
  const last = attempt.messages.at(-1);
  if (last && last.role === role && last.id === messageId) last.text += text;
  else attempt.messages.push({ id: messageId, role, text });
}

function resumeSession(id, cwd, collectHistory = false) {
  if (sessionResume?.id === id && sessionResume.connection === S.cid) return sessionResume;
  cancelSessionResume();
  const controller = new AbortController();
  const attempt = { id, connection: S.cid, controller, collectHistory, messages: [], commands: [] };
  sessionResume = attempt;
  const timeout = setTimeout(() => controller.abort(new DOMException('恢复会话超时', 'TimeoutError')), 8000);
  attempt.finished = acp('session/load', { sessionId: id, cwd, mcpServers: [] }, {
    signal: controller.signal,
    onEvent: event => collectReplay(event, attempt),
  }).then(result => ({ result }), error => ({ error: controller.signal.reason || error }))
    .finally(() => clearTimeout(timeout));
  return attempt;
}

function applySessionResume(attempt, outcome) {
  if (attempt.connection !== S.cid || S.sessionId !== attempt.id) return false;
  if (S.loadedSessionId === attempt.id) return true;
  if (sessionResume !== attempt) return false;
  sessionResume = null;
  if (outcome.error) {
    setStatus('恢复会话失败，发送时可重试', 'err');
    $('#status').title = outcome.error.message || String(outcome.error);
    setSendState();
    return false;
  }
  S.loadedSessionId = attempt.id;
  S.agentCommands = attempt.commands;
  configureSession(outcome.result);
  setStatus(attempt.historyError ? '会话已恢复，历史记录未能读取' : '就绪', attempt.historyError ? 'err' : undefined);
  if (attempt.historyError) $('#status').title = attempt.historyError.message;
  setSendState();
  return true;
}

async function openSession(id, { reload = false } = {}) {
  const session = sessionById(id);
  if (!session) return false;
  if (!reload && S.sessionId === id && S.view === 'session') {
    if (historyOpen) {
      cancelHistoryOpen();
      setStatus(S.loadedSessionId === id ? '就绪' : '发送时可恢复会话');
      setSendState();
    }
    return true;
  }
  cancelHistoryOpen();
  if (!canNavigate()) return false;
  cancelSessionResume();
  const controller = new AbortController();
  historyOpen = controller;
  S.navigation = true;
  setSendState();
  const cwd = session.cwd || S.cwd;
  try {
    if (!S.connected && !await connect()) return false;
    if (controller.signal.aborted) return false;
    setStatus('加载历史记录…', 'busy');
    const attempt = resumeSession(id, cwd, true);
    const timeout = setTimeout(() => controller.abort(new DOMException('读取历史记录超时', 'TimeoutError')), 5000);
    let messages;
    let historyError;
    try {
      const history = await fetchSessionHistory(session, controller.signal);
      messages = history.flatMap(request => [
        { role: 'user', text: request?.userInput },
        { role: 'assistant', text: request?.finalReply, user: request?.userInput || '' },
      ]).filter(item => typeof item.text === 'string' && item.text);
      if (!messages.length && session.count > 0) historyError = new Error('CLI 未返回历史消息');
    } catch (error) {
      historyError = controller.signal.reason || error;
    } finally {
      clearTimeout(timeout);
    }
    if (historyOpen !== controller) return false;
    if (historyError) {
      const outcome = await attempt.finished;
      if (historyOpen !== controller) return false;
      if (!attempt.messages.length) {
        if (outcome.error) throw historyError;
        attempt.historyError = historyError;
        messages = [];
      } else messages = attempt.messages;
    }
    attempt.collectHistory = false;
    const previous = draftKey();
    S.view = 'session';
    S.sessionId = id;
    S.loadedSessionId = null;
    S.configOptions = [];
    if (cwd !== S.cwd) setWorkspace(cwd);
    renderHistory(messages, session);
    attempt.messages = [];
    openTab(id);
    if (draftKey() !== previous) restoreDraft();
    saveView();
    renderSessions();
    renderOptions();
    setStatus('历史已打开 · 正在恢复会话…', 'busy');
    attempt.finished.then(outcome => applySessionResume(attempt, outcome));
    if (!document.activeElement || document.activeElement === document.body) $('#input').focus({ preventScroll: true });
    return true;
  } catch (error) {
    if (historyOpen !== controller) return false;
    cancelSessionResume();
    setStatus('历史加载失败：' + error.message, 'err');
    return false;
  } finally {
    if (historyOpen === controller) {
      historyOpen = null;
      S.navigation = false;
      setSendState();
    }
  }
}
