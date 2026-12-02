async function reconnect() {
  if (!canNavigate()) return;
  const button = $('#reconnect-btn');
  button.disabled = true;
  try {
    const active = S.sessionId;
    S.navigation = true;
    setSendState();
    const connected = await connect();
    if (connected) await refreshSessions();
    S.navigation = false;
    if (connected && active && sessionById(active)) await openSession(active, { reload: true });
  } finally {
    S.navigation = false;
    button.disabled = false;
    setSendState();
  }
}

function boot(savedView) {
  const previousThought = localStorage.getItem('wb.thought');
  if (previousThought && S.currentModel) {
    if (!Object.hasOwn(S.draftThought, S.currentModel)) {
      Object.defineProperty(S.draftThought, S.currentModel, { value: previousThought, enumerable: true, configurable: true });
      persist('wb.thoughtByModel', S.draftThought);
    }
    localStorage.removeItem('wb.thought');
  }
  initTheme();
  loadSessionsLocal();
  if (savedView.name === 'draft') S.view = 'draft';
  setSidebar(localStorage.getItem('wb.collapsed') === '1');
  $('#spent').textContent = '本地记录 ' + S.spent.toFixed(2);
  $('#spent').title = '此应用记录的回合积分消耗';
  renderSessions();
  renderOptions();
  renderModelPill();
  syncEmptyState();
  restoreDraft();

  window.wbRune = {
    setTheme: mode => applyTheme(mode, false),
    newSession,
    toggleSidebar,
    runCommand,
    closeActiveSurface,
    setCwd(path, mode) {
      if (mode === 'project') addProject(path);
      else if (path !== S.cwd) startDraft('draft', path);
    },
  };
  const input = $('#input');
  input.addEventListener('input', () => {
    if (!input.matches(':read-only')) saveDraft();
    resizeInput();
    setSendState();
    if (input === document.activeElement) paletteOnInput();
  });
  input.onfocus = () => $('#box').classList.add('focus');
  input.onblur = () => $('#box').classList.remove('focus');
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    const key = event.key;
    if (PAL.token) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (!PAL.items.length) return;
        event.preventDefault();
        PAL.index = (PAL.index + (key === 'ArrowDown' ? 1 : PAL.items.length - 1)) % PAL.items.length;
        paintPalette();
        return;
      }
      if ((key === 'Enter' && !event.shiftKey || key === 'Tab' && !event.shiftKey) && PAL.items.length) {
        event.preventDefault();
        acceptPalette();
        return;
      }
    }
    if (key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!PAL.token || PAL.token.kind === 'command') send();
    }
  };
  $('#send').onclick = () => S.busy ? cancelPrompt() : send();
  $('#attach-btn').onclick = () => $('#file-input').click();
  $('#file-input').onchange = event => {
    addFiles([...event.target.files]);
    event.target.value = '';
  };
  input.addEventListener('paste', event => {
    const files = [...(event.clipboardData?.files || [])];
    if (files.length) { event.preventDefault(); addFiles(files); }
  });
  const box = $('#box');
  box.ondragover = event => { event.preventDefault(); box.classList.add('drag'); };
  box.ondragleave = event => { if (!box.contains(event.relatedTarget)) box.classList.remove('drag'); };
  box.ondrop = event => {
    event.preventDefault();
    box.classList.remove('drag');
    addFiles([...event.dataTransfer.files]);
  };
  for (const name of ['dragover', 'drop']) {
    window.addEventListener(name, event => {
      if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault();
    });
  }

  $('#brand-home').onclick = $('#new-chat').onclick = () => startDraft('home');
  $('#new-chat-2').onclick = newSession;
  $('#collapse-btn').onclick = toggleSidebar;
  $('#open-web').onclick = () => { if (!nativeCall('browser')) window.open(location.origin, '_blank', 'noopener'); };
  $('#theme-btn').onclick = openThemeMenu;
  $('#command-btn').onclick = () => runCommand('commands');
  $('#help-btn').onclick = () => runCommand('help');
  $('#search-sess').onclick = () => toggleSessionSearch();
  const sessionQuery = $('#sess-q');
  sessionQuery.oninput = () => {
    S.sessQuery = sessionQuery.value;
    $('#sess-search').classList.toggle('filled', !!S.sessQuery);
    renderSessions();
  };
  sessionQuery.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.stopPropagation(); toggleSessionSearch(false); $('#search-sess').focus(); }
    if (event.key === 'Enter') $('#sessions .sess .txt')?.click();
    if (event.key === 'ArrowDown') { event.preventDefault(); $('#sessions .sess .txt')?.focus(); }
  };
  $('#sessions').addEventListener('keydown', event => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const row = event.target.matches('.sess .txt');
    if (!row || !['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(event.key)) return;
    if (event.key === 'Escape' && !$('#sess-search').hidden) {
      event.stopPropagation();
      toggleSessionSearch(false);
      $('#search-sess').focus();
      return;
    }
    if (event.key === 'Escape') return;
    const rows = $$('#sessions .sess .txt');
    const index = rows.indexOf(event.target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : index + (event.key === 'ArrowDown' ? 1 : -1);
    event.preventDefault();
    (rows[next] || (next < 0 && !$('#sess-search').hidden ? $('#sess-q') : rows[index]))?.focus();
  });
  $('#sess-q-clear').onclick = () => {
    sessionQuery.value = '';
    sessionQuery.dispatchEvent(new Event('input'));
    sessionQuery.focus();
  };
  $('#session-actions').onclick = event => openSessionMenu(sessionById(S.sessionId), event.currentTarget);
  $('#delete-sessions').onclick = openBatchDelete;
  $('#session-form').onsubmit = submitSessionAction;
  $('#session-cancel').onclick = () => $('#session-dialog').close();
  $('#session-dialog').oncancel = event => { if (S.navigation) event.preventDefault(); };
  $('#session-dialog').onclose = () => { sessionAction = null; };
  $('#login-btn').onclick = startLogin;
  $('#reconnect-btn').onclick = reconnect;

  $('#model-btn').onclick = () => {
    const pop = $('#model-pop');
    if (pop.classList.contains('open')) { closePops(true); return; }
    $('#model-filter').value = '';
    openPop(pop, $('#model-btn'));
    renderModelList();
    $('#model-filter').focus();
  };
  $('#model-filter').oninput = event => renderModelList(event.target.value);
  $('#model-filter').onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') $('#model-list .mi')?.click();
    if (event.key === 'ArrowDown') { event.preventDefault(); $('#model-list .mi')?.focus(); }
  };
  $('#mode-btn').onclick = openModePop;
  $('#think-btn').onclick = openThinkPop;
  for (const [id, mode] of [['proj-btn', 'cwd'], ['new-project', 'project']]) {
    $('#' + id).onclick = event => openCwdPop(mode, event.currentTarget);
  }
  $('#cwd-up').onclick = () => { cwdDraft = parentPath(cwdDraft); renderCwd(); };
  $('#cwd-home').onclick = () => { cwdDraft = HOME; renderCwd(); };
  $('#cwd-native').onclick = () => {
    const mode = cwdMode;
    const path = cwdDraft;
    closePops(true);
    nativeCall('folder|' + mode + '|' + path);
  };
  $('#cwd-pick').onclick = () => {
    const path = cwdDraft;
    closePops();
    if (cwdMode === 'project') addProject(path);
    else if (path !== S.cwd) startDraft('draft', path);
  };

  $('#files-btn').onclick = () => toggleFiles();
  $('#files-close').onclick = () => toggleFiles(false);
  $('#files-up').onclick = () => loadFiles(parentPath(filesDirectory));
  $('#files-query').oninput = renderFilesPane;
  $('#file-reveal').onclick = () => revealWorkspace(filesDirectory);
  $('#messages').onscroll = syncScrollButton;
  $('#latest-btn').onclick = () => scrollBottom(true);
  $('#thread').addEventListener('click', event => {
    const button = event.target.closest('.copy');
    if (button) copyText(button.closest('.code').querySelector('code').textContent, '已复制代码');
    const link = event.target.closest('a[href]');
    if (link && nativeCall('open|' + link.href)) event.preventDefault();
  });

  $('#switcher-query').oninput = renderSwitcher;
  $('#switcher-close').onclick = () => $('#switcher').close();
  $('#switcher').onclick = event => {
    if (event.target === event.currentTarget) event.currentTarget.close();
  };
  $('#switcher').onkeydown = event => {
    if (event.isComposing) return;
    const key = event.key;
    if (key === 'Enter' && event.target.id === 'switcher-query') {
      event.preventDefault();
      chooseSwitcher();
    } else if (switcherItems.length && ['ArrowUp', 'ArrowDown'].includes(key)) {
      event.preventDefault();
      if (event.target.classList.contains('switch-row')) {
        switcherIndex = $$('#switcher-list .switch-row').indexOf(event.target);
      }
      switcherIndex = (switcherIndex + (key === 'ArrowDown' ? 1 : switcherItems.length - 1)) % switcherItems.length;
      paintSwitcher();
      if (event.target.classList.contains('switch-row')) $$('#switcher-list .switch-row')[switcherIndex]?.focus();
    }
  };

  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('.pop, [aria-expanded="true"]') && !(PAL.token && event.target === input)) closePops();
  });
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      const confirm = $('#session-dialog');
      const switcher = $('#switcher');
      if (confirm.open || switcher.open) {
        event.preventDefault();
        if (!confirm.open || !S.navigation) (confirm.open ? confirm : switcher).close();
        return;
      }
      if ($('.pop.open')) { event.preventDefault(); closePops(true); }
      else if (S.busy) { event.preventDefault(); cancelPrompt(); }
      return;
    }
    if (event.target.closest('.pop') && !event.metaKey && !event.ctrlKey && !event.altKey && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) && event.target.matches('button')) {
      const choices = [...event.target.closest('.pop').querySelectorAll('button:not([disabled])')];
      const index = choices.indexOf(event.target);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : choices.length - 1)) % choices.length;
      choices[next]?.focus();
      event.preventDefault();
      return;
    }
    if (!event.metaKey && !event.ctrlKey) return;
    const command = COMMANDS.find(item => !item.nativeOnly && item.keys?.includes(shortcutFor(event)));
    if (command && availableCommand(command) && !$('#session-dialog').open && (!$('#switcher').open || command.overlay)) {
      event.preventDefault();
      if (!event.repeat) runCommand(command.id);
    }
  });
  window.addEventListener('resize', () => {
    if (popAnchor && $('.pop.open')) placePop($('.pop.open'), popAnchor);
    if (PAL.token) paletteOnInput();
    syncScrollButton();
  });
  window.addEventListener('pagehide', () => {
    if (S.cid) fetch(API + '/acp', {
      method: 'DELETE', headers: { 'acp-connection-id': S.cid }, keepalive: true,
    }).catch(() => {});
  });
}

const initialView = stored('wb.view', {});
boot(initialView);
(async function initialize() {
  const version = draftVersion;
  const account = loadAccount();
  const catalog = loadCatalog();
  const ok = await connect();
  await Promise.allSettled([account, catalog]);
  const args = new URLSearchParams(location.search);
  if (!ok) {
    if (args.has('selftest')) runSelftest(args.get('panel'));
    return;
  }
  await refreshSessions();
  const query = args.get('q');
  if (!query && !args.has('selftest') && draftVersion === version && initialView.name === 'session' && sessionById(initialView.id)) {
    await openSession(initialView.id);
  }
  if (query && newSession()) {
    $('#input').value = query;
    saveDraft();
    await send();
  }
  if (args.has('selftest')) runSelftest(args.get('panel'));
})();

async function runSelftest(leavePanel) {
  const report = [];
  const check = (label, success) => report.push(`${label}: ${success}`);
  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  try {
    check('connected', S.connected);
    check('homepage', S.view === 'home');
    check('sessions', S.sessions.length);
    $('#command-btn').click();
    check('commands', $$('#switcher-list .switch-row').length);
    $('#switcher').close();
    $('#help-btn').click();
    check('shortcuts', $$('#switcher-list .switch-row').length);
    $('#switcher').close();
    toggleSessionSearch(true);
    check('searchOpen', !$('#sess-search').hidden);
    toggleSessionSearch(false);
    const collapsed = document.body.classList.contains('collapsed');
    toggleSidebar();
    check('sidebarToggle', document.body.classList.contains('collapsed') !== collapsed);
    toggleSidebar();
    $('#model-btn').click();
    check('modelItems', $$('#model-list .mi').length);
    closePops();
    $('#mode-btn').click();
    check('modeItems', $$('#mode-list .mi').length);
    closePops();
    $('#proj-btn').click();
    await wait(500);
    check('cwdItems', $$('#cwd-list .mi').length);
    closePops();
    toggleFiles(true);
    await wait(500);
    check('files', $$('#files-list .file-row').length);
    toggleFiles(false);
    check('markdown', md('## 标题\n- 项目\n\n```js\nconst a = 1;\n```').includes('class="code"'));
  } catch (error) {
    check('ERROR', error.message);
  }
  await fetch('/__wb/log', { method: 'POST', body: report.join('\n') }).catch(() => {});
  if (['model', 'mode', 'cwd'].includes(leavePanel)) $(leavePanel === 'cwd' ? '#proj-btn' : '#' + leavePanel + '-btn').click();
}
