import { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { join } from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execFileSync, spawnSync } from 'child_process';
import { deflateSync } from 'zlib';
import type { UpdateSettings, UpdateInfo, UpdateProgress, UpdateCheckResult, BundleAnalysisResult } from '@android-debugger/shared';
import { analyzeBundle, extractBundleEntry } from './bundle-analyzer';
import { registerRnDevtoolsIpc, guardDevtoolsWebviews, sendMetroCommand, openDevMenuViaAdb } from './rn-devtools';

interface AdbInfo {
  path: string;
  version: string;
  source: 'bundled' | 'system' | 'android-sdk';
}

interface JavaInfo {
  path: string;
  version: string;
}

const ALLOWED_EXTERNAL_HOSTS = new Set(['chatgpt.com', 'claude.ai', 'www.google.com', 'github.com', 'developer.android.com']);

function parseAllowedExternalUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ALLOWED_EXTERNAL_HOSTS.has(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

// Fix PATH for packaged app - add common ADB locations
function fixPath(): void {
  const homeDir = os.homedir();

  // Check for bundled ADB first (in packaged app)
  let bundledAdbPath: string | null = null;
  if (app.isPackaged) {
    bundledAdbPath = join(process.resourcesPath, 'platform-tools');
  } else {
    // In development, check local resources folder
    const devResourcesPath = join(__dirname, '../../resources/platform-tools');
    if (fs.existsSync(devResourcesPath)) {
      bundledAdbPath = devResourcesPath;
    }
  }

  const adbPaths = [
    ...(bundledAdbPath ? [bundledAdbPath] : []), // Bundled ADB first
    join(homeDir, 'Library/Android/sdk/platform-tools'), // macOS Android Studio default
    join(homeDir, 'Android/Sdk/platform-tools'), // Linux default
    '/usr/local/bin', // Homebrew
    '/opt/homebrew/bin', // Homebrew on Apple Silicon
  ];

  // Check ANDROID_HOME and ANDROID_SDK_ROOT
  const androidHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (androidHome) {
    // Insert after bundled path but before other system paths
    const insertIndex = bundledAdbPath ? 1 : 0;
    adbPaths.splice(insertIndex, 0, join(androidHome, 'platform-tools'));
  }

  const existingPath = process.env.PATH || '';
  const pathsToAdd = adbPaths.filter(p => {
    try {
      return fs.existsSync(p) && !existingPath.includes(p);
    } catch {
      return false;
    }
  });

  if (pathsToAdd.length > 0) {
    process.env.PATH = [...pathsToAdd, existingPath].join(':');
  }
}

// Fix PATH before importing adb service
fixPath();

function getAdbInfo(): AdbInfo | null {
  const paths = process.env.PATH?.split(':') || [];

  for (const p of paths) {
    const adbPath = join(p, 'adb');
    if (fs.existsSync(adbPath)) {
      // Determine source
      let source: AdbInfo['source'] = 'system';
      if (app.isPackaged && p.includes(process.resourcesPath)) {
        source = 'bundled';
      } else if (p.includes('resources/platform-tools')) {
        source = 'bundled';
      } else if (p.includes('Android/sdk') || p.includes('Android/Sdk')) {
        source = 'android-sdk';
      }

      // Get version
      try {
        const version = execFileSync(adbPath, ['version'], { encoding: 'utf-8', timeout: 10000 })
          .split('\n')[0]
          .replace('Android Debug Bridge version ', '');
        return { path: adbPath, version, source };
      } catch {
        return { path: adbPath, version: 'unknown', source };
      }
    }
  }
  return null;
}

function getJavaInfo(): JavaInfo | null {
  try {
    // Try to get java path using 'which' on Unix or 'where' on Windows
    const isWindows = process.platform === 'win32';
    const whichCommand = isWindows ? 'where.exe' : 'which';

    let javaPath: string;
    try {
      javaPath = execFileSync(whichCommand, ['java'], { encoding: 'utf-8', timeout: 10000 }).trim().split('\n')[0];
    } catch {
      return null;
    }

    // Get version
    const versionResult = spawnSync(javaPath, ['-version'], { encoding: 'utf-8', timeout: 10000 });
    const versionOutput = `${versionResult.stdout ?? ''}\n${versionResult.stderr ?? ''}`;
    // Java version output is on stderr and looks like: java version "17.0.1" or openjdk version "11.0.12"
    const versionMatch = versionOutput.match(/(?:java|openjdk) version "([^"]+)"/i);
    const version = versionMatch ? versionMatch[1] : 'unknown';

    return { path: javaPath, version };
  } catch {
    return null;
  }
}

import type { LogHistoryRequest, LogStreamRequest } from './logcat-format';
import { adbService } from './adb';
import { scrcpyService } from './scrcpy-service';
import { registerMonitorIpc } from './monitor-hub';
import {
  captureScreenshotToCaptures,
  getCapturesDir,
  registerCommandIpc,
  startRecordingToCaptures,
} from './command-ipc';
import { McpDataStore } from './mcp-store';
import { McpController, registerMcpIpc, type McpSetupInfo } from './mcp-server';
import { mcpConfigPath } from './mcp-config';
import type { McpSelection, McpToolHost } from './mcp-tools';
import type { AppSection, AppTabId } from './app-tabs';
import { registerMirrorIpcHandlers, stopAllMirrorSessions } from './scrcpy-mirror';
import { emulatorService } from './emulator-service';
import { registerEmulatorIpc } from './emulator-ipc';
import { SdkBridge } from './sdk-bridge';
import type {
  Device,
  MemoryInfo,
  CpuInfo,
  FpsInfo,
  SdkMessage,
  SdkBridgeStatus,
  DeveloperOptions,
  IntentConfig,
  IntentHistoryEntry,
  BatteryInfo,
  CrashEntry,
  AppNetworkStats,
  ActivityStackInfo,
  JobSchedulerInfo,
  AlarmMonitorInfo,
  InstallOptions,
  InstallProgress,
  ThreadSnapshot,
  GcEvent,
  ScrcpyConfig,
  ScrcpyState,
  RecordingState,
} from '@android-debugger/shared';
import {
  DEVICE_POLL_INTERVAL,
  MEMORY_POLL_INTERVAL,
  CPU_POLL_INTERVAL,
  FPS_POLL_INTERVAL,
  BATTERY_POLL_INTERVAL,
  NETWORK_STATS_POLL_INTERVAL,
} from '@android-debugger/shared';

// Set bundletool directory for on-demand download (not bundled due to notarization issues)
adbService.setBundletoolDir(app.getPath('userData'));

// Set scrcpy directory for on-demand download (not bundled due to notarization issues)
scrcpyService.setScrcpyDir(app.getPath('userData'));

// Emulator launch logs (the emulator keeps writing them after the app quits).
emulatorService.setLogDir(join(app.getPath('userData'), 'emulator-logs'));

// Storage for saved intents and history
const savedIntentsPath = join(app.getPath('userData'), 'saved-intents.json');
const intentHistoryPath = join(app.getPath('userData'), 'intent-history.json');
const updateSettingsPath = join(app.getPath('userData'), 'update-settings.json');

// Update settings management
function loadUpdateSettings(): UpdateSettings {
  try {
    if (fs.existsSync(updateSettingsPath)) {
      return JSON.parse(fs.readFileSync(updateSettingsPath, 'utf-8'));
    }
  } catch (error) {
    console.error('Error loading update settings:', error);
  }
  return { autoCheckOnStartup: true, autoDownload: false };
}

function saveUpdateSettings(settings: UpdateSettings): void {
  try {
    fs.writeFileSync(updateSettingsPath, JSON.stringify(settings, null, 2));
  } catch (error) {
    console.error('Error saving update settings:', error);
  }
}

// Configure auto-updater
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function loadSavedIntents(): IntentConfig[] {
  try {
    if (fs.existsSync(savedIntentsPath)) {
      return JSON.parse(fs.readFileSync(savedIntentsPath, 'utf-8'));
    }
  } catch (error) {
    console.error('Error loading saved intents:', error);
  }
  return [];
}

function saveSavedIntents(intents: IntentConfig[]): void {
  try {
    fs.writeFileSync(savedIntentsPath, JSON.stringify(intents, null, 2));
  } catch (error) {
    console.error('Error saving intents:', error);
  }
}

function loadIntentHistory(): IntentHistoryEntry[] {
  try {
    if (fs.existsSync(intentHistoryPath)) {
      return JSON.parse(fs.readFileSync(intentHistoryPath, 'utf-8'));
    }
  } catch (error) {
    console.error('Error loading intent history:', error);
  }
  return [];
}

function saveIntentHistory(history: IntentHistoryEntry[]): void {
  try {
    // Keep only last 100 entries
    const trimmed = history.slice(-100);
    fs.writeFileSync(intentHistoryPath, JSON.stringify(trimmed, null, 2));
  } catch (error) {
    console.error('Error saving intent history:', error);
  }
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayDevices: Device[] = [];
let selectedDeviceId: string | null = null;
let trayUpdateInterval: NodeJS.Timeout | null = null;
let isRecording = false;
let recordingDeviceId: string | null = null;

// ==================== MCP (AI assistants) ====================

/** Receives SDK 2+ messages over `adb reverse` (SDK 1.x still arrives through logcat). */
const sdkBridge = new SdkBridge();

/** Bounded copies of the streams sent to the renderer, for MCP tools. */
const mcpStore = new McpDataStore();
let mcpController: McpController | null = null;

/** The device/app the UI shows, as last reported by the renderer (or set over MCP). */
let selection: McpSelection = { deviceId: null, packageName: '' };
/** Set over MCP while no page was ready to receive it; the renderer takes it on mount. */
let pendingRendererSelection: { deviceId: string; packageName?: string } | null = null;
const selectionWaiters = new Set<{ matches: (value: McpSelection) => boolean; resolve: (ok: boolean) => void }>();

function reportSelection(next: McpSelection): void {
  selection = next;
  for (const waiter of [...selectionWaiters]) {
    if (waiter.matches(next)) {
      selectionWaiters.delete(waiter);
      waiter.resolve(true);
    }
  }
}

function waitForSelection(matches: (value: McpSelection) => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const waiter = {
      matches,
      resolve: (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      },
    };
    const timer = setTimeout(() => {
      selectionWaiters.delete(waiter);
      resolve(false);
    }, timeoutMs);
    selectionWaiters.add(waiter);
  });
}

function sendWhenLoaded(window: BrowserWindow, channel: string, ...args: unknown[]): void {
  if (window.webContents.isLoading()) {
    window.webContents.once('did-finish-load', () => window.webContents.send(channel, ...args));
  } else {
    window.webContents.send(channel, ...args);
  }
}

async function selectTargetFromMcp(target: { deviceId: string; packageName?: string }) {
  const packageName =
    target.packageName ?? (target.deviceId === selection.deviceId ? selection.packageName : '');
  const expected = (value: McpSelection) =>
    value.deviceId === target.deviceId && (target.packageName === undefined || value.packageName === target.packageName);
  // Already showing it: the renderer won't report a change, so don't wait for one.
  const alreadyShown = expected(selection) && !!mainWindow && !mainWindow.isDestroyed();
  if (alreadyShown) return { ...selection, uiConfirmed: true };
  selection = { deviceId: target.deviceId, packageName };
  selectedDeviceId = target.deviceId;
  updateTrayMenu();

  const window = mainWindow;
  const confirmed = waitForSelection(expected, 4000);
  if (!window || window.isDestroyed() || window.webContents.isLoading()) {
    // The page (once there is one) asks for it after mounting.
    pendingRendererSelection = target;
    if (!window || window.isDestroyed()) {
      return { ...selection, uiConfirmed: false };
    }
  } else {
    window.webContents.send('app:select-target', target);
  }
  const uiConfirmed = await confirmed;
  return { ...selection, uiConfirmed };
}

function encodeImageForMcp(filePath: string, maxDimension: number) {
  const image = nativeImage.createFromPath(filePath);
  if (image.isEmpty()) throw new Error('Could not read the screenshot');
  const { width: originalWidth, height: originalHeight } = image.getSize();
  const scale = Math.min(1, maxDimension / Math.max(originalWidth, originalHeight));
  const resized =
    scale < 1
      ? image.resize({ width: Math.round(originalWidth * scale), height: Math.round(originalHeight * scale), quality: 'good' })
      : image;
  const { width, height } = resized.getSize();
  // JPEG keeps screenshots small in the assistant's context; the saved file stays a full PNG.
  return { data: resized.toJPEG(85).toString('base64'), mimeType: 'image/jpeg', width, height, originalWidth, originalHeight };
}

function mcpSetupInfo(): McpSetupInfo {
  const bridgePath = app.isPackaged
    ? join(process.resourcesPath, 'mcp', 'android-debugger-mcp.js')
    : join(__dirname, 'mcp-bridge.js');
  const userData = app.getPath('userData');
  return {
    runtimePath: process.execPath,
    bridgePath,
    configPath: mcpConfigPath(userData),
    configIsDefault: userData === join(app.getPath('appData'), 'Android Debugger'),
    bridgeExists: fs.existsSync(bridgePath),
  };
}

function createMcpHost(): McpToolHost {
  return {
    adb: adbService,
    emulators: emulatorService,
    store: mcpStore,
    appVersion: app.getVersion(),
    getSelection: () => selection,
    getSdkBridgeStatus: () => sdkBridge.getStatus(),
    selectTarget: selectTargetFromMcp,
    navigate: (tab: AppTabId, section?: AppSection) => navigateToTab(tab, section),
    isRiskyAllowed: () => mcpController?.isRiskyAllowed() ?? false,
    capturesDir: getCapturesDir,
    captureScreenshot: (deviceId, label, savePath) =>
      savePath ? adbService.captureScreenshotTo(deviceId, savePath) : captureScreenshotToCaptures(adbService, deviceId, label),
    encodeImage: encodeImageForMcp,
    startRecording: async (deviceId, label, savePath) => {
      const result = savePath
        ? await adbService.startScreenRecording(deviceId, savePath, handleRecordingState)
        : await startRecordingToCaptures(adbService, deviceId, label, handleRecordingState);
      if (!result.success) updateTrayMenu();
      return result;
    },
    stopRecording: (deviceId) => handleStopRecording(deviceId),
    sendMetroCommand: (port, method) => sendMetroCommand(port, method),
    openDevMenuViaAdb: (deviceId) => openDevMenuViaAdb(deviceId),
  };
}

function setupMcp(): void {
  mcpController = new McpController({
    configPath: mcpConfigPath(app.getPath('userData')),
    host: createMcpHost(),
    setup: mcpSetupInfo,
  });
  registerMcpIpc(mcpController, (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mcp:state', state);
  });
  void mcpController.start();
}

const trayIconPixels = [
  '....##....##....',
  '...####..####...',
  '....##....##....',
  '.....######.....',
  '....########....',
  '...##########...',
  '..############..',
  '..###..##..###..',
  '..###..##..###..',
  '...##..##..##...',
  '....##.##.##....',
  '.....######.....',
  '......####......',
  '.......##.......',
  '................',
  '................',
];

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

function createBugPng(pixelRows: string[]): Buffer {
  const height = pixelRows.length;
  const width = pixelRows[0]?.length ?? 0;
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);

  pixelRows.forEach((row, y) => {
    const rowOffset = y * rowBytes;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = rowOffset + 1 + x * 4;
      if (row[x] === '#') {
        raw[offset] = 0;
        raw[offset + 1] = 0;
        raw[offset + 2] = 0;
        raw[offset + 3] = 255;
      } else {
        raw[offset] = 0;
        raw[offset + 1] = 0;
        raw[offset + 2] = 0;
        raw[offset + 3] = 0;
      }
    }
  });

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function showMainWindow(): BrowserWindow | null {
  if (!mainWindow) {
    createWindow();
    return mainWindow;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.show();
  mainWindow.focus();
  return mainWindow;
}

function getWifiLabel(device: Device | null): string {
  const wifiName = device?.wifiName?.trim();
  return wifiName && wifiName.length > 0 ? wifiName : 'Not connected';
}

function getTrayDevice(): Device | null {
  if (selectedDeviceId) {
    const selected = trayDevices.find((device) => device.id === selectedDeviceId);
    if (selected) {
      return selected;
    }
  }

  const connected = trayDevices.find((device) => device.status === 'device');
  return connected || trayDevices[0] || null;
}

function navigateToTab(tabId: string, section?: AppSection): void {
  const window = showMainWindow();
  if (!window) {
    return;
  }
  sendWhenLoaded(window, 'app:navigate', tabId, section);
}

function updateTrayMenu(): void {
  if (!tray) {
    return;
  }

  tray.setContextMenu(buildTrayMenu());
}

async function refreshTrayDevices(force = false): Promise<void> {
  if (process.platform !== 'darwin') {
    return;
  }

  if (!force && BrowserWindow.getAllWindows().length > 0) {
    return;
  }

  try {
    const devices = await adbService.getDevices();
    trayDevices = devices;
    updateTrayMenu();
  } catch (error) {
    console.error('Error refreshing tray devices:', error);
  }
}

function handleRecordingState(state: RecordingState): void {
  isRecording = state.isRecording;
  recordingDeviceId = state.isRecording ? state.deviceId || null : null;
  updateTrayMenu();

  mainWindow?.webContents.send('recording-update', state);
}

async function handleTakeScreenshot(deviceId: string) {
  const options: Electron.SaveDialogOptions = {
    title: 'Save Screenshot',
    defaultPath: `screenshot_${Date.now()}.png`,
    filters: [{ name: 'PNG Images', extensions: ['png'] }],
  };
  const result = mainWindow
    ? await dialog.showSaveDialog(mainWindow, options)
    : await dialog.showSaveDialog(options);

  if (result.canceled || !result.filePath) {
    return null;
  }

  return adbService.takeScreenshot(deviceId, result.filePath);
}

async function handleStartRecording(deviceId: string): Promise<{ success: boolean; path?: string }> {
  const options: Electron.SaveDialogOptions = {
    title: 'Save Recording',
    defaultPath: `recording_${Date.now()}.mp4`,
    filters: [{ name: 'MP4 Videos', extensions: ['mp4'] }],
  };
  const result = mainWindow
    ? await dialog.showSaveDialog(mainWindow, options)
    : await dialog.showSaveDialog(options);

  if (result.canceled || !result.filePath) {
    return { success: false };
  }

  const response = await adbService.startScreenRecording(deviceId, result.filePath, handleRecordingState);

  if (!response.success) {
    updateTrayMenu();
  }

  return response;
}

async function handleStopRecording(deviceId: string): Promise<{ success: boolean; path?: string }> {
  const result = await adbService.stopScreenRecording(deviceId);
  return result;
}

function buildTrayMenu(): Menu {
  const device = getTrayDevice();
  const isDeviceReady = !!device && device.status === 'device';
  const wifiLabel = getWifiLabel(device);

  const template: Electron.MenuItemConstructorOptions[] = [
    { label: 'Android Debugger', enabled: false },
    { type: 'separator' },
  ];

  if (device) {
    template.push(
      { label: `Device: ${device.model}`, enabled: false },
      { label: `Android: ${device.androidVersion}`, enabled: false },
      { label: `Wi-Fi: ${wifiLabel}`, enabled: false },
      { label: `Status: ${device.status}`, enabled: false },
      { label: `ID: ${device.id}`, enabled: false }
    );
  } else {
    template.push({ label: 'No device connected', enabled: false });
  }

  template.push(
    { type: 'separator' },
    {
      label: 'Quick Actions',
      submenu: [
        { label: 'Open Dashboard', click: () => navigateToTab('dashboard') },
        { label: 'Open Network Stats', click: () => navigateToTab('network-stats') },
        { label: 'Open CPU/FPS', click: () => navigateToTab('cpu-fps') },
        { label: 'Open Memory', click: () => navigateToTab('memory') },
        { type: 'separator' },
        {
          label: 'Take Screenshot...',
          enabled: isDeviceReady,
          click: async () => {
            if (device) {
              await handleTakeScreenshot(device.id);
            }
          },
        },
        {
          label: 'Start Screen Recording...',
          enabled: isDeviceReady && !isRecording,
          click: async () => {
            if (device) {
              await handleStartRecording(device.id);
            }
          },
        },
        {
          label: 'Stop Screen Recording',
          enabled: isRecording && Boolean(recordingDeviceId),
          click: async () => {
            if (recordingDeviceId) {
              await handleStopRecording(recordingDeviceId);
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Refresh Devices',
          click: async () => {
            await refreshTrayDevices(true);
          },
        },
      ],
    },
    { type: 'separator' },
    { label: 'Show Android Debugger', click: () => showMainWindow() },
    { label: 'Quit', click: () => app.quit() }
  );

  return Menu.buildFromTemplate(template);
}

function createTray(): void {
  if (process.platform !== 'darwin' || tray) {
    return;
  }

  const image = nativeImage.createFromBuffer(createBugPng(trayIconPixels));
  image.setTemplateImage(true);

  tray = new Tray(image);
  tray.setToolTip('Android Debugger');
  tray.on('click', () => {
    tray?.popUpContextMenu();
  });

  updateTrayMenu();
  refreshTrayDevices(true);

  trayUpdateInterval = setInterval(() => {
    refreshTrayDevices();
  }, DEVICE_POLL_INTERVAL);
}

function createWindow(): void {
  const isDev = !app.isPackaged;

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    backgroundColor: '#131519',
    titleBarStyle: 'hiddenInset',
    // Center the traffic lights in the 48px renderer header (Header.tsx h-12).
    // Measured via the accessibility API: the 12x14pt button frames land at
    // (x + 1, y + 1) = (19, 17), so their centers sit on the header's 24pt
    // midline (the hiddenInset default put them at 19pt) and the row ends at
    // x = 71. Header.tsx pads its left edge to clear that.
    trafficLightPosition: { x: 18, y: 16 },
    title: isDev ? 'Android Debugger (Dev)' : 'Android Debugger',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Hosts the React Native DevTools frontend; locked down by guardDevtoolsWebviews.
      webviewTag: true,
    },
  });
  guardDevtoolsWebviews(mainWindow.webContents);

  // Load the renderer
  const load = process.env.ELECTRON_RENDERER_URL
    ? mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
    : mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  load.catch((error) => console.error('Failed to load renderer:', error));

  // Monitors and log streams are owned by the page that started them. A reload
  // (Cmd+R, full HMR reload) or renderer crash leaves nothing to stop them, so
  // tear them down here; the new page restarts whatever it needs.
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) stopRendererSessions();
  });
  mainWindow.webContents.on('render-process-gone', () => stopRendererSessions());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const parsed = parseAllowedExternalUrl(url);
    if (parsed) void shell.openExternal(parsed.toString());
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const currentUrl = mainWindow?.webContents.getURL();
    if (currentUrl && url !== currentUrl) event.preventDefault();
  });

  // Open DevTools in development
  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Polling intervals come from renderer settings; never trust them blindly.
const MIN_POLL_INTERVAL_MS = 250;
const MAX_POLL_INTERVAL_MS = 60_000;
function clampPollInterval(interval: unknown, fallback: number): number {
  if (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0) return fallback;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(interval)));
}

function stopRendererSessions(): void {
  void adbService.stopAll(false);
  // MCP keeps the data already collected but must not report these streams as live.
  mcpStore.stopLogStream();
  mcpStore.stopSdkStream();
  mcpStore.setCrashStream(null);
  void sdkBridge.detach();
}

function setupIpcHandlers(): void {
  // Background monitors (memory, CPU, FPS, battery, network, threads, GC);
  // samples are also kept for MCP.
  registerMonitorIpc(adbService, (kind, deviceId, packageName, payload) =>
    mcpStore.addMonitorSample(kind, deviceId, packageName, payload)
  );

  // Command panel actions (captures, uninstall, key events, clipboard)
  registerCommandIpc({ adbService, onRecordingState: handleRecordingState });

  // Device handlers
  ipcMain.handle('adb:get-devices', async () => {
    const devices = await adbService.getDevices();
    trayDevices = devices;
    updateTrayMenu();
    return devices;
  });

  ipcMain.handle('adb:get-device-info', async (_, deviceId: string) => {
    return adbService.getDeviceInfo(deviceId);
  });

  ipcMain.on('app:set-selected-device', (_, deviceId: string | null) => {
    selectedDeviceId = deviceId;
    updateTrayMenu();
  });

  ipcMain.handle('app:take-pending-selection', () => {
    const target = pendingRendererSelection;
    pendingRendererSelection = null;
    return target;
  });

  // The renderer's current device + app (kept in sync with MCP's select_device / select_app).
  ipcMain.on('app:set-selection', (_, deviceId: unknown, packageName: unknown) => {
    reportSelection({
      deviceId: typeof deviceId === 'string' && deviceId ? deviceId : null,
      packageName: typeof packageName === 'string' ? packageName : '',
    });
  });

  // Memory handlers
  ipcMain.handle('adb:get-meminfo', async (_, deviceId: string, packageName: string) => {
    return adbService.getMemInfo(deviceId, packageName);
  });

  ipcMain.on('adb:start-memory-monitor', (_, deviceId: string, packageName: string, interval?: number) => {
    adbService.startMemoryMonitor(
      deviceId,
      packageName,
      clampPollInterval(interval, MEMORY_POLL_INTERVAL),
      (info: MemoryInfo) => {
        mainWindow?.webContents.send('memory-update', info);
      }
    );
  });

  ipcMain.on('adb:stop-memory-monitor', () => {
    adbService.stopMemoryMonitor();
  });

  // Log handlers: the stream is batched and tagged with the renderer's session id.
  ipcMain.on('logs:start', (_, request: LogStreamRequest) => {
    mcpStore.beginLogStream(request);
    void adbService.startLogStream(request, {
      onBatch: (batch) => {
        mcpStore.receiveLogBatch(batch);
        mainWindow?.webContents.send('logs:batch', batch);
      },
      onStatus: (status) => {
        mcpStore.receiveLogStatus(status);
        mainWindow?.webContents.send('logs:status', status);
      },
    });
  });

  ipcMain.handle('logs:history', (_, request: LogHistoryRequest) => adbService.loadLogHistory(request));

  ipcMain.handle('logs:export', async (_, content: string, defaultName: string) => {
    if (typeof content !== 'string' || content.length > 128 * 1024 * 1024) throw new Error('Invalid log export');
    const safeName =
      typeof defaultName === 'string' ? defaultName.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80) : 'logcat';
    const options: Electron.SaveDialogOptions = {
      title: 'Export logs',
      defaultPath: `${safeName || 'logcat'}.txt`,
      filters: [{ name: 'Text', extensions: ['txt', 'log'] }],
    };
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { success: false, canceled: true };
    await fs.promises.writeFile(result.filePath, content, 'utf8');
    return { success: true, path: result.filePath };
  });

  ipcMain.on('adb:stop-logcat', () => {
    adbService.stopLogcat();
    mcpStore.stopLogStream();
  });

  // Starts both SDK transports for the device: the WebSocket bridge (SDK 2+)
  // and the logcat stream (SDK 1.x).
  ipcMain.on('adb:start-sdk-logcat', (_, deviceId: string, packageName?: string) => {
    if (typeof deviceId === 'string' && deviceId) mcpStore.setSdkTarget(deviceId, packageName || '');
    adbService.startSdkLogcat(deviceId, packageName || undefined).catch((error) => {
      console.error('Error starting SDK logcat:', error);
    });
    sdkBridge.attach(deviceId).catch((error) => {
      console.error('Error starting SDK bridge:', error);
    });
  });

  ipcMain.on('adb:stop-sdk-logcat', () => {
    adbService.stopSdkLogcat();
    void sdkBridge.detach();
    mcpStore.stopSdkStream();
  });

  ipcMain.handle('sdk-bridge:get-status', () => sdkBridge.getStatus());
  sdkBridge.on('status', (status: SdkBridgeStatus) => {
    mainWindow?.webContents.send('sdk-bridge-status', status);
  });

  ipcMain.handle('adb:clear-logcat', async (_, deviceId: string) => {
    return adbService.clearLogcat(deviceId);
  });

  // CPU handlers
  ipcMain.handle('adb:get-cpu', async (_, deviceId: string, packageName: string) => {
    return adbService.getCpuInfo(deviceId, packageName);
  });

  ipcMain.on('adb:start-cpu-monitor', (_, deviceId: string, packageName: string, interval?: number) => {
    adbService.startCpuMonitor(
      deviceId,
      packageName,
      clampPollInterval(interval, CPU_POLL_INTERVAL),
      (info: CpuInfo) => {
        mainWindow?.webContents.send('cpu-update', info);
      }
    );
  });

  ipcMain.on('adb:stop-cpu-monitor', () => {
    adbService.stopCpuMonitor();
  });

  // FPS handlers
  ipcMain.handle('adb:get-fps', async (_, deviceId: string, packageName: string) => {
    return adbService.getFpsInfo(deviceId, packageName);
  });

  ipcMain.on('adb:start-fps-monitor', (_, deviceId: string, packageName: string, interval?: number) => {
    adbService.startFpsMonitor(
      deviceId,
      packageName,
      clampPollInterval(interval, FPS_POLL_INTERVAL),
      (info: FpsInfo) => {
        mainWindow?.webContents.send('fps-update', info);
      }
    );
  });

  ipcMain.on('adb:stop-fps-monitor', () => {
    adbService.stopFpsMonitor();
  });

  // App management handlers
  ipcMain.handle('adb:list-apps', async (_, deviceId: string) => {
    return adbService.listApps(deviceId);
  });

  ipcMain.handle('adb:get-packages', async (_, deviceId: string, debuggableOnly?: boolean) => {
    return adbService.getPackages(deviceId, debuggableOnly);
  });

  ipcMain.handle('adb:launch-app', async (_, deviceId: string, packageName: string) => {
    return adbService.launchApp(deviceId, packageName);
  });

  ipcMain.handle('adb:kill-app', async (_, deviceId: string, packageName: string) => {
    return adbService.killApp(deviceId, packageName);
  });

  ipcMain.handle('adb:clear-app-data', async (_, deviceId: string, packageName: string) => {
    return adbService.clearAppData(deviceId, packageName);
  });

  // SDK messages from either transport look the same to the renderer and MCP.
  const forwardSdkMessages = (messages: SdkMessage[]) => {
    mcpStore.addSdkMessages(messages);
    mainWindow?.webContents.send('sdk-messages', messages);
  };
  adbService.on('sdk-messages', forwardSdkMessages);
  sdkBridge.on('messages', forwardSdkMessages);

  // App Metadata handlers
  ipcMain.handle('adb:get-app-metadata', async (_, deviceId: string, packageName: string) => {
    return adbService.getAppMetadata(deviceId, packageName);
  });

  // Screen Capture handlers
  ipcMain.handle('screen:take-screenshot', async (_, deviceId: string) => {
    return handleTakeScreenshot(deviceId);
  });

  ipcMain.handle('screen:start-recording', async (_, deviceId: string) => {
    return handleStartRecording(deviceId);
  });

  ipcMain.handle('screen:stop-recording', async (_, deviceId: string) => {
    return handleStopRecording(deviceId);
  });

  ipcMain.handle('screen:get-recording-state', async () => {
    return adbService.getRecordingState();
  });

  // Developer Options handlers
  ipcMain.handle('dev-options:get', async (_, deviceId: string) => {
    return adbService.getDeveloperOptions(deviceId);
  });

  ipcMain.handle('dev-options:set-layout-bounds', async (_, deviceId: string, enabled: boolean) => {
    return adbService.setLayoutBounds(deviceId, enabled);
  });

  ipcMain.handle('dev-options:set-gpu-overdraw', async (_, deviceId: string, mode: DeveloperOptions['gpuOverdraw']) => {
    return adbService.setGpuOverdraw(deviceId, mode);
  });

  ipcMain.handle('dev-options:set-animation-scale', async (_, deviceId: string, scale: number, type: 'window' | 'transition' | 'animator') => {
    return adbService.setAnimationScale(deviceId, scale, type);
  });

  ipcMain.handle('dev-options:set-show-touches', async (_, deviceId: string, enabled: boolean) => {
    return adbService.setShowTouches(deviceId, enabled);
  });

  ipcMain.handle('dev-options:set-pointer-location', async (_, deviceId: string, enabled: boolean) => {
    return adbService.setPointerLocation(deviceId, enabled);
  });

  // File Inspector handlers
  ipcMain.handle('files:list', async (_, deviceId: string, packageName: string, path: string) => {
    return adbService.listAppFiles(deviceId, packageName, path);
  });

  ipcMain.handle('files:read', async (_, deviceId: string, packageName: string, path: string) => {
    return adbService.readAppFile(deviceId, packageName, path);
  });

  ipcMain.handle('files:read-shared-prefs', async (_, deviceId: string, packageName: string) => {
    return adbService.readSharedPreferences(deviceId, packageName);
  });

  ipcMain.handle('files:list-databases', async (_, deviceId: string, packageName: string) => {
    return adbService.listDatabases(deviceId, packageName);
  });

  ipcMain.handle('files:query-database', async (_, deviceId: string, packageName: string, dbName: string, query: string) => {
    return adbService.queryDatabase(deviceId, packageName, dbName, query);
  });

  // Intent Tester handlers
  ipcMain.handle('intent:fire', async (_, deviceId: string, intent: IntentConfig) => {
    const result = await adbService.fireIntent(deviceId, intent);

    // Add to history
    const history = loadIntentHistory();
    history.push({
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      intent,
      timestamp: Date.now(),
      success: result.success,
      error: result.error,
    });
    saveIntentHistory(history);

    return result;
  });

  ipcMain.handle('intent:fire-deep-link', async (_, deviceId: string, uri: string) => {
    const result = await adbService.fireDeepLink(deviceId, uri);

    // Add to history with a simple intent representation
    const history = loadIntentHistory();
    const deepLinkIntent: IntentConfig = {
      id: `deeplink-${Date.now()}`,
      name: 'Deep Link',
      action: 'android.intent.action.VIEW',
      data: uri,
      extras: [],
      flags: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    history.push({
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      intent: deepLinkIntent,
      timestamp: Date.now(),
      success: result.success,
      error: result.error,
    });
    saveIntentHistory(history);

    return result;
  });

  ipcMain.handle('intent:save', async (_, intent: IntentConfig) => {
    const intents = loadSavedIntents();
    const existingIndex = intents.findIndex((i) => i.id === intent.id);
    if (existingIndex >= 0) {
      intents[existingIndex] = intent;
    } else {
      intents.push(intent);
    }
    saveSavedIntents(intents);
  });

  ipcMain.handle('intent:get-saved', async () => {
    return loadSavedIntents();
  });

  ipcMain.handle('intent:delete-saved', async (_, id: string) => {
    const intents = loadSavedIntents();
    const filtered = intents.filter((i) => i.id !== id);
    saveSavedIntents(filtered);
  });

  ipcMain.handle('intent:get-history', async () => {
    return loadIntentHistory();
  });

  ipcMain.handle('intent:clear-history', async () => {
    saveIntentHistory([]);
  });

  // App info handlers
  ipcMain.handle('app:get-adb-info', async () => {
    return getAdbInfo();
  });

  ipcMain.handle('app:get-java-info', async () => {
    return getJavaInfo();
  });

  // Battery handlers
  ipcMain.handle('adb:get-battery', async (_, deviceId: string) => {
    return adbService.getBatteryInfo(deviceId);
  });

  ipcMain.on('adb:start-battery-monitor', (_, deviceId: string, interval?: number) => {
    adbService.startBatteryMonitor(
      deviceId,
      clampPollInterval(interval, BATTERY_POLL_INTERVAL),
      (info: BatteryInfo) => {
        mainWindow?.webContents.send('battery-update', info);
      }
    );
  });

  ipcMain.on('adb:stop-battery-monitor', () => {
    adbService.stopBatteryMonitor();
  });

  // Crash logcat handlers
  ipcMain.on('adb:start-crash-logcat', (_, deviceId: string) => {
    try {
      mcpStore.setCrashStream(deviceId || null);
      adbService.startCrashLogcat(deviceId, (entry: CrashEntry) => {
        mcpStore.addCrash(deviceId, entry);
        mainWindow?.webContents.send('crash-entry', entry);
      });
    } catch (error) {
      console.error('Error starting crash logcat:', error);
    }
  });

  ipcMain.on('adb:stop-crash-logcat', () => {
    adbService.stopCrashLogcat();
    mcpStore.setCrashStream(null);
  });

  ipcMain.handle('adb:clear-crash-logcat', async (_, deviceId: string) => {
    return adbService.clearCrashLogcat(deviceId);
  });

  // Services handlers
  ipcMain.handle('adb:get-services', async (_, deviceId: string, packageName?: string) => {
    return adbService.getRunningServices(deviceId, packageName);
  });

  // Network stats handlers
  ipcMain.handle('adb:get-network-stats', async (_, deviceId: string, packageName?: string) => {
    return adbService.getNetworkStats(deviceId, packageName);
  });

  ipcMain.on('adb:start-network-stats-monitor', (_, deviceId: string, packageName: string, interval?: number) => {
    adbService.startNetworkStatsMonitor(
      deviceId,
      packageName,
      clampPollInterval(interval, NETWORK_STATS_POLL_INTERVAL),
      (stats: AppNetworkStats) => {
        mainWindow?.webContents.send('network-stats-update', stats);
      }
    );
  });

  ipcMain.on('adb:stop-network-stats-monitor', () => {
    adbService.stopNetworkStatsMonitor();
  });

  // Activity Stack handlers
  ipcMain.handle('adb:get-activity-stack', async (_, deviceId: string, packageName: string) => {
    return adbService.getActivityStack(deviceId, packageName);
  });

  // Job Scheduler handlers
  ipcMain.handle('adb:get-scheduled-jobs', async (_, deviceId: string, packageName?: string) => {
    return adbService.getScheduledJobs(deviceId, packageName);
  });

  // Alarm Monitor handlers
  ipcMain.handle('adb:get-scheduled-alarms', async (_, deviceId: string, packageName?: string) => {
    return adbService.getScheduledAlarms(deviceId, packageName);
  });

  // App Installation handlers
  ipcMain.handle('app:select-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Select APK or AAB File',
      filters: [
        { name: 'Android Apps', extensions: ['apk', 'aab'] },
        { name: 'APK Files', extensions: ['apk'] },
        { name: 'AAB Files', extensions: ['aab'] },
      ],
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const filePath = result.filePaths[0];
    const fileName = filePath.split('/').pop() || filePath.split('\\').pop() || 'unknown';
    const fileType = filePath.toLowerCase().endsWith('.aab') ? 'aab' : 'apk';

    try {
      const stats = fs.statSync(filePath);
      return {
        filePath,
        fileName,
        fileSize: stats.size,
        fileType,
      };
    } catch {
      return null;
    }
  });

  ipcMain.handle('app:install', async (event, deviceId: string, filePath: string, options: InstallOptions) => {
    const fileType = filePath.toLowerCase().endsWith('.aab') ? 'aab' : 'apk';

    const onProgress = (progress: InstallProgress) => {
      mainWindow?.webContents.send('install-progress', progress);
    };

    if (fileType === 'aab') {
      return adbService.installAab(deviceId, filePath, options, onProgress);
    } else {
      return adbService.installApk(deviceId, filePath, options, onProgress);
    }
  });

  ipcMain.handle('app:get-device-spec', async (_, deviceId: string) => {
    return adbService.getDeviceSpec(deviceId);
  });

  ipcMain.handle('app:check-java', async () => {
    return adbService.checkJavaAvailable();
  });

  ipcMain.handle('app:check-bundletool', async () => {
    const bundletoolPath = adbService.getBundletoolPath();
    return !!bundletoolPath;
  });

  ipcMain.handle('app:get-bundletool-info', async () => {
    const bundletoolPath = adbService.getBundletoolPath();
    if (!bundletoolPath) {
      return null;
    }
    return {
      path: bundletoolPath,
      version: '1.17.2', // Downloaded version
    };
  });

  ipcMain.handle('app:download-bundletool', async (_event) => {
    return adbService.downloadBundletool((percent, message) => {
      mainWindow?.webContents.send('bundletool-download-progress', { percent, message });
    });
  });

  ipcMain.handle('app:needs-bundletool-download', async () => {
    return adbService.needsBundletoolDownload();
  });

  // Bundle Analyzer handlers
  ipcMain.handle('bundle:analyze', async (_, filePath: string): Promise<BundleAnalysisResult> => {
    try {
      const analysis = await analyzeBundle(filePath);
      return { success: true, analysis };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to analyze bundle',
      };
    }
  });

  ipcMain.handle('bundle:extract-entry', async (_, bundlePath: string, entryPath: string) => {
    const fileName = entryPath.split('/').pop() || 'extracted-file';
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Extract File',
      defaultPath: fileName,
    });
    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true };
    }
    try {
      await extractBundleEntry(bundlePath, entryPath, result.filePath);
      return { success: true, savedPath: result.filePath };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to extract file',
      };
    }
  });

  ipcMain.handle('shell:open-external', async (_, url: string) => {
    const parsed = parseAllowedExternalUrl(url);
    if (!parsed) throw new Error('This external host is not allowed');
    await shell.openExternal(parsed.toString());
  });

  // Auto-updater handlers
  ipcMain.handle('updater:check', () => new Promise<UpdateCheckResult>((resolve) => {
    let settled = false;
    const finish = (result: UpdateCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      autoUpdater.off('update-available', onAvailable);
      autoUpdater.off('update-not-available', onNotAvailable);
      autoUpdater.off('error', onError);
      resolve(result);
    };
    const onAvailable = (info: { version: string }) => finish({ updateAvailable: true, version: info.version });
    const onNotAvailable = () => finish({ updateAvailable: false });
    const onError = (error: Error) => finish({ updateAvailable: false, error: error.message });
    // Never leave the renderer waiting forever if no updater event arrives.
    const timeout = setTimeout(() => finish({ updateAvailable: false, error: 'Update check timed out' }), 60_000);
    autoUpdater.once('update-available', onAvailable);
    autoUpdater.once('update-not-available', onNotAvailable);
    autoUpdater.once('error', onError);
    autoUpdater.checkForUpdates()
      .then((result) => {
        // electron-updater resolves null without emitting any event when the
        // app is not packaged (dev builds) or updates are otherwise disabled.
        if (!result) finish({ updateAvailable: false, error: 'Update checks are only available in the packaged app' });
      })
      .catch(onError);
  }));

  ipcMain.handle('updater:download', async () => {
    try {
      await autoUpdater.downloadUpdate();
      return { success: true };
    } catch (error) {
      console.error('Error downloading update:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  ipcMain.handle('updater:install', async () => {
    autoUpdater.quitAndInstall();
  });

  ipcMain.handle('updater:get-version', async () => {
    return app.getVersion();
  });

  ipcMain.handle('updater:get-settings', async () => {
    return loadUpdateSettings();
  });

  ipcMain.handle('updater:set-settings', async (_, settings: UpdateSettings) => {
    saveUpdateSettings(settings);
    autoUpdater.autoDownload = settings.autoDownload;
  });

  // ==================== Profiler Handlers ====================

  // Thread Monitor
  ipcMain.handle('profiler:get-threads', async (_, deviceId: string, packageName: string) => {
    return adbService.getThreads(deviceId, packageName);
  });

  ipcMain.on('profiler:start-thread-monitor', (_, deviceId: string, packageName: string, interval: number) => {
    adbService.startThreadMonitor(
      deviceId,
      packageName,
      clampPollInterval(interval, 1000),
      (snapshot: ThreadSnapshot) => {
        mainWindow?.webContents.send('thread-update', snapshot);
      }
    );
  });

  ipcMain.on('profiler:stop-thread-monitor', () => {
    adbService.stopThreadMonitor();
  });

  // GC Monitor
  ipcMain.on('profiler:start-gc-monitor', (_, deviceId: string, packageName: string) => {
    adbService.startGcMonitor(
      deviceId,
      packageName,
      (event: GcEvent) => {
        mainWindow?.webContents.send('gc-event', event);
      }
    );
  });

  ipcMain.on('profiler:stop-gc-monitor', () => {
    adbService.stopGcMonitor();
  });

  // Heap Dump
  ipcMain.handle('profiler:capture-heap-dump', async (_, deviceId: string, packageName: string) => {
    return adbService.captureHeapDump(deviceId, packageName, (status, progress) => {
      mainWindow?.webContents.send('heap-dump-progress', { id: '', status, progress });
    });
  });

  ipcMain.handle('profiler:analyze-heap-dump', async (_, filePath: string) => {
    return adbService.analyzeHeapDump(filePath);
  });

  ipcMain.handle('profiler:get-heap-instances', async (_, filePath: string, classId: number) => {
    return adbService.getHeapInstances(filePath, classId);
  });

  ipcMain.handle('profiler:delete-heap-dumps', (_, filePaths: string[]) => {
    adbService.deleteHeapDumps(Array.isArray(filePaths) ? filePaths : []);
  });

  ipcMain.handle('profiler:export-heap-report', async (_, report: string, defaultName: string) => {
    if (typeof report !== 'string' || report.length > 5 * 1024 * 1024) {
      throw new Error('Invalid heap report');
    }
    const safeName = typeof defaultName === 'string'
      ? defaultName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
      : 'heap-leak-report';
    const options: Electron.SaveDialogOptions = {
      title: 'Export Heap Leak Report',
      defaultPath: `${safeName || 'heap-leak-report'}.txt`,
      filters: [{ name: 'Text Report', extensions: ['txt'] }],
    };
    const result = mainWindow
      ? await dialog.showSaveDialog(mainWindow, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { success: false, canceled: true };
    fs.writeFileSync(result.filePath, report, 'utf8');
    return { success: true, path: result.filePath };
  });

  // Method Trace
  ipcMain.handle('profiler:start-method-trace', async (_, deviceId: string, packageName: string) => {
    return adbService.startMethodTrace(deviceId, packageName);
  });

  ipcMain.handle('profiler:stop-method-trace', async (_, deviceId: string, packageName: string) => {
    return adbService.stopMethodTrace(deviceId, packageName);
  });

  ipcMain.handle('profiler:cancel-method-trace', () => adbService.cancelMethodTrace());

  ipcMain.handle('profiler:analyze-method-trace', async (_, filePath: string) => {
    return adbService.analyzeMethodTrace(filePath);
  });

  // ==================== Scrcpy (Screen Mirror) Handlers ====================

  // Set up scrcpy state change listener
  scrcpyService.onState((state: ScrcpyState) => {
    if (state.isRunning) {
      mainWindow?.webContents.send('scrcpy-mirror-started', state);
    } else if (state.error) {
      mainWindow?.webContents.send('scrcpy-mirror-error', state.error);
    } else {
      mainWindow?.webContents.send('scrcpy-mirror-stopped');
    }
  });

  ipcMain.handle('scrcpy:check', async () => {
    return scrcpyService.isScrcpyAvailable();
  });

  ipcMain.handle('scrcpy:get-info', async () => {
    return scrcpyService.getScrcpyInfo();
  });

  ipcMain.handle('scrcpy:needs-download', async () => {
    return scrcpyService.needsScrcpyDownload();
  });

  ipcMain.handle('scrcpy:download', async () => {
    return scrcpyService.downloadScrcpy((percent, message) => {
      mainWindow?.webContents.send('scrcpy-download-progress', { percent, message });
    });
  });

  ipcMain.handle('scrcpy:start', async (_, deviceId: string, config: ScrcpyConfig) => {
    return scrcpyService.startMirror(deviceId, config);
  });

  ipcMain.handle('scrcpy:stop', async () => {
    await scrcpyService.stopMirror();
    return { success: true };
  });

  ipcMain.handle('scrcpy:get-state', async () => {
    return scrcpyService.getState();
  });

  ipcMain.handle('scrcpy:is-mirroring', async (_, deviceId?: string) => {
    return scrcpyService.isMirroring(deviceId);
  });

  // In-app mirroring (scrcpy server streamed into the renderer)
  registerMirrorIpcHandlers();

  // Emulators (AVD manager)
  registerEmulatorIpc(emulatorService, (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  });
}

function setupAutoUpdaterEvents(): void {
  autoUpdater.on('checking-for-update', () => {
    mainWindow?.webContents.send('updater:checking');
  });

  autoUpdater.on('update-available', (info) => {
    const updateInfo: UpdateInfo = {
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      releaseDate: info.releaseDate,
    };
    mainWindow?.webContents.send('updater:available', updateInfo);
  });

  autoUpdater.on('update-not-available', () => {
    mainWindow?.webContents.send('updater:not-available');
  });

  autoUpdater.on('download-progress', (progress) => {
    const updateProgress: UpdateProgress = {
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    };
    mainWindow?.webContents.send('updater:progress', updateProgress);
  });

  autoUpdater.on('update-downloaded', (info) => {
    const updateInfo: UpdateInfo = {
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      releaseDate: info.releaseDate,
    };
    mainWindow?.webContents.send('updater:downloaded', updateInfo);
  });

  autoUpdater.on('error', (error) => {
    mainWindow?.webContents.send('updater:error', error.message);
  });
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && !app.isPackaged) {
    app.dock?.setIcon(join(__dirname, '../../resources/icon.png'));
  }

  setupIpcHandlers();
  registerRnDevtoolsIpc();
  setupMcp();
  setupAutoUpdaterEvents();
  createWindow();
  createTray();

  // Auto-check for updates on startup (only in packaged app)
  if (app.isPackaged) {
    const updateSettings = loadUpdateSettings();
    autoUpdater.autoDownload = updateSettings.autoDownload;
    if (updateSettings.autoCheckOnStartup) {
      // Delay check slightly to allow window to load
      setTimeout(() => {
        autoUpdater.checkForUpdates().catch((error) => {
          console.error('Auto-update check failed:', error);
        });
      }, 3000);
    }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  stopRendererSessions();
  void scrcpyService.stopMirror();
  void stopAllMirrorSessions();

  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let quitCleanupStarted = false;
app.on('before-quit', (event) => {
  if (quitCleanupStarted) return;
  event.preventDefault();
  quitCleanupStarted = true;

  if (trayUpdateInterval) {
    clearInterval(trayUpdateInterval);
    trayUpdateInterval = null;
  }

  if (tray) {
    tray.destroy();
    tray = null;
  }

  // Cleanup is best-effort: a hung adb/scrcpy child must never keep the app from quitting.
  const cleanupTimeout = new Promise<void>((resolve) => setTimeout(resolve, 3000));
  void Promise.race([
    Promise.allSettled([
      adbService.stopAll(true),
      sdkBridge.detach(),
      // Kills avdmanager/sdkmanager; running emulators keep running.
      emulatorService.stopAll(),
      scrcpyService.stopMirror(),
      stopAllMirrorSessions(),
      mcpController?.stop() ?? Promise.resolve(),
    ]),
    cleanupTimeout,
  ])
    // Quit from a fresh task. When cleanup settles within this handler's
    // microtask checkpoint, a nested app.quit() runs inside Electron's first
    // Browser::Quit(), which then overwrites is_quitting_ with this handler's
    // preventDefault: the windows close as a non-quit and on macOS the app
    // keeps running without a window.
    .finally(() => setImmediate(() => app.quit()));
});
