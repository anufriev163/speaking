// Global polyfill for Blob in Node/Electron environments
if (typeof (globalThis as any).Blob === 'undefined') {
  try {
    const nodeBuf = require('node:buffer');
    if (nodeBuf.Blob) (globalThis as any).Blob = nodeBuf.Blob;
  } catch {}
  if (typeof (globalThis as any).Blob === 'undefined') {
    try {
      const buf = require('buffer');
      if (buf.Blob) (globalThis as any).Blob = buf.Blob;
    } catch {}
  }
}

import { app, BrowserWindow, globalShortcut, ipcMain, Tray, Menu, screen, nativeImage, session, clipboard, shell, dialog, systemPreferences } from 'electron';
import path from 'path';
import fs from 'fs';
import { storage } from './services/storage';
import { detectActiveContext } from './services/contextDetector';
import { injectTextUnicode, simulateCopy, rememberForegroundWindow } from './services/win32';
import { transcribeAudio } from './services/sttService';
import { checkLocalWhisperAvailable, shutdownLocalWhisper, warmupLocalWhisper } from './services/localWhisper';
import { cleanTextRules, refineTextWithLLM } from './services/llmProcessor';
import { harness } from './harness';
import { ActiveContext, AppSettings } from '../src/types';
import { initAutoUpdater } from './services/updaterService';
import { snapshotClipboard, restoreClipboard } from './services/clipboardSnapshot';
import { logError } from './services/errorLog';
import { preconnectHost } from './services/httpClient';

import net from 'net';
import os from 'os';

// Hardware and legacy compatibility switches for older PCs/GPUs
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');

// Chromium restarts a crashed GPU process itself (and falls back to software after
// repeated crashes thanks to the switch above); disableHardwareAcceleration() would be
// a no-op here because it only works before "ready". Just record it.
app.on('child-process-gone', (_event, details) => {
  if (details.type === 'GPU' && !isQuitting && details.reason !== 'clean-exit') {
    logError('GPU process gone', details.reason);
  }
});

// Keep the tray app alive instead of Electron's modal crash dialog, but never silently:
// every failure goes to <logs>/errors.log with a stack trace
process.on('uncaughtException', (err) => logError('uncaughtException', err));
process.on('unhandledRejection', (reason) => logError('unhandledRejection', reason));

let hudWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let lastActiveContext: ActiveContext | null = null;
let isQuitting = false;
let pipeServer: net.Server | null = null;
const sanitizedUser = (process.env.USERNAME || process.env.USER || 'user').replace(/[^a-zA-Z0-9_-]/g, '_');
const PIPE_NAME = process.platform === 'win32'
  ? `\\\\.\\pipe\\govori-${sanitizedUser}-pipe`
  : path.join(os.tmpdir(), `govori-${sanitizedUser}.sock`);


function resolveAppIconPath(forTray = false): string {
  const filename = process.platform === 'win32'
    ? 'assets/icon.ico'
    : (forTray ? 'assets/icon-16.png' : 'assets/icon.png');
  const candidates = [
    path.join(process.resourcesPath, filename),
    path.join(__dirname, '..', filename),
    path.join(process.cwd(), filename)
  ];
  return candidates.find(p => fs.existsSync(p)) || '';
}

function bringSettingsToFront(tab?: string) {
  if (!settingsWindow || settingsWindow.isDestroyed()) {
    createSettingsWindow(tab);
    return;
  }
  if (settingsWindow.isMinimized()) {
    settingsWindow.restore();
  }
  settingsWindow.show();
  settingsWindow.moveTop();
  settingsWindow.setAlwaysOnTop(true);
  settingsWindow.focus();
  setTimeout(() => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.setAlwaysOnTop(false);
    }
  }, 200);
  if (tab) {
    settingsWindow.webContents.send('settings:navigate', tab);
  }
}

function wakeUpApp() {
  console.log('[SingleInstance] Waking up app windows...');
  bringSettingsToFront();

  if (!hudWindow || hudWindow.isDestroyed()) {
    createHudWindow();
  }
  if (hudWindow && !hudWindow.isDestroyed()) {
    hudWindow.showInactive();
    hudWindow.setAlwaysOnTop(true, 'screen-saver');
    hudWindow.moveTop();
    hudWindow.webContents.send('hotkey:trigger', 'show');
  }
}

app.on('before-quit', () => {
  isQuitting = true;
  if (pipeServer) {
    try { pipeServer.close(); } catch {}
  }
  if (process.platform !== 'win32') {
    try { if (fs.existsSync(PIPE_NAME)) fs.unlinkSync(PIPE_NAME); } catch {}
  }
});

function notifyExistingInstanceAndExit() {
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    try { app.quit(); } catch {}
    process.exit(0);
  };

  const client = net.connect(PIPE_NAME, () => {
    try {
      client.write('wake\n', () => {
        client.end();
        setTimeout(finish, 60);
      });
    } catch {
      finish();
    }
  });

  client.on('error', finish);
  setTimeout(finish, 400);
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.log('[SingleInstance] requestSingleInstanceLock returned false. Waking up primary instance...');
  notifyExistingInstanceAndExit();
} else {
  try {
    if (process.platform !== 'win32') {
      try { if (fs.existsSync(PIPE_NAME)) fs.unlinkSync(PIPE_NAME); } catch {}
    }
    pipeServer = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg === 'wake') {
          console.log('[SingleInstance] Valid wake request received via named pipe!');
          wakeUpApp();
        }
      });
    });
    pipeServer.listen(PIPE_NAME, () => {
      console.log('[SingleInstance] Primary instance listening on', PIPE_NAME);
    });
    pipeServer.on('error', (err) => {
      console.warn('[SingleInstance] Pipe server error:', err);
    });
  } catch (err) {
    console.warn('[SingleInstance] Failed to start named pipe server:', err);
  }

  app.on('second-instance', () => {
    console.log('[SingleInstance] app.on(second-instance) fired!');
    wakeUpApp();
  });
}

const distHtml = path.join(__dirname, '../dist/index.html');
const isDev = process.env.NODE_ENV === 'development';
const VITE_DEV_URL = 'http://localhost:5173';

// `forward` (mouse moves still reach the renderer) is supported only on Windows/macOS;
// elsewhere keep the window fully interactive rather than unclickable.
const supportsClickThrough = process.platform === 'win32' || process.platform === 'darwin';

function setHudClickThrough(ignore: boolean) {
  if (!supportsClickThrough || !hudWindow || hudWindow.isDestroyed()) return;
  hudWindow.setIgnoreMouseEvents(ignore, { forward: true });
}

// Only our own bundle (file://) or the Vite dev server may load inside app windows
function isInternalUrl(url: string): boolean {
  if (url.startsWith('file:')) return true;
  try {
    return isDev && new URL(url).origin === new URL(VITE_DEV_URL).origin;
  } catch {
    return false;
  }
}

// Never hand arbitrary schemes (file:, custom protocol handlers) to the OS
function openExternalSafe(url: string) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

// API keys are only needed by the settings window; the HUD never gets them
function settingsForRenderer(sender: Electron.WebContents, settings: AppSettings): AppSettings {
  if (settingsWindow && !settingsWindow.isDestroyed() && sender === settingsWindow.webContents) {
    return settings;
  }
  return { ...settings, groqApiKey: '', openaiApiKey: '' };
}

// Electron 35+ passes console details as an object; the legacy Win7 build (Electron 22)
// still uses positional (event, level, message) arguments.
function consoleMessageText(args: any[]): string {
  return args[1]?.message ?? args[0]?.message ?? String(args[2] ?? '');
}

// Reload a crashed renderer, but not while the app is shutting down (renderers die first,
// which is not a crash) and not in a tight loop if it keeps crashing right after load.
const lastRendererReload = new Map<string, number>();
function recoverRenderer(name: string, win: BrowserWindow | null, reason: string) {
  if (isQuitting || reason === 'clean-exit' || !win || win.isDestroyed()) return;
  logError(`${name} renderer gone`, reason);
  const now = Date.now();
  if (now - (lastRendererReload.get(name) ?? 0) < 10000) return;
  lastRendererReload.set(name, now);
  win.webContents.reload();
}

function createHudWindow() {
  if (hudWindow && !hudWindow.isDestroyed()) {
    hudWindow.show();
    hudWindow.focus();
    return;
  }

  const primaryDisplay = screen.getPrimaryDisplay();
  const { bounds } = primaryDisplay;

  const hudWidth = 520;
  const hudHeight = 140;

  const settings = storage.getSettings();
  let x = settings.hudPosition?.x;
  let y = settings.hudPosition?.y;

  if (x === undefined || y === undefined || (x === 1452 && y === 952)) {
    // Default position: centered horizontally at the bottom above taskbar
    x = Math.round(bounds.x + (bounds.width - hudWidth) / 2);
    y = Math.round(bounds.y + bounds.height - hudHeight - 16);
  }

  hudWindow = new BrowserWindow({
    width: hudWidth,
    height: hudHeight,
    x,
    y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    show: false, // Hidden until recording is triggered
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    }
  });

  hudWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  hudWindow.webContents.on('will-navigate', (event, url) => {
    if (!isInternalUrl(url)) {
      event.preventDefault();
      openExternalSafe(url);
    }
  });

  hudWindow.setAlwaysOnTop(true, 'screen-saver');
  hudWindow.setVisibleOnAllWorkspaces(true);
  // Transparent area around the capsule must not block clicks to apps underneath.
  // Renderer re-enables mouse events while the cursor is over the capsule itself.
  setHudClickThrough(true);

  hudWindow.webContents.on('console-message', (...args: any[]) => {
    console.log(`[HUD Console] ${consoleMessageText(args)}`);
  });
  hudWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error(`[HUD Load Failed] ${code} ${desc}`);
  });
  hudWindow.webContents.on('render-process-gone', (_e, details) => {
    // A crashed HUD renderer would leave the hotkey dead until restart — reload it
    recoverRenderer('HUD', hudWindow, details.reason);
  });
  hudWindow.webContents.on('did-finish-load', () => {
    console.log('[HUD] Page loaded. Bounds:', JSON.stringify(hudWindow?.getBounds()));
  });

  if (isDev) {
    hudWindow.loadURL(`${VITE_DEV_URL}/#hud`);
  } else {
    hudWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'hud' });
  }

  hudWindow.on('show', () => startForegroundTracker());
  hudWindow.on('hide', () => stopForegroundTracker());
  hudWindow.on('closed', () => {
    stopForegroundTracker();
    hudWindow = null;
  });
}

let foregroundTrackerTimer: NodeJS.Timeout | null = null;

function startForegroundTracker() {
  if (foregroundTrackerTimer) return;
  foregroundTrackerTimer = setInterval(() => {
    rememberForegroundWindow();
  }, 500);
}

function stopForegroundTracker() {
  if (!foregroundTrackerTimer) return;
  clearInterval(foregroundTrackerTimer);
  foregroundTrackerTimer = null;
}

function createSettingsWindow(initialTab?: string) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    bringSettingsToFront(initialTab);
    return;
  }

  const windowIconPath = resolveAppIconPath(false);

  settingsWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 800,
    minHeight: 550,
    frame: true,
    center: true,
    title: 'говори',
    icon: windowIconPath || undefined,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    show: false, // shown on ready-to-show
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    }
  });

  settingsWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  settingsWindow.webContents.on('will-navigate', (event, url) => {
    if (!isInternalUrl(url)) {
      event.preventDefault();
      openExternalSafe(url);
    }
  });

  settingsWindow.webContents.on('console-message', (...args: any[]) => {
    console.log(`[Settings Console] ${consoleMessageText(args)}`);
  });
  settingsWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error(`[Settings Load Failed] ${code} ${desc}`);
  });
  settingsWindow.webContents.on('render-process-gone', (_e, details) => {
    recoverRenderer('Settings', settingsWindow, details.reason);
  });
  settingsWindow.webContents.on('did-finish-load', () => {
    console.log('[Settings] Page loaded. Bounds:', JSON.stringify(settingsWindow?.getBounds()), 'Visible:', settingsWindow?.isVisible());
  });

  if (isDev) {
    settingsWindow.loadURL(`${VITE_DEV_URL}/#settings`);
  } else {
    settingsWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'settings' });
  }

  // Show only once the page has painted: no empty white frame, no always-on-top jump on launch
  settingsWindow.once('ready-to-show', () => {
    bringSettingsToFront(initialTab);
  });

  settingsWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      settingsWindow?.hide();
    }
  });

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

function createTray() {
  try {
    const iconPath = resolveAppIconPath(true);

    const icon = iconPath && fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createFromBuffer(
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAElJREFUOE9jZKAQMFKon2HUAAYGxv+E1DEyMhIjhsswomvE5xkGBgYm/F6G24AMz4NMQZfH5xkyfI/NEAwDk4+HAYw4Gg4wDAG95BEr5u8O5AAAAABJRU5ErkJggg==',
            'base64'
          )
        );

    tray = new Tray(icon);
    updateTrayMenu();
    // Windows tray convention: a single left click opens the app (right click shows the menu)
    tray.on('click', () => bringSettingsToFront());
    tray.on('double-click', () => bringSettingsToFront());
  } catch (err) {
    console.warn('[Tray] Could not initialize tray icon:', err);
  }
}

function getTrayLabels() {
  const currentSettings = storage.getSettings();
  const uiLang = currentSettings.uiLanguage || 'auto';
  let isRu = true;
  if (uiLang === 'auto') {
    const locale = (app.getLocale() || '').toLowerCase();
    isRu = locale.startsWith('ru') || locale.startsWith('be') || locale.startsWith('uk') || locale.startsWith('kk');
  } else {
    isRu = uiLang === 'ru';
  }

  if (isRu) {
    return {
      settings: 'Настройки и профили',
      history: 'История диктовок',
      showWidget: 'Показать виджет',
      exit: 'Выход',
      tooltip: 'говори — голосовой ввод'
    };
  }

  return {
    settings: 'Settings & Profiles',
    history: 'Dictation History',
    showWidget: 'Show Widget',
    exit: 'Exit',
    tooltip: 'govori — AI Voice Assistant'
  };
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const labels = getTrayLabels();
  tray.setToolTip(labels.tooltip);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: labels.settings,
      click: () => bringSettingsToFront()
    },
    {
      label: labels.history,
      click: () => bringSettingsToFront('history')
    },
    {
      label: labels.showWidget,
      click: () => {
        if (!hudWindow || hudWindow.isDestroyed()) {
          createHudWindow();
        }
        if (hudWindow) {
          hudWindow.showInactive();
          hudWindow.setAlwaysOnTop(true, 'screen-saver');
          hudWindow.moveTop();
          hudWindow.webContents.send('hotkey:trigger', 'show');
        }
      }
    },
    { type: 'separator' },
    {
      label: labels.exit,
      click: () => {
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

let lastHotkeyTimestamp = 0;

let currentSelectionText = '';
let isRecordingActive = false;

async function captureActiveSelection(context: ActiveContext | null): Promise<string> {
  // Ctrl+C in a terminal is SIGINT (kills running processes) — never simulate it there.
  if (context?.category === 'terminal') return '';

  const snapshot = await snapshotClipboard();

  try {
    clipboard.clear();
    simulateCopy();

    // Delay for target app to process copy
    await new Promise((r) => setTimeout(r, 85));

    const copied = await clipboard.readText();
    if (!copied || copied.trim().length === 0) return '';

    // IDEs (VS Code, JetBrains) copy the whole current line when nothing is selected.
    if (context?.category === 'code' && /^[^\n]*\r?\n$/.test(copied)) return '';

    return copied.trim();
  } catch (err) {
    console.warn('[Selection] Could not capture text selection:', err);
    return '';
  } finally {
    // Always give the user their clipboard back
    await restoreClipboard(snapshot);
  }
}

// Esc cancels an active recording. Registered only while recording so Esc keeps
// working normally in other apps the rest of the time.
function setEscapeCancel(enabled: boolean) {
  if (!enabled) {
    if (globalShortcut.isRegistered('Escape')) globalShortcut.unregister('Escape');
    return;
  }
  if (globalShortcut.isRegistered('Escape')) return;
  const ok = globalShortcut.register('Escape', () => {
    setEscapeCancel(false);
    isRecordingActive = false;
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.webContents.send('hotkey:trigger', 'cancel');
  });
  if (!ok) console.warn('[Hotkeys] Escape is busy, cancel-by-Esc unavailable');
}

function triggerHudRecording(withSelectionCapture: boolean, keyLabel: string) {
  const now = Date.now();
  // Debounce toggle clicks (300ms) to prevent accidental double-firing
  if (now - lastHotkeyTimestamp < 300) {
    return;
  }
  lastHotkeyTimestamp = now;

  rememberForegroundWindow();
  const currentSettings = storage.getSettings();
  lastActiveContext = detectActiveContext();

  if (!hudWindow || hudWindow.isDestroyed()) {
    createHudWindow();
  }

  if (hudWindow && !hudWindow.isDestroyed()) {
    let posX = currentSettings.hudPosition?.x;
    let posY = currentSettings.hudPosition?.y;

    if (posX === undefined || posY === undefined || (posX === 1452 && posY === 952)) {
      const primaryDisplay = screen.getPrimaryDisplay();
      const { bounds } = primaryDisplay;
      posX = Math.round(bounds.x + (bounds.width - 520) / 2);
      posY = Math.round(bounds.y + bounds.height - 140 - 16);
    }

    hudWindow.setPosition(posX, posY);
    hudWindow.showInactive();
    hudWindow.setAlwaysOnTop(true, 'screen-saver');
    hudWindow.moveTop();

    hudWindow.webContents.send('context:changed', lastActiveContext);

    const isStarting = !isRecordingActive;

    if (isStarting) {
      if (withSelectionCapture && currentSettings.provider !== 'local') {
        // Explicit AI Rewrite shortcut (Ctrl+Shift+~): capture selected text
        captureActiveSelection(lastActiveContext).then((selected) => {
          currentSelectionText = selected;
          if (hudWindow && !hudWindow.isDestroyed()) {
            hudWindow.webContents.send('context:selection', {
              hasSelection: Boolean(selected && selected.length > 0),
              snippet: selected ? selected.slice(0, 35) : ''
            });
          }
        });
      } else {
        // Fast dictation (Ctrl+~): never touch clipboard or simulate Ctrl+C
        currentSelectionText = '';
        hudWindow.webContents.send('context:selection', { hasSelection: false, snippet: '' });
      }
    }

    console.log(`[Hotkeys] Toggle Triggered (${withSelectionCapture ? 'rewrite' : 'dictate'}): ${keyLabel}`);
    hudWindow.webContents.send('hotkey:trigger', 'toggle');
  }
}

function registerHotkeys() {
  globalShortcut.unregisterAll();

  // On Windows Control+~ / Control+`, on macOS CommandOrControl+~
  const isMac = process.platform === 'darwin';
  const primaryKeys = isMac
    ? ['CommandOrControl+`', 'CommandOrControl+~', 'Option+Space']
    : ['Control+`', 'Control+~'];
  const rewriteKeys = isMac
    ? ['CommandOrControl+Shift+`', 'CommandOrControl+Shift+~']
    : ['Control+Shift+`', 'Control+Shift+~'];
  let registered = false;

  for (const key of primaryKeys) {
    try {
      const success = globalShortcut.register(key, () => triggerHudRecording(false, key));

      if (success) {
        console.log(`[Hotkeys] Successfully registered: ${key}`);
        registered = true;
        break; // Stop after first successful registration to avoid duplicate event handlers
      } else {
        console.warn(`[Hotkeys] Key ${key} is busy or could not be registered`);
      }
    } catch (err) {
      console.error(`[Hotkeys] Error registering ${key}:`, err);
    }
  }

  for (const key of rewriteKeys) {
    try {
      if (globalShortcut.register(key, () => triggerHudRecording(true, key))) {
        console.log(`[Hotkeys] Successfully registered AI Rewrite shortcut: ${key}`);
        break;
      }
    } catch (err) {
      console.warn(`[Hotkeys] Could not register rewrite shortcut ${key}:`, err);
    }
  }

  if (registered) {
    storage.updateSettings({ hotkey: 'Ctrl+~' });
  } else {
    console.warn('[Hotkeys] Could not register Ctrl+~ shortcut.');
  }
}

function applyAutoStart(enabled: boolean) {
  try {
    const isPackaged = app.isPackaged;
    if (isPackaged) {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        path: process.execPath,
        args: ['--autostart']
      });
    } else {
      const { exec } = require('child_process');
      const exePath = path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'govori.exe');
      const appPath = process.cwd();
      const runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

      if (enabled) {
        const psCommand = `$val = '"${exePath}" "${appPath}" --autostart'; Set-ItemProperty -Path "${runKey}" -Name "Govori" -Value $val`;
        exec(`powershell -NoProfile -NonInteractive -Command "${psCommand.replace(/"/g, '\\"')}"`, { windowsHide: true }, (err: any) => {
          if (err) console.error('[AutoStart] Error setting registry:', err);
          else console.log('[AutoStart] Successfully registered in HKCU Run registry');
        });
      } else {
        const psCommand = `Remove-ItemProperty -Path "${runKey}" -Name "Govori" -ErrorAction SilentlyContinue`;
        exec(`powershell -NoProfile -NonInteractive -Command "${psCommand.replace(/"/g, '\\"')}"`, { windowsHide: true }, (err: any) => {
          if (err) console.error('[AutoStart] Error removing from registry:', err);
          else console.log('[AutoStart] Removed from HKCU Run registry');
        });
      }

      // Cleanup legacy VBScript if present in Startup
      const startupFolder = path.join(
        process.env.APPDATA || '',
        'Microsoft',
        'Windows',
        'Start Menu',
        'Programs',
        'Startup'
      );
      const legacyVbs = path.join(startupFolder, 'GovoriAI.vbs');
      if (fs.existsSync(legacyVbs)) {
        try { fs.unlinkSync(legacyVbs); } catch {}
      }
    }
  } catch (err) {
    console.error('[AutoStart] Error applying autostart:', err);
  }
}

// IPC Handlers
function setupIpcHandlers() {
  ipcMain.handle('storage:get-settings', (event) => settingsForRenderer(event.sender, storage.getSettings()));
  ipcMain.handle('storage:update-settings', (_event, newSettings) => {
    const updated = storage.updateSettings(newSettings);
    if (newSettings.hotkey || newSettings.mode) {
      registerHotkeys();
    }
    if (newSettings.autoStart !== undefined) {
      applyAutoStart(newSettings.autoStart);
    }
    if (newSettings.uiLanguage !== undefined) {
      updateTrayMenu();
    }
    if (hudWindow && !hudWindow.isDestroyed()) {
      hudWindow.webContents.send('settings:changed', settingsForRenderer(hudWindow.webContents, updated));
    }
    return settingsForRenderer(_event.sender, updated);
  });

  initAutoUpdater(() => settingsWindow);

  ipcMain.handle('storage:get-dictionary', () => storage.getDictionary());
  ipcMain.handle('storage:save-dictionary', (_event, dict) => storage.saveDictionary(dict));

  ipcMain.handle('storage:get-snippets', () => storage.getSnippets());
  ipcMain.handle('storage:save-snippets', (_event, snippets) => storage.saveSnippets(snippets));

  ipcMain.handle('storage:get-history', () => storage.getHistory());
  ipcMain.handle('storage:clear-history', () => storage.clearHistory());

  ipcMain.handle('history:export', async (_event, format: 'md' | 'txt' = 'md') => {
    const history = storage.getHistory();
    if (!history || history.length === 0) {
      return { success: false, reason: 'empty' };
    }

    const ext = format === 'txt' ? 'txt' : 'md';
    const dateStr = new Date().toISOString().slice(0, 10);
    const defaultFilename = `govori_history_${dateStr}.${ext}`;

    const parentWindow = settingsWindow || BrowserWindow.getFocusedWindow();
    const dialogOptions: Electron.SaveDialogOptions = {
      title: 'Экспорт истории записей',
      defaultPath: path.join(app.getPath('documents'), defaultFilename),
      filters: [
        format === 'txt'
          ? { name: 'Текстовый документ (*.txt)', extensions: ['txt'] }
          : { name: 'Markdown документ (*.md)', extensions: ['md'] },
        { name: 'Все файлы (*.*)', extensions: ['*'] }
      ]
    };
    const saveRes = parentWindow
      ? await dialog.showSaveDialog(parentWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);

    if (saveRes.canceled || !saveRes.filePath) {
      return { success: false, reason: 'canceled' };
    }

    let fileContent = '';
    const nowReadable = new Date().toLocaleString('ru-RU');

    if (format === 'txt') {
      fileContent = `ЖУРНАЛ ДИКТОВОК «ГОВОРИ»\nЭкспортировано: ${nowReadable}\nВсего записей: ${history.length}\n` +
        '='.repeat(60) + '\n\n' +
        history.map((item) => {
          const date = new Date(item.timestamp).toLocaleString('ru-RU');
          const appName = item.appContext ? ` [${item.appContext}]` : '';
          return `[${date}]${appName} (${item.latencyMs}мс)\n${item.processedText}\n` + '-'.repeat(40);
        }).join('\n\n');
    } else {
      fileContent = `# Журнал диктовок «Говори»\n\n` +
        `> **Экспортировано:** ${nowReadable}  \n` +
        `> **Всего записей:** ${history.length}\n\n---\n\n` +
        history.map((item) => {
          const date = new Date(item.timestamp).toLocaleString('ru-RU');
          const appName = item.appContext ? ` \`${item.appContext}\`` : '';
          return `### ${date}${appName} • ${item.latencyMs}мс\n\n${item.processedText}`;
        }).join('\n\n---\n\n');
    }

    await fs.promises.writeFile(saveRes.filePath, fileContent, 'utf-8');
    return { success: true, filePath: saveRes.filePath };
  });

  ipcMain.handle('clipboard:write-text', async (_event, text: string) => {
    try {
      await clipboard.writeText(String(text ?? ''));
      return true;
    } catch (err) {
      console.error('[Clipboard] writeText failed:', err);
      return false;
    }
  });

  ipcMain.handle('win32:get-context', () => detectActiveContext());

  ipcMain.handle('win32:inject-text', (_event, text) => {
    return injectTextUnicode(text);
  });

  ipcMain.handle('stt:transcribe', async (_event, audioArrayBuffer: ArrayBuffer, mimeType = 'audio/wav') => {
    isRecordingActive = false;
    setEscapeCancel(false); // recording is over; Esc must not "cancel" processing
    const audioBuffer = Buffer.from(audioArrayBuffer);
    const context = lastActiveContext || detectActiveContext();
    const selectedText = currentSelectionText;
    currentSelectionText = ''; // Consume once

    const result = await harness.execute({
      audioBuffer,
      mimeType,
      requestedContext: context,
      selectedText
    });

    if (settingsWindow && !settingsWindow.isDestroyed()) {
      // Settings window is hidden, not reloaded — push fresh history so it stays live
      settingsWindow.webContents.send('storage:history-changed', storage.getHistory());
      if (result.macroCreated) {
        settingsWindow.webContents.send('storage:snippets-changed', storage.getSnippets());
      }
    }

    return result;
  });

  ipcMain.handle('stt:check-local', () => checkLocalWhisperAvailable());

  ipcMain.handle('harness:get-metrics', () => {
    return harness.observability.getMetricsSummary();
  });

  ipcMain.on('window:open-settings', () => bringSettingsToFront());
  ipcMain.on('window:close-settings', () => settingsWindow?.close());
  ipcMain.on('window:minimize-settings', () => settingsWindow?.minimize());
  let hudPosDebounceTimer: NodeJS.Timeout | null = null;
  ipcMain.on('window:move-hud', (_event, { deltaX, deltaY }) => {
    if (!hudWindow || hudWindow.isDestroyed()) return;
    const [currentX, currentY] = hudWindow.getPosition();
    const newX = Math.round(currentX + deltaX);
    const newY = Math.round(currentY + deltaY);
    hudWindow.setPosition(newX, newY);

    if (hudPosDebounceTimer) clearTimeout(hudPosDebounceTimer);
    hudPosDebounceTimer = setTimeout(() => {
      storage.updateSettings({ hudPosition: { x: newX, y: newY } });
    }, 400);
  });
  ipcMain.on('window:save-hud-position', (_event, pos: { x: number; y: number }) => {
    storage.updateSettings({ hudPosition: pos });
  });
  ipcMain.on('window:hide-hud', () => {
    if (hudWindow && !hudWindow.isDestroyed()) {
      hudWindow.hide();
      // mouseleave never fires for a hidden window — reset so it reappears click-through
      setHudClickThrough(true);
    }
  });
  ipcMain.on('hud:set-interactive', (_event, interactive: boolean) => {
    setHudClickThrough(!interactive);
  });
  ipcMain.on('hud:recording-started', () => {
    isRecordingActive = true;
    setEscapeCancel(true);
    // Warm up TLS keep-alive socket while user speaks so STT upload skips handshake
    const provider = storage.getSettings().provider || 'groq';
    if (provider === 'groq') {
      preconnectHost('https://api.groq.com');
    } else if (provider === 'openai') {
      preconnectHost('https://api.openai.com');
    }
  });
  ipcMain.on('hud:recording-stopped', () => {
    setEscapeCancel(false);
    isRecordingActive = false;
  });
}

if (gotTheLock) {
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      // Allow media (microphone) capture and sanitized clipboard writes
      if (permission === 'media' || permission === 'clipboard-sanitized-write') {
        return callback(true);
      }
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
      return permission === 'media' || permission === 'clipboard-sanitized-write';
    });

    if (process.platform === 'darwin') {
      try {
        if (systemPreferences && typeof systemPreferences.isTrustedAccessibilityClient === 'function') {
          const isTrusted = systemPreferences.isTrustedAccessibilityClient(true);
          console.log('[Platform] macOS Accessibility permission status:', isTrusted);
        }
      } catch (err) {
        console.warn('[Platform] macOS Accessibility check error:', err);
      }
      // Ask for the microphone up front: otherwise the first getUserMedia in the hidden HUD
      // can fail silently on a fresh Mac and recording just never starts
      if (systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
        systemPreferences.askForMediaAccess('microphone')
          .then((granted) => console.log('[Platform] macOS microphone access:', granted))
          .catch((err) => logError('macOS microphone access', err));
      }
    }

    setupIpcHandlers();
    createHudWindow();

    const settings = storage.getSettings();

    // Show settings window on manual launch; keep quiet only on system boot autostart
    const isAutostart = process.argv.includes('--autostart');
    if (!isAutostart) {
      createSettingsWindow();
    }

    createTray();
    registerHotkeys();

    // Apply autostart state if configured
    if (settings.autoStart) {
      applyAutoStart(true);
    }

    // Pre-warm local Whisper in background when offline provider is selected so first dictation is fast
    if (settings.provider === 'local') {
      setTimeout(() => warmupLocalWhisper(), 1500);
    }

    // Foreground window is tracked on hotkey press and only while HUD is visible (0% idle CPU)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createHudWindow();
      }
    });
  });

  app.on('will-quit', () => {
    shutdownLocalWhisper();
    globalShortcut.unregisterAll();
  });

  // Having any listener disables Electron's default quit-on-last-window: keep living in the tray
  app.on('window-all-closed', () => {});
}
