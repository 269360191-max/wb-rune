function elementButton(className, label, action, title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.onclick = action;
  if (title) {
    button.title = title;
    if (/^[+×↑↗·…]+$/.test(label)) button.setAttribute('aria-label', title);
  }
  return button;
}

const draftKey = () => S.view === 'session' && S.sessionId ? 'session:' + S.sessionId : 'project:' + S.cwd;
let draftVersion = 0;
let draftDatabase;

function attachmentStore(key, attachments) {
  draftDatabase ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('wb-rune-drafts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('attachments');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('附件草稿数据库正在被占用'));
  });
  return draftDatabase.then(db => new Promise((resolve, reject) => {
    const reading = attachments === undefined;
    const transaction = db.transaction('attachments', reading ? 'readonly' : 'readwrite');
    const store = transaction.objectStore('attachments');
    const request = reading ? store.get(key) : attachments.length ? store.put(attachments, key) : store.delete(key);
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  }));
}

function writeDraft(key, value, attachments) {
  const storageKey = 'wb.draft.' + key;
  if (value) persist(storageKey, value);
  else localStorage.removeItem(storageKey);
  if (attachments !== undefined) {
    attachmentStore(key, attachments).catch(() => toast('附件草稿保存失败'));
  }
}

function saveDraft(withAttachments = false) {
  draftVersion += 1;
  writeDraft(draftKey(), $('#input').value, withAttachments ? S.attachments : undefined);
}

function resizeInput() {
  const input = $('#input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 190) + 'px';
}

let restoringDraftVersion = 0;
function restoreDraft() {
  const key = draftKey();
  const version = ++draftVersion;
  restoringDraftVersion = version;
  S.restoringDraft = true;
  $('#input').value = stored('wb.draft.' + key, '');
  S.attachments = [];
  renderAttachments();
  resizeInput();
  setSendState();
  attachmentStore(key).then(attachments => {
    if (key !== draftKey() || !attachments?.length) return;
    if (draftVersion !== version && S.attachments.length) return;
    S.attachments = attachments;
    renderAttachments();
    setSendState();
  }).catch(() => {}).finally(() => {
    if (restoringDraftVersion === version) { S.restoringDraft = false; setSendState(); }
  });
}

function setSidebar(collapsed) {
  document.body.classList.toggle('collapsed', collapsed);
  $('#sidebar').inert = collapsed;
  $('#collapse-btn').setAttribute('aria-expanded', String(!collapsed));
  $('#collapse-btn').title = (collapsed ? '展开' : '收起') + '侧边栏 ⌘B';
  localStorage.setItem('wb.collapsed', collapsed ? '1' : '0');
}

function toggleSidebar() { setSidebar(!document.body.classList.contains('collapsed')); }

function openActionMenu(anchor, entries) {
  const pop = $('#action-pop');
  if (pop.classList.contains('open') && popAnchor === anchor) { closePops(true); return; }
  const list = pop.querySelector('.pop-list');
  list.replaceChildren();
  for (const item of entries) {
    const button = elementButton('mi action-item' + (item.danger ? ' danger' : ''), item.label, () => {
      closePops(true);
      item.run();
    });
    button.disabled = !!item.disabled;
    if (item.checked !== undefined) button.setAttribute('aria-pressed', String(item.checked));
    if (item.checked) button.append('  ✓');
    list.append(button);
  }
  openPop(pop, anchor);
  list.querySelector('button:not([disabled])')?.focus();
}

function openThemeMenu() {
  openActionMenu($('#theme-btn'), THEME_MODES.map(mode => ({
    label: THEME_LABEL[mode], checked: THEME_MODE === mode, run: () => applyTheme(mode, true),
  })));
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    if (message) toast(message);
  } catch (_) { toast('复制失败'); }
}

function openSessionMenu(session, anchor) {
  if (!session) return;
  const pinned = S.pinned.has(session.id);
  openActionMenu(anchor, [
    { label: pinned ? '取消置顶' : '置顶会话', run: () => {
      if (pinned) S.pinned.delete(session.id); else S.pinned.add(session.id);
      persist('wb.pinned', [...S.pinned]);
      renderSessions();
    } },
    { label: '重命名…', disabled: S.busy && session.id === S.sessionId, run: () => openSessionDialog(session, 'rename') },
    { label: '导出 Markdown…', run: () => exportThread(session) },
    { label: '复制会话 ID', run: () => copyText(session.id, '已复制会话 ID') },
    { label: '关闭标签', disabled: !S.tabs.includes(session.id), run: () => closeTab(session.id) },
    { label: '永久删除会话…', disabled: S.busy && session.id === S.sessionId, danger: true, run: () => openSessionDialog(session, 'delete') },
  ]);
}

function openProjectMenu(project, anchor) {
  openActionMenu(anchor, [
    { label: '从侧栏移除项目…', run: () => openSessionDialog(project, 'remove-project') },
  ]);
}

let sessionAction;
function openBatchDelete() {
  if (!canNavigate()) return;
  const sessions = S.sessions.filter(session => sessionMatches(session, S.sessQuery)).sort(compareSessions);
  if (!sessions.length) { toast('没有可删除的会话'); return; }
  openSessionDialog(null, 'delete-batch', sessions);
}

function openSessionDialog(session, kind, sessions = []) {
  if (!canNavigate()) return;
  const batch = kind === 'delete-batch';
  const deleting = kind === 'delete' || batch;
  const removing = kind === 'remove-project';
  const dialog = $('#session-dialog');
  const input = $('#session-name');
  const button = $('#session-confirm');
  const list = $('#session-delete-list');
  const selectAll = $('#session-delete-all');
  sessionAction = { session, kind, sessions };
  $('#session-dialog-title').textContent = batch ? '批量删除会话' : removing ? '移除项目？' : deleting ? '永久删除会话？' : '重命名会话';
  $('#session-dialog-detail').textContent = removing
    ? `从侧栏移除「${session.name}」。磁盘文件和会话会保留，可搜索会话或重新打开此项目。`
    : batch ? '勾选要删除的会话。删除后无法恢复。'
    : deleting ? `「${session.title}」的历史消息将永久删除，无法恢复。` : '';
  input.hidden = deleting || removing;
  input.required = !input.hidden;
  input.value = input.hidden ? '' : session.title;
  button.textContent = removing ? '移除项目' : deleting ? '永久删除' : '保存名称';
  button.classList.toggle('danger', deleting);
  button.disabled = batch;
  list.replaceChildren();
  list.hidden = !batch;
  $('#session-delete-select').hidden = !batch;
  selectAll.checked = selectAll.indeterminate = false;
  selectAll.onchange = () => {
    for (const checkbox of $$('#session-delete-list input')) checkbox.checked = selectAll.checked;
    updateBatchDeleteCount();
  };
  for (const item of sessions) {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = item.id;
    const title = document.createElement('span');
    const project = document.createElement('small');
    project.textContent = item.cwd;
    title.append(item.title, project);
    label.append(checkbox, title);
    list.append(label);
  }
  list.onchange = updateBatchDeleteCount;
  dialog.showModal();
  if (input.hidden) $('#session-cancel').focus(); else input.select();
}

function updateBatchDeleteCount() {
  const total = $$('#session-delete-list input').length;
  const count = $$('#session-delete-list input:checked').length;
  const selectAll = $('#session-delete-all');
  selectAll.checked = count > 0 && count === total;
  selectAll.indeterminate = count > 0 && count < total;
  const button = $('#session-confirm');
  button.textContent = count ? `永久删除 ${count} 个` : '永久删除';
  button.disabled = !count;
}

async function deleteSessions(sessions) {
  const failed = new Map();
  for (const session of sessions) {
    const path = '/sessions/' + encodeURIComponent(session.id);
    const cwd = session.historyCwd || session.cwd;
    const scope = cwd ? '?' + new URLSearchParams({ cwd }) : '';
    try { await api(path + scope, { method: 'DELETE' }); }
    catch (error) { failed.set(session.id, error.message); }
  }
  async function remainingSessions() {
    const result = await api('/sessions?cwd=*');
    const listed = result.data?.sessions ?? result.sessions;
    if (!Array.isArray(listed)) throw new Error('CLI 返回了无效的会话列表');
    return new Set(listed.map(session => session.id));
  }
  let remaining = await remainingSessions();
  const byProject = new Map();
  for (const session of sessions) {
    const cwd = session.historyCwd || session.cwd;
    if (!cwd || !remaining.has(session.id) || failed.has(session.id)) continue;
    if (!byProject.has(cwd)) byProject.set(cwd, []);
    byProject.get(cwd).push(session.id);
  }
  // Some CLI versions return 204 without deleting from a different project.
  for (const [cwd, ids] of byProject) {
    try {
      await fetch('/__wb/delete-project-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, ids }),
        signal: AbortSignal.timeout(35000),
      });
    } catch (_) {}
  }
  if (byProject.size) remaining = await remainingSessions();
  const deleted = new Set(sessions.map(session => session.id).filter(id => !remaining.has(id)));
  for (const { id } of sessions) {
    if (deleted.has(id)) failed.delete(id);
    else if (!failed.has(id)) failed.set(id, 'CLI 仍列出此会话');
  }
  if (deleted.size) {
    S.sessions = S.sessions.filter(session => !deleted.has(session.id));
    S.tabs = S.tabs.filter(id => !deleted.has(id));
    discardClosed(entry => entry.kind === 'session' && deleted.has(entry.id));
    for (const id of deleted) {
      S.pinned.delete(id);
      writeDraft('session:' + id, '', []);
    }
    persist('wb.tabs', S.tabs);
    persist('wb.pinned', [...S.pinned]);
    saveSessions();
  }
  return { deleted, failed };
}

async function submitSessionAction(event) {
  event.preventDefault();
  if (!sessionAction || !canNavigate()) return;
  const { session, kind, sessions } = sessionAction;
  const dialog = $('#session-dialog');
  const input = $('#session-name');
  if (kind === 'remove-project') {
    S.removedProjects.add(session.path);
    S.projects = S.projects.filter(project => project.path !== session.path);
    S.collapsedProjects.delete(session.path);
    persist('wb.removedProjects', [...S.removedProjects]);
    persist('wb.projects', S.projects);
    persist('wb.collapsedProjects', [...S.collapsedProjects]);
    dialog.close();
    renderSessions();
    toast('已从侧栏移除项目');
    return;
  }
  const batch = kind === 'delete-batch';
  const deleting = kind === 'delete' || batch;
  const inputs = $$('#session-delete-list input');
  const checked = new Set(inputs.filter(input => input.checked).map(input => input.value));
  const selected = batch ? sessions.filter(item => checked.has(item.id)) : [session];
  const name = input.value.trim();
  if (!deleting && !name) { input.focus(); return; }
  if (!selected.length) return;
  const controls = [input, $('#session-cancel'), $('#session-confirm'), $('#session-delete-all'), ...inputs];
  controls.forEach(control => { control.disabled = true; });
  if (deleting) $('#session-confirm').textContent = '正在删除…';
  S.navigation = true;
  setSendState();
  let deletedCurrent = false;
  try {
    ++sessionsRequest;
    if (deleting) {
      if (selected.some(item => item.id === S.sessionId)) cancelSessionResume();
      const { deleted, failed } = await deleteSessions(selected);
      deletedCurrent = deleted.has(S.sessionId);
      for (const checkbox of inputs) {
        if (deleted.has(checkbox.value)) checkbox.parentElement.remove();
      }
      if (failed.size) {
        const prefix = batch ? `已删除 ${deleted.size} 个，${failed.size} 个未删除。` : '';
        throw new Error(prefix + failed.values().next().value);
      }
    } else {
      await api('/sessions/' + encodeURIComponent(session.id) + '/rename', { method: 'POST', body: { name } });
      const current = sessionById(session.id);
      if (current) { current.title = name; current.named = true; }
    }
    saveSessions();
    dialog.close();
    toast(batch ? `已永久删除 ${selected.length} 个会话` : deleting ? '会话已永久删除' : '已保存名称');
  } catch (error) {
    $('#session-dialog-detail').textContent = '操作失败：' + error.message;
  } finally {
    S.navigation = false;
    controls.forEach(control => { control.disabled = false; });
    if (batch && dialog.open) updateBatchDeleteCount();
    else if (deleting && dialog.open) $('#session-confirm').textContent = '永久删除';
    if (deletedCurrent) startDraft('home');
    else renderSessions();
    setSendState();
  }
}

function threadMarkdown() {
  return $$('#thread .row').map(row => {
    const user = row.classList.contains('user');
    const text = row.dataset.source || (user ? row.querySelector('.bubble')?.innerText : row.querySelector('.md')?.innerText);
    return text ? `## ${user ? '用户' : 'WorkBuddy'}\n\n${text}` : '';
  }).filter(Boolean).join('\n\n');
}

function copyThread() {
  const body = threadMarkdown();
  if (body) copyText(body, '已复制会话');
  else toast('还没有对话内容');
}

async function exportThread(session = sessionById(S.sessionId)) {
  if (!session) { toast('请先打开会话'); return; }
  try {
    let body = session.id === S.sessionId ? threadMarkdown() : '';
    if (!body) {
      const history = await fetchSessionHistory(session);
      body = history.flatMap(request => [
        request.userInput && `## 用户\n\n${request.userInput}`,
        request.finalReply && `## WorkBuddy\n\n${request.finalReply}`,
      ]).filter(Boolean).join('\n\n');
    }
    if (!body) { toast('还没有对话内容'); return; }
    const text = `# ${session.title}\n\n${body}\n`;
    if (nativeCall('export|' + text)) return;
    const anchor = document.createElement('a');
    anchor.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    anchor.download = 'WB Rune 会话.md';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 2000);
  } catch (error) { toast('导出失败：' + error.message); }
}

let filesDirectory;
let filesEntries = [];
let filesRequest = 0;
let previewRequest = 0;

async function toggleFiles(force, path = S.cwd) {
  const pane = $('#file-pane');
  const showing = typeof force === 'boolean' ? force : pane.hidden;
  if (!showing && !pane.hidden) rememberClosed({ kind: 'files', cwd: S.cwd, path: filesDirectory });
  pane.hidden = !showing;
  $('#files-btn').setAttribute('aria-expanded', String(showing));
  if (showing) await loadFiles(path || S.cwd);
  else {
    ++filesRequest;
    ++previewRequest;
    $('#files-btn').focus();
  }
}

async function loadFiles(path) {
  const request = ++filesRequest;
  ++previewRequest;
  filesDirectory = path;
  filesEntries = [];
  $('#file-preview').hidden = true;
  $('#files-path').textContent = relPath(path) || baseName(S.cwd);
  $('#files-path').title = path;
  $('#files-up').disabled = path === S.cwd;
  $('#files-query').value = '';
  $('#files-list').textContent = '正在读取…';
  try {
    const entries = await listAll(path);
    if (request !== filesRequest) return;
    filesEntries = entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    renderFilesPane();
  } catch (error) {
    if (request === filesRequest) $('#files-list').textContent = '读取失败：' + error.message;
  }
}

function renderFilesPane() {
  const box = $('#files-list');
  const query = $('#files-query').value.trim().toLowerCase();
  box.replaceChildren();
  for (const entry of filesEntries.filter(item => item.name.toLowerCase().includes(query))) {
    const dir = entry.type === 'directory';
    box.append(elementButton('file-row', (dir ? '▸  ' : '·  ') + entry.name,
      () => dir ? loadFiles(entry.path) : previewFile(entry), entry.path));
  }
  if (!box.children.length) box.textContent = query ? '没有匹配的文件' : '目录为空';
}

async function previewFile(entry) {
  const request = ++previewRequest;
  const section = $('#file-preview');
  section.hidden = false;
  const head = document.createElement('header');
  const title = document.createElement('span');
  title.textContent = entry.name;
  const attach = elementButton('btn-ghost', '引用', () => addReference(entry));
  const close = elementButton('icon-btn', '×', () => { ++previewRequest; section.hidden = true; }, '关闭预览');
  head.append(title, attach, close);
  const pre = document.createElement('pre');
  section.replaceChildren(head, pre);
  if (entry.size > 200000 || !TEXT_EXT.test(entry.name) && !/^(README|LICENSE|Makefile|Dockerfile)(\.|$)/i.test(entry.name)) {
    pre.textContent = '此文件可以引用。文本预览限 200 KB。';
    return;
  }
  pre.textContent = '正在读取…';
  try {
    const response = await fetch(API + '/files/download?' + new URLSearchParams({ path: entry.path }), { signal: AbortSignal.timeout(10000) });
    if (!response.ok || !response.body) throw new Error('HTTP ' + response.status);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let length = 0;
    let text = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (request !== previewRequest) return;
        if (length > 200000) { pre.textContent = '文件超过 200 KB，可直接引用。'; return; }
        text += decoder.decode(value, { stream: true });
      }
      if (request === previewRequest) pre.textContent = text + decoder.decode() || '空文件';
    } finally { reader.cancel().catch(() => {}); }
  } catch (error) {
    if (request === previewRequest) pre.textContent = '预览失败：' + error.message;
  }
}

function addReference(entry) {
  if (S.navigation || S.creating || S.restoringDraft) { toast('请等当前操作完成'); return; }
  if (S.attachments.some(item => item.path === entry.path)) { toast('该文件已引用'); return; }
  S.attachments.push({ name: relPath(entry.path), kind: 'reference', path: entry.path });
  renderAttachments();
  saveDraft(true);
  setSendState();
  $('#input').focus();
}

function openTerminal() {
  if (!nativeCall('terminal|' + S.cwd)) toast('请在 macOS 应用中打开终端');
}

function revealWorkspace(path = S.cwd) {
  if (!nativeCall('finder|' + path)) copyText(path, '已复制目录路径');
}

const COMMANDS = [
  { id: 'commands', label: '打开命令面板', keys: ['⌘K', '⇧⌘P'], run: () => openSwitcher(), overlay: true, palette: false },
  { id: 'home', label: '返回主页', run: () => startDraft('home') },
  { id: 'new', label: '新建会话', keys: ['⌘N', '⌘T'], run: newSession },
  { id: 'open', label: '搜索会话', keys: ['⇧⌘F'], run: () => openSwitcher('sessions'), overlay: true },
  { id: 'dir', label: '切换工作目录', keys: ['⇧⌘O'], run: () => {
    if (!nativeCall('folder')) {
      openCwdPop('project', document.body.classList.contains('collapsed') ? $('#proj-btn') : $('#new-project'));
    }
  } },
  { id: 'model', label: '选择模型', keys: ['⌥⌘M'], when: () => !$('#model-btn').disabled, run: () => $('#model-btn').click() },
  { id: 'mode', label: '选择权限模式', when: () => !$('#mode-btn').disabled, run: openModePop },
  { id: 'think', label: '选择思考能力', when: () => !$('#think-btn').disabled, run: openThinkPop },
  { id: 'attach', label: '添加附件', when: () => !$('#attach-btn').disabled, run: () => $('#attach-btn').click() },
  { id: 'file', label: '在项目中查找文件', keys: ['⌘P'], run: () => openSwitcher('files'), overlay: true },
  { id: 'files', label: '切换项目文件面板', keys: ['⇧⌘E'], run: () => toggleFiles() },
  { id: 'terminal', label: '在系统终端中打开项目', when: () => hasNativeHost(), run: openTerminal },
  { id: 'finder', label: '在访达打开项目', when: () => hasNativeHost(), run: () => revealWorkspace() },
  { id: 'sidebar', label: '切换侧边栏', keys: ['⌘B', '⇧⌘B'], run: toggleSidebar },
  { id: 'title', label: '重命名会话', when: () => !!sessionById(S.sessionId) && !S.busy, run: () => openSessionDialog(sessionById(S.sessionId), 'rename') },
  { id: 'close', label: '关闭当前会话标签', keys: ['⌥⌘W'], when: () => S.tabs.includes(S.sessionId), run: () => closeTab(S.sessionId) },
  { id: 'reopen', label: '恢复上次关闭的标签', keys: ['⇧⌘T'], run: reopenTab },
  { id: 'previous', label: '上一个会话标签', keys: ['⌥⌘←'], when: () => !!S.tabs.length, run: () => cycleTabs(-1) },
  { id: 'next', label: '下一个会话标签', keys: ['⌥⌘→'], when: () => !!S.tabs.length, run: () => cycleTabs(1) },
  { id: 'jump', label: '在当前会话中搜索消息', keys: ['⌥⌘G', '⌘F'], when: () => !!$('#thread .row'), run: () => openSwitcher('messages'), overlay: true },
  { id: 'copy', label: '复制会话 Markdown', when: () => !!$('#thread .row'), run: copyThread },
  { id: 'export', label: '导出会话 Markdown', when: () => !!sessionById(S.sessionId), run: () => exportThread() },
  { id: 'focus', label: '聚焦输入框', keys: ['⌥⌘L', '⌃L'], run: () => $('#input').focus() },
  { id: 'stop', label: '停止生成', keys: ['⌃G'], when: () => S.busy, run: cancelPrompt },
  { id: 'theme', label: '选择界面外观', run: openThemeMenu },
  { id: 'reconnect', label: '重新连接 CodeBuddy', run: () => reconnect() },
  { id: 'browser', label: '在默认浏览器打开', keys: ['⌘O'], nativeOnly: true, run: () => $('#open-web').click() },
  { id: 'inspector', label: '打开开发者工具', keys: ['⌥⌘I'], nativeOnly: true, when: () => hasNativeHost(), run: () => nativeCall('inspector') },
  { id: 'help', label: '查看快捷键', keys: ['⌘/'], run: () => openSwitcher('help'), overlay: true },
];

const NATIVE_KEYS = [
  ['关闭面板、会话标签或窗口', '⌘W'], ['重新加载', '⌘R'], ['显示或隐藏地址栏', '⌘L'],
  ['放大', '⌘+'], ['缩小', '⌘−'], ['实际大小', '⌘0'],
  ['撤销', '⌘Z'], ['重做', '⇧⌘Z'], ['剪切', '⌘X'], ['复制', '⌘C'], ['粘贴', '⌘V'], ['全选', '⌘A'],
  ['最小化窗口', '⌘M'], ['隐藏窗口', '⌘H'], ['退出 WB Rune', '⌘Q'],
];

function availableCommand(command) {
  return command && (!command.when || command.when());
}

function runCommand(id) {
  const command = COMMANDS.find(item => item.id === id);
  if (!availableCommand(command) || $('#session-dialog').open || $('#switcher').open && !command.overlay) return false;
  command.run();
  return true;
}

function shortcutFor(event) {
  const keys = { ArrowLeft: '←', ArrowRight: '→', Slash: '/' };
  const letter = /^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : (keys[event.code] || keys[event.key] || event.key.toUpperCase());
  return (event.ctrlKey ? '⌃' : '') + (event.altKey ? '⌥' : '') + (event.shiftKey ? '⇧' : '') + (event.metaKey ? '⌘' : '') + letter;
}

function closeActiveSurface() {
  if ($('#session-dialog').open) {
    if (!S.navigation) $('#session-dialog').close();
  } else if ($('#switcher').open) $('#switcher').close();
  else if ($('.pop.open')) closePops(true);
  else if (!$('#file-pane').hidden) toggleFiles(false);
  else if (S.tabs.includes(S.sessionId)) closeTab(S.sessionId);
  else return false;
  return true;
}

let switcherKind = 'commands';
let switcherIndex = 0;
let switcherItems = [];
let quickFiles;
let quickFilesError = '';
let quickFilesRequest = 0;

async function loadSwitcherFiles() {
  const request = ++quickFilesRequest;
  const cwd = S.cwd;
  quickFiles = null;
  quickFilesError = '';
  renderSwitcher();
  try {
    const entries = await listAll(cwd, 3);
    if (request !== quickFilesRequest || cwd !== S.cwd) return;
    quickFiles = entries;
  } catch (error) {
    if (request !== quickFilesRequest) return;
    quickFiles = [];
    quickFilesError = '读取项目文件失败：' + error.message;
  }
  if ($('#switcher').open && switcherKind === 'files') renderSwitcher();
}

function openQuickFile(entry) {
  toggleFiles(true, entry.type === 'directory' ? entry.path : parentPath(entry.path)).then(() => {
    if (entry.type !== 'directory' && !$('#file-pane').hidden) previewFile(entry);
  });
}
function openSwitcher(kind = 'commands') {
  closePops();
  const dialog = $('#switcher');
  switcherKind = kind;
  const labels = { files: ['查找项目文件', '按文件名或路径搜索…'], commands: ['命令面板', '搜索操作或快捷键…'], sessions: ['搜索会话', '搜索标题、路径或 ID…'],
    messages: ['跳转到消息', '搜索这段会话的消息…'], help: ['快捷键', '搜索操作或按键…'] };
  const [title, placeholder] = labels[kind];
  $('#switcher-title').textContent = title;
  const query = $('#switcher-query');
  query.placeholder = placeholder;
  query.setAttribute('aria-label', title);
  query.value = '';
  if (!dialog.open) dialog.showModal();
  if (kind === 'files') loadSwitcherFiles();
  else renderSwitcher();
  query.focus();
}

function renderSwitcher() {
  const query = $('#switcher-query').value.trim().toLowerCase();
  if (switcherKind === 'files') {
    const terms = query.split(/\s+/);
    switcherItems = (quickFiles || []).filter(entry => terms.every(term => relPath(entry.path).toLowerCase().includes(term)))
      .map(entry => ({ label: entry.name, detail: relPath(entry.path), run: () => openQuickFile(entry) }));
  } else if (switcherKind === 'sessions') {
    switcherItems = S.sessions.filter(item => sessionMatches(item, query)).sort(compareSessions).map(item => ({
      label: item.title, detail: item.cwd, run: () => openSession(item.id),
    }));
  } else if (switcherKind === 'messages') {
    switcherItems = $$('#thread .row').map(row => ({
      label: (row.dataset.source || row.innerText).trim().replace(/\s+/g, ' '),
      detail: row.classList.contains('user') ? '用户' : 'WorkBuddy', run: () => {
        row.scrollIntoView({ block: 'center' });
        row.animate([{ background: 'var(--accent-dim)' }, { background: 'transparent' }], { duration: 900 });
      },
    })).filter(item => item.label.toLowerCase().includes(query));
  } else {
    const commands = switcherKind === 'help'
      ? [...COMMANDS.filter(item => item.keys && (!item.nativeOnly || hasNativeHost())),
        ...[[ '发送消息', '↩' ], ['输入换行', '⇧↩'], ['关闭弹层或停止生成', 'Esc'],
          ...(hasNativeHost() ? NATIVE_KEYS : [])].map(([label, key]) => ({ label, keys: [key] }))]
      : COMMANDS.filter(item => item.palette !== false && availableCommand(item));
    const needle = query.replace(/\s+/g, '');
    switcherItems = commands.filter(item => [item.label, item.id, ...(item.keys || [])]
      .some(value => value?.toLowerCase().replace(/\s+/g, '').includes(needle)));

  }
  switcherItems = switcherItems.slice(0, 150);
  switcherIndex = 0;
  const list = $('#switcher-list');
  list.replaceChildren();
  for (const [index, item] of switcherItems.entries()) {
    const button = elementButton('switch-row', '', () => chooseSwitcher(index));
    if (switcherKind === 'help' && (!item.run || !availableCommand(item))) button.setAttribute('aria-disabled', 'true');
    button.innerHTML = `<span>${esc(item.label)}${item.detail ? `<small>${esc(item.detail)}</small>` : ''}</span>${item.keys?.length ? `<kbd>${esc(item.keys.join(' · '))}</kbd>` : ''}`;
    list.append(button);
  }
  if (!list.children.length) list.textContent = switcherKind === 'files' && (!quickFiles || quickFilesError)
    ? quickFilesError || '正在读取项目文件…' : '没有匹配项';
  paintSwitcher();
}

function paintSwitcher() {
  const rows = $$('#switcher-list .switch-row');
  rows.forEach((row, index) => row.classList.toggle('selected', index === switcherIndex));
  rows[switcherIndex]?.scrollIntoView({ block: 'nearest' });
}

function chooseSwitcher(index = switcherIndex) {
  const item = switcherItems[index];
  if (!item?.run || !availableCommand(item)) return;
  $('#switcher').close();
  item.run();
}
