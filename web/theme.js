/* ───────── theme ─────────
   Three states: follow the system, light, dark. The page owns the CSS
   variables; the shell owns the native window chrome and persists the
   choice so both sides agree on the next launch. */
const THEME_MODES = ['system', 'light', 'dark'];
const THEME_LABEL = { system: '跟随系统', light: '浅色', dark: '深色' };
let THEME_MODE = 'system';

function systemIsDark() {
  try { return window.matchMedia('(prefers-color-scheme: dark)').matches; }
  catch (_) { return false; }
}
function resolveTheme(mode) {
  return (mode === 'light' || mode === 'dark') ? mode : (systemIsDark() ? 'dark' : 'light');
}
function themeIcon(mode) {
  const wrap = inner => '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor"'
    + ' stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  if (mode === 'light') {
    return wrap('<circle cx="8" cy="8" r="3.1"/><path d="M8 1.7v1.5M8 12.8v1.5M1.7 8h1.5M12.8 8h1.5'
      + 'M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/>');
  }
  if (mode === 'dark') {
    return wrap('<path d="M13.1 9.7A5.6 5.6 0 0 1 6.3 2.9a5.7 5.7 0 1 0 6.8 6.8Z"/>');
  }
  return wrap('<circle cx="8" cy="8" r="5.4"/><path d="M8 2.6a5.4 5.4 0 0 1 0 10.8Z" fill="currentColor" stroke="none"/>');
}
function applyTheme(mode, notify) {
  THEME_MODE = THEME_MODES.includes(mode) ? mode : 'system';
  const resolved = resolveTheme(THEME_MODE);
  document.documentElement.setAttribute('data-theme', resolved);
  const btn = $('#theme-btn');
  if (btn) {
    btn.innerHTML = themeIcon(THEME_MODE);
    btn.title = '外观：' + THEME_LABEL[THEME_MODE] + '（点击选择）';
  }
  try { localStorage.setItem('wb.theme', THEME_MODE); } catch (_) {}
  if (notify) notifyTheme(THEME_MODE);
}
function notifyTheme(mode) {
  nativeCall('theme|' + mode);
}
function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('wb.theme'); } catch (_) {}
  applyTheme(settingMeta('theme', saved || 'system'), false);
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => { if (THEME_MODE === 'system') applyTheme('system', false); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  } catch (_) {}
}

