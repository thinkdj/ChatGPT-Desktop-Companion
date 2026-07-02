'use strict';

const {
  app,
  BaseWindow,
  Menu,
  WebContentsView,
  globalShortcut,
  ipcMain,
  screen,
  shell,
} = require('electron');
const path = require('path');

const providers = require('./src/lib/providers');
const { loadJson, saveJsonAtomic } = require('./src/lib/store');
const { defaults, normalize, migrateV1 } = require('./src/lib/config');
const layout = require('./src/lib/layout');
const { resolveAction } = require('./src/lib/keymap');
const zoom = require('./src/lib/zoom');
const { createViewManager } = require('./src/app/views');
const { createTray } = require('./src/app/tray');

let win = null;
let stripView = null;
let viewManager = null;
let trayHandle = null;
let config = defaults();
let configPath = null;
let quitting = false;
let boundsSaveTimer = null;
let blurHandler = null;
let hotkeyRegistered = false;
let hiddenByBlurAt = 0;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function activeProvider() {
  return providers.byId(config.activeProvider, config.customProviders);
}

function enabledProviders() {
  return config.enabledProviders
    .map((id) => providers.byId(id, config.customProviders))
    .filter(Boolean);
}

// Persist only the keys an action actually changed, merged over whatever is
// on disk. Writing the whole normalized config would silently destroy fields
// the user just hand edited but has not reloaded yet. When the file is
// missing or unparseable there is nothing on disk worth preserving, so fall
// back to the full in memory config instead of shrinking the file to the
// patch keys alone.
function persist(patch) {
  try {
    const onDisk = loadJson(configPath);
    const base = Object.keys(onDisk).length === 0 ? config : onDisk;
    saveJsonAtomic(configPath, { ...base, ...patch });
  } catch (err) {
    console.error('failed to save config:', err);
  }
}

function loadConfigFromDisk() {
  const raw = loadJson(configPath);
  const { data, migrated, issues: migrationIssues } = migrateV1(raw);
  const { config: normalized, issues } = normalize(data);
  for (const issue of [...migrationIssues, ...issues]) {
    console.warn(`config: ${issue.field}: ${issue.reason}`);
  }
  config = normalized;
  if (migrated) {
    try {
      saveJsonAtomic(configPath, data);
    } catch (err) {
      console.error('failed to save migrated config:', err);
    }
  }
}

// ---------------------------------------------------------------------------
// UI state
// ---------------------------------------------------------------------------

// setLoginItemSettings is unreliable on Linux, so the tray item is hidden
// there (null means hide in the template).
function supportsLoginItem() {
  return process.platform === 'darwin' || process.platform === 'win32';
}

function trayState() {
  return {
    tooltip: `ChatGPT Desktop Companion: ${activeProvider()?.name ?? ''}`,
    providers: providers.allProviders(config.customProviders).map((p) => ({
      id: p.id,
      name: p.name,
      enabled: config.enabledProviders.includes(p.id),
      active: p.id === config.activeProvider,
    })),
    alwaysOnTop: config.alwaysOnTop,
    startAtLogin: supportsLoginItem() ? app.getLoginItemSettings().openAtLogin : null,
    hotkey: { accelerator: config.hotkey, registered: hotkeyRegistered },
  };
}

// Fail soft: a hotkey collision must never break the app. The tray shows a
// disabled explanatory item instead.
function registerHotkey() {
  globalShortcut.unregisterAll();
  hotkeyRegistered = false;
  try {
    hotkeyRegistered = globalShortcut.register(config.hotkey, () => dispatch('toggle-window'));
  } catch {
    hotkeyRegistered = false;
  }
  if (!hotkeyRegistered) {
    console.warn(`could not register global hotkey: ${config.hotkey}`);
  }
}

function refreshUi() {
  if (trayHandle) trayHandle.refresh();
  pushStripState();
}

function pushStripState() {
  if (!stripView) return;
  stripView.webContents.send('strip:state', {
    providers: enabledProviders().map(({ id, name }) => ({ id, name })),
    activeId: config.activeProvider,
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function toggleWindow() {
  if (!win) return;
  if (win.isMinimized()) {
    win.restore();
    win.show();
    viewManager.activeWebContents()?.focus();
    return;
  }
  if (win.isVisible()) {
    win.hide();
    return;
  }
  // With hideOnBlur on, clicking the tray icon blurs and hides the window
  // before the tray click arrives; treat that click as the hide it caused
  // instead of instantly showing the window again.
  if (Date.now() - hiddenByBlurAt < 300) return;
  win.show();
  viewManager.activeWebContents()?.focus();
}

function switchProvider(id) {
  const provider = providers.byId(id, config.customProviders);
  if (!provider || !config.enabledProviders.includes(id)) return;
  config.activeProvider = id;
  viewManager.show(provider);
  persist({ activeProvider: id });
  refreshUi();
}

function toggleProvider(id) {
  const enabled = config.enabledProviders;
  if (enabled.includes(id)) {
    if (enabled.length === 1) return;
    config.enabledProviders = enabled.filter((e) => e !== id);
    viewManager.destroy(id);
    persist({ enabledProviders: config.enabledProviders });
    if (config.activeProvider === id) {
      switchProvider(config.enabledProviders[0]);
    } else {
      refreshUi();
    }
  } else {
    if (!providers.byId(id, config.customProviders)) return;
    config.enabledProviders = [...enabled, id];
    persist({ enabledProviders: config.enabledProviders });
    refreshUi();
  }
}

function cycleProvider(direction) {
  const enabled = config.enabledProviders;
  const index = enabled.indexOf(config.activeProvider);
  const next = (index + direction + enabled.length) % enabled.length;
  switchProvider(enabled[next]);
}

function dock(side) {
  if (!win) return;
  const { workArea } = screen.getDisplayMatching(win.getBounds());
  win.setBounds(layout.dockBounds(workArea, side, config.dockWidthFraction));
}

function toggleAlwaysOnTop() {
  config.alwaysOnTop = !config.alwaysOnTop;
  win.setAlwaysOnTop(config.alwaysOnTop);
  persist({ alwaysOnTop: config.alwaysOnTop });
  refreshUi();
}

function applyZoom(kind) {
  const wc = viewManager.activeWebContents();
  if (!wc) return;
  if (kind === 'reset') {
    wc.setZoomLevel(0);
  } else {
    const level = wc.getZoomLevel();
    wc.setZoomLevel(kind === 'in' ? zoom.zoomIn(level) : zoom.zoomOut(level));
  }
}

function reloadConfig() {
  loadConfigFromDisk();
  win.setAlwaysOnTop(config.alwaysOnTop);
  applyHideOnBlur();
  registerHotkey();
  // Reconcile from the cached views, not the new provider list: a cached view
  // may belong to a provider that was disabled, removed, or given a new url.
  for (const id of viewManager.cachedIds()) {
    const next = providers.byId(id, config.customProviders);
    const cached = viewManager.cachedProvider(id);
    if (!next || !config.enabledProviders.includes(id) || next.url !== cached.url) {
      viewManager.destroy(id);
    }
  }
  switchProvider(config.activeProvider);
}

function dispatch(action) {
  if (action.startsWith('switch-provider:')) {
    return switchProvider(action.slice('switch-provider:'.length));
  }
  if (action.startsWith('toggle-provider:')) {
    return toggleProvider(action.slice('toggle-provider:'.length));
  }
  if (action.startsWith('switch:')) {
    const id = config.enabledProviders[Number(action.slice('switch:'.length)) - 1];
    if (id) switchProvider(id);
    return undefined;
  }
  switch (action) {
    case 'toggle-window':
      return toggleWindow();
    case 'cycle:next':
      return cycleProvider(1);
    case 'cycle:prev':
      return cycleProvider(-1);
    case 'dock:left':
      return dock('left');
    case 'dock:right':
      return dock('right');
    case 'toggle-always-on-top':
      return toggleAlwaysOnTop();
    case 'toggle-start-at-login': {
      if (!supportsLoginItem()) return undefined;
      const current = app.getLoginItemSettings().openAtLogin;
      app.setLoginItemSettings({ openAtLogin: !current });
      refreshUi();
      return undefined;
    }
    case 'zoom:in':
      return applyZoom('in');
    case 'zoom:out':
      return applyZoom('out');
    case 'zoom:reset':
      return applyZoom('reset');
    case 'reload':
    case 'reload-page':
      return viewManager.activeWebContents()?.reload();
    case 'open-in-browser': {
      const wc = viewManager.activeWebContents();
      if (wc) shell.openExternal(wc.getURL());
      return undefined;
    }
    case 'edit-config':
      // Seed the file with the current config only when it does not exist
      // yet; an existing file may hold edits that must not be overwritten.
      if (Object.keys(loadJson(configPath)).length === 0) persist({ ...config });
      shell.openPath(configPath);
      return undefined;
    case 'reload-config':
      return reloadConfig();
    case 'quit':
      quitting = true;
      app.quit();
      return undefined;
    default:
      return undefined;
  }
}

function onViewInput(event, input) {
  const action = resolveAction(
    {
      type: input.type,
      key: input.key,
      code: input.code,
      control: input.control,
      meta: input.meta,
      shift: input.shift,
      alt: input.alt,
    },
    process.platform,
    config.enabledProviders.length,
  );
  if (action !== 'noop') {
    event.preventDefault();
    dispatch(action);
  }
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function scheduleBoundsSave() {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(saveBoundsNow, 500);
}

function saveBoundsNow() {
  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
  }
  if (!win || win.isDestroyed()) return;
  config.windowBounds = win.getBounds();
  persist({ windowBounds: config.windowBounds });
}

function applyHideOnBlur() {
  if (blurHandler) {
    win.removeListener('blur', blurHandler);
    blurHandler = null;
  }
  if (config.hideOnBlur) {
    blurHandler = () => {
      // A blur that trails a programmatic hide (hotkey, tray) must not stamp
      // the guard window, or the next toggle within 300ms would be dropped.
      if (!win.isVisible()) return;
      hiddenByBlurAt = Date.now();
      win.hide();
    };
    win.on('blur', blurHandler);
  }
}

// The strip is the only chrome: a drag handle with the provider tabs on it.
// It exists because a frameless window filled by remote content has no drag
// surface at all; requests to grow it should be declined.
function createStrip() {
  stripView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'chrome', 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.contentView.addChildView(stripView);
  layoutStrip();
  // The strip must never leave its local file or open windows; its preload
  // exposes the ipc bridge, so any navigation would hand it to a remote page.
  stripView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  stripView.webContents.on('will-navigate', (event) => event.preventDefault());
  stripView.webContents.on('did-finish-load', pushStripState);
  stripView.webContents.loadFile(path.join(__dirname, 'chrome', 'strip.html'));
}

function layoutStrip() {
  if (!stripView) return;
  const { width, height } = win.getContentBounds();
  stripView.setBounds(layout.splitBounds({ width, height }).strip);
}

function installAppMenu() {
  const template = [];
  if (process.platform === 'darwin') template.push({ role: 'appMenu' });
  template.push({ role: 'editMenu' });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const workAreas = screen.getAllDisplays().map((d) => d.workArea);
  const restored = layout.clampToDisplay(config.windowBounds, workAreas);
  const bounds =
    restored ??
    layout.dockBounds(screen.getPrimaryDisplay().workArea, 'right', config.dockWidthFraction);

  win = new BaseWindow({
    ...bounds,
    minWidth: layout.MIN_WIDTH,
    minHeight: layout.MIN_HEIGHT,
    frame: false,
    alwaysOnTop: config.alwaysOnTop,
    title: 'ChatGPT Desktop Companion',
    icon: path.join(__dirname, 'assets', 'chatGPT_logo.png'),
  });

  createStrip();

  viewManager = createViewManager({
    win,
    appName: app.getName(),
    stripHeight: layout.STRIP_HEIGHT,
    onInput: onViewInput,
  });

  win.on('resize', () => {
    layoutStrip();
    viewManager.layout();
    scheduleBoundsSave();
  });
  win.on('move', scheduleBoundsSave);
  win.on('close', (event) => {
    saveBoundsNow();
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  applyHideOnBlur();

  viewManager.show(activeProvider());
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  ipcMain.on('strip:switch-provider', (event, id) => {
    if (stripView && event.sender === stripView.webContents && typeof id === 'string') {
      switchProvider(id);
    }
  });

  app.whenReady().then(() => {
    configPath = path.join(app.getPath('userData'), 'config.json');
    loadConfigFromDisk();
    installAppMenu();
    createWindow();
    registerHotkey();
    trayHandle = createTray(
      path.join(__dirname, 'assets', 'chatGPT_logo.png'),
      trayState,
      dispatch,
    );
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
  });
}
