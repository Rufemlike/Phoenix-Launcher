const { app, BrowserWindow, ipcMain, shell, Notification, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const { loadPreset, resolvePresetPath } = require('./preset.cjs');
const { derivePathsFromArmaExe, validateGamePaths, detectGamePaths } = require('./paths.cjs');
const arma = require('./arma.cjs');
const { prepareAndLaunch, syncWorkshop } = require('./launch.cjs');
const { listPlayerProfiles, launchProfileName } = require('./arma-profiles.cjs');
const { queryServer, queryServerMods } = require('./a2s.cjs');
const { readCharacters } = require('./characters.cjs');
const { createHoloNet } = require('./holonet.cjs');
const { getSteamUser } = require('./steam-user.cjs');
const { getMenuRoles, startMenuPair, unlinkMenu } = require('./phx-api.cjs');
const { getSteamTicket, releaseSteamTicket } = require('./steam-ticket.cjs');
const { createUpdater } = require('./updater.cjs');
const { createNetCheck, NETCHECK_URL } = require('./netcheck.cjs');
const { SERVERS, LINKS } = require('./phx-config.cjs');
const { connectTeamSpeak, ensureTeamSpeak, ensureTfarPlugin, ts3Running } = require('./teamspeak.cjs');
const { createGameDownloader } = require('./game-downloader.cjs');

const APP_VERSION = require('../package.json').version;
const UPDATE_CHECK_MS = 3600 * 1000;   // раз в час (github.com/.../releases/latest - без лимита API)
let updater = null;

// Phoenix Launcher — отдельное хранилище, не пересекается со StarFront
app.setName('PhoenixLauncher');

const STORE_KEYS = new Set([
  'armaExe', 'steamPath', 'workshopDir', 'pathsConfigured', 'presetPath',
  'autoUpdate', 'screenMode', 'optimizedLaunch', 'profilingLaunch', 'keepLogs', 'tsAutoConnect', 'performancePreset', 'extraLaunchArgs', 'skipLogos',
  'activeProfileId', 'profileMode', 'playerName', 'selectedServer', 'soundsEnabled', 'minimizeOnLaunch', 'animationsEnabled',
  'netCheckOnStart', 'reserveProxy',
]);

const store = new Store({
  name: 'phoenix-launcher',
  defaults: {
    armaExe: '',
    steamPath: '',
    workshopDir: '',
    pathsConfigured: false,
    presetPath: '',
    screenMode: 'borderless',
    optimizedLaunch: false,
    // Phoenix: игра запускается profiling-сборкой (arma3_x64_profiling.exe, ветка Steam «profiling»)
    profilingLaunch: true,
    // обновления лаунчера из релизов GitHub: проверка при запуске и раз в 6 ч, скачивание в фоне
    autoUpdate: true,
    keepLogs: false,
    tsAutoConnect: true,
    performancePreset: 'high',
    extraLaunchArgs: '',
    skipLogos: false,
    activeProfileId: '',
    profileMode: 'game',
    playerName: '',
    selectedServer: 'farabad',
    soundsEnabled: true,
    minimizeOnLaunch: true,
    animationsEnabled: true,
    // чекер сети запускается только вручную кнопкой в интерфейсе
    reserveProxy: false,
    netCheckOnStart: false,
  },
});
// 1.2.4: TeamSpeak перед игрой включён по умолчанию, но electron-store уже записал старое значение по умолчанию (false)
// в phoenix-launcher.json - один раз включаем; выключенное потом вручную сохраняется
if (!store.get('tsAutoConnectMigrated')) {
  store.set('tsAutoConnect', true);
  store.set('tsAutoConnectMigrated', true);
}

let mainWindow = null;
let cachedMods = [];
let cachedPaths = null;
let pathsResolvedAt = 0;
let serversState = {};
let serverPollTimer = null;
let gameWatchTimer = null;
let pairPollTimer = null;
let armaRunningCache = { at: 0, value: false };
let appQuitting = false;
let launchControl = null;
let syncControl = null;
let holonet = null;
let netcheck = null;
let gameDownloader = null;
// моды, которые требует сервер (A2S_RULES): { [serverId]: { at, mods: [{ workshopId, name }] } }
const serverMods = { ...(store.get('serverMods') || {}) };
const MODS_REFRESH_MS = 5 * 60000;

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

let activeArmaPid = null;

function isArmaRunning(force = false) {
  if (!activeArmaPid) return false;
  return isPidRunning(activeArmaPid);
}

function isPidRunning(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function watchGameProcess(pid) {
  activeArmaPid = pid;
  if (gameWatchTimer) clearInterval(gameWatchTimer);
  let seenRunning = false;
  const startedAt = Date.now();
  gameWatchTimer = setInterval(() => {
    const running = isPidRunning(pid);
    if (running && !seenRunning) {
      seenRunning = true;
      send('launch-running');
    }
    if (seenRunning && !running) {
      clearInterval(gameWatchTimer);
      gameWatchTimer = null;
      activeArmaPid = null;
      send('launch-reset');
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
      return;
    }
    if (!seenRunning && Date.now() - startedAt > 120000) {
      clearInterval(gameWatchTimer);
      gameWatchTimer = null;
      activeArmaPid = null;
      send('launch-reset');
    }
  }, 3000);
}

// --- Пути к игре ---

function buildPathPayload({ armaExe, steamPath, workshopDir, acfPath, libraries }) {
  const validation = validateGamePaths({ armaExe, workshopDir });
  return { armaExe, steamPath, workshopDir, acfPath, libraries, pathsValid: validation.valid, pathErrors: validation.errors };
}

let ignoreExistingGame = process.env.PHX_FORCE_NO_GAME === '1';

async function ensurePaths(force = false) {
  if (ignoreExistingGame) {
    cachedPaths = buildPathPayload({ armaExe: '', steamPath: '', workshopDir: '', acfPath: '', libraries: [] });
    pathsResolvedAt = Date.now();
    return cachedPaths;
  }
  if (!force && cachedPaths && Date.now() - pathsResolvedAt < 60000) return cachedPaths;
  const resolved = await arma.autoResolvePaths({
    armaExe: store.get('armaExe'),
    steamPath: store.get('steamPath'),
    workshopDir: store.get('workshopDir'),
  });
  cachedPaths = buildPathPayload(resolved);
  // Первый запуск: если Steam и Arma нашлись сами — сразу сохраняем
  if (!store.get('pathsConfigured') && cachedPaths.pathsValid) {
    store.set('armaExe', cachedPaths.armaExe);
    store.set('steamPath', cachedPaths.steamPath);
    store.set('workshopDir', cachedPaths.workshopDir);
    store.set('pathsConfigured', true);
  }
  pathsResolvedAt = Date.now();
  return cachedPaths;
}

function getConfig() {
  const p = cachedPaths || {};
  return {
    armaExe: p.armaExe,
    steamPath: p.steamPath,
    workshopDir: p.workshopDir,
    acfPath: p.acfPath,
    libraries: p.libraries,
    playerName: launchProfileName(store.store, listPlayerProfiles()),
    screenMode: store.get('screenMode') || 'borderless',
    optimizedLaunch: store.get('optimizedLaunch') === true,
    profilingLaunch: store.get('profilingLaunch') !== false,
    keepLogs: store.get('keepLogs') === true,
    tsAutoConnect: store.get('tsAutoConnect') !== false,
    performancePreset: store.get('performancePreset') || 'high',
    extraLaunchArgs: store.get('extraLaunchArgs'),
    skipLogos: store.get('skipLogos') === true,
  };
}

// --- Пресет модов ---

function getPresetPath() {
  const custom = store.get('presetPath');
  if (custom && fs.existsSync(custom)) return custom;
  return resolvePresetPath({ cwd: process.cwd(), resources: process.resourcesPath, dirname: __dirname });
}

function loadModsList() {
  const presetPath = getPresetPath();
  if (!fs.existsSync(presetPath)) throw new Error(`Пресет не найден: ${presetPath}`);
  cachedMods = loadPreset(presetPath);
  return cachedMods;
}

// Моды для запуска: свой пресет игрока, иначе список, который требует сам сервер (A2S_RULES - всегда актуален,
// даже если Phoenix поменял сборку), иначе встроенный пресет. Имена - из пресета, если мод там есть.
function getModList(serverId = 'farabad') {
  if (!cachedMods.length) loadModsList();
  if (store.get('presetPath')) return { source: 'preset-custom', mods: cachedMods };
  const live = serverMods[serverId];
  // Кэш старых версий мог содержать только начало списка сервера.
  if (!live?.complete || !live.mods?.length) return { source: 'preset', mods: cachedMods };
  const names = new Map(cachedMods.map((m) => [m.workshopId, m.name]));
  return {
    source: 'server',
    at: live.at,
    mods: live.mods.map((m) => ({
      workshopId: m.workshopId,
      name: names.get(m.workshopId) || m.name,
      steamUrl: `https://steamcommunity.com/sharedfiles/filedetails/?id=${m.workshopId}`,
    })),
  };
}

async function refreshServerMods(force = false) {
  await Promise.all(
    SERVERS.map(async (s) => {
      const cached = serverMods[s.id];
      if (!force && cached?.complete && Date.now() - cached.at < MODS_REFRESH_MS) return;
      if (serversState[s.id] && serversState[s.id].status !== 'online') return;
      try {
        const mods = await queryServerMods(s.host, s.queryPort);
        if (mods.length) serverMods[s.id] = { at: Date.now(), mods, complete: true };
      } catch {}
    })
  );
  store.set('serverMods', serverMods);
}

function settingsPayload() {
  const p = cachedPaths || {};
  return {
    ...store.store,
    appVersion: APP_VERSION,
    presetPath: getPresetPath(),
    customPreset: Boolean(store.get('presetPath')),
    modCount: getModList().mods.length,
    modSource: getModList().source,
    paths: p,
    pathsValid: p.pathsValid === true,
    pathErrors: p.pathErrors || [],
    profilingInstalled: Boolean(p.armaExe) && arma.profilingAvailable({ armaExe: p.armaExe }),
    armaBranch: p.armaExe ? arma.armaBranch({ armaExe: p.armaExe }) : '',
    profiles: listPlayerProfiles().slice(0, 30),
    servers: SERVERS,
    links: LINKS,
  };
}

// --- Онлайн серверов (A2S) ---

async function pollServers() {
  const results = await Promise.all(SERVERS.map((s) => queryServer(s.host, s.queryPort)));
  SERVERS.forEach((s, i) => {
    serversState[s.id] = results[i];
  });
  send('servers-update', serversState);
  refreshServerMods().catch(() => {});
  return serversState;
}

function startServerPolling() {
  if (serverPollTimer) clearInterval(serverPollTimer);
  pollServers().catch(() => {});
  serverPollTimer = setInterval(() => pollServers().catch(() => {}), 10000);
}

// --- Аккаунт: Steam + роли меню Phoenix ---

async function getAccount(force = false) {
  const steam = await getSteamUser({ force });
  if (!steam) return { steam: null, roles: null };
  const roles = await getMenuRoles(steam.steamId);
  return {
    steam: { steamId: steam.steamId, personaName: steam.personaName || steam.accountName, avatarUrl: steam.avatarUrl || '' },
    roles,
  };
}

function stopPairPolling() {
  if (pairPollTimer) clearInterval(pairPollTimer);
  pairPollTimer = null;
  releaseSteamTicket();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 760,
    minWidth: 1100,
    minHeight: 680,
    frame: false,
    show: !process.env.PHX_SELFTEST,
    backgroundColor: '#140604',
    icon: path.join(__dirname, '..', 'public', 'assets', 'phoenix_emblem.png'),
    title: 'Phoenix Launcher',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.env.PHX_SELFTEST) require('./selftest.cjs').runSelfTest(app, mainWindow, process.env.PHX_SELFTEST);

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) mainWindow.loadURL(devUrl);
  else mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));

  // Ссылки из интерфейса — только во внешнем браузере
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (event) => {
    if (appQuitting || !isArmaRunning(true)) return;
    event.preventDefault();
    mainWindow.hide();
  });
}

// Один экземпляр: повторный запуск exe возвращает спрятанное окно (пока идёт игра)
// самопроверка (PHX_SELFTEST) идёт и рядом с открытым лаунчером
// после обновления (--after-update) прежний экземпляр ещё закрывается - подождать его до 10 с, а не выходить
function singleInstanceLock() {
  if (app.requestSingleInstanceLock()) return true;
  if (!process.argv.includes('--after-update')) return false;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 20; i++) {
    Atomics.wait(pause, 0, 0, 500);
    if (app.requestSingleInstanceLock()) return true;
  }
  return false;
}

if (!process.env.PHX_SELFTEST && !singleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

app.whenReady().then(async () => {
  try {
    loadModsList();
  } catch (e) {
    console.error(e);
  }
  await ensurePaths();
  require('./phx-api.cjs').configureReserve(() => store.get('reserveProxy') === true);
  holonet = createHoloNet(store, (feed) => send('holonet-update', feed));
  netcheck = createNetCheck({ onUpdate: (s) => send('netcheck-update', s), resolveProxy: (u) => require('electron').session.defaultSession.resolveProxy(u) });
  gameDownloader = createGameDownloader({
    store,
    onProgress: (s) => send('game-download-progress', s),
    onComplete: async ({ armaExe, workshopDir, steamPath }) => {
      ignoreExistingGame = false;
      store.set('armaExe', armaExe);
      store.set('workshopDir', workshopDir);
      store.set('steamPath', steamPath);
      store.set('pathsConfigured', true);
      await ensurePaths(true);
      send('settings-updated', settingsPayload());
    },
  });
  createWindow();
  mainWindow.webContents.once('did-finish-load', () => {
    startServerPolling();
    holonet.start();
  });
  updater = createUpdater({
    appVersion: APP_VERSION,
    onStatus: (s) => mainWindow?.webContents.send('update-status', s),
    isAutoEnabled: () => store.get('autoUpdate') !== false,
    updatesDir: path.join(app.getPath('userData'), 'updates'),
    packaged: app.isPackaged,
  });
  if (!process.env.PHX_SELFTEST) {
    setTimeout(() => updater.check(), 5000);
    setInterval(() => updater.check(), UPDATE_CHECK_MS);
  }
});

ipcMain.handle('get-update-status', () => updater?.getStatus() ?? { state: 'idle', current: APP_VERSION });
ipcMain.handle('check-update', () => updater?.check({ manual: true }));
ipcMain.handle('install-update', async () => {
  if (!updater) return { ok: false, error: 'Обновление недоступно' };
  appQuitting = true;
  const res = await updater.install(app);
  if (!res.ok) appQuitting = false;
  return res;
});

app.on('before-quit', () => {
  appQuitting = true;
  updater?.installOnQuit();
  if (serverPollTimer) clearInterval(serverPollTimer);
  if (gameWatchTimer) clearInterval(gameWatchTimer);
  stopPairPolling();
  holonet?.stop();
  launchControl?.abort();
  syncControl?.abort();
  gameDownloader?.pause();
});

app.on('window-all-closed', () => {
  if (!isArmaRunning(true)) app.quit();
});

// --- IPC ---

ipcMain.handle('get-settings', async () => {
  await ensurePaths();
  return settingsPayload();
});

ipcMain.handle('save-settings', async (_, next = {}) => {
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined && STORE_KEYS.has(key)) store.set(key, value);
  }
  if (next.extraLaunchArgs !== undefined) {
    store.set('extraLaunchArgs', String(next.extraLaunchArgs || '').trim());
  }
  if (next.activeProfileId !== undefined) {
    store.set('profileMode', next.activeProfileId ? 'selected' : 'game');
    const prof = listPlayerProfiles().find((p) => p.id === next.activeProfileId);
    store.set('playerName', prof ? prof.displayName : '');
  }
  return settingsPayload();
});

ipcMain.handle('get-servers', async () => (Object.keys(serversState).length ? serversState : pollServers()));
ipcMain.handle('refresh-servers', () => pollServers());

ipcMain.handle('get-mods', () => getModList().mods);

ipcMain.handle('check-mods', async (_, { force = false } = {}) => {
  if (force) await refreshServerMods(true).catch(() => {});
  const { mods } = getModList();
  await ensurePaths();
  const config = getConfig();
  if (!config.workshopDir) return mods.map((m) => ({ ...m, status: 'missing' }));
  return arma.checkMods(mods, config, { force });
});

// «Скачать» на вкладке «Моды»: подписка и загрузка через Steam API с прогрессом (без запуска игры)
ipcMain.handle('sync-mods', async () => {
  if (syncControl || launchControl) return { ok: false, error: 'Загрузка уже идёт' };
  syncControl = new AbortController();
  const { signal } = syncControl;
  try {
    await ensurePaths();
    await refreshServerMods();
    signal.throwIfAborted();
    const config = getConfig();
    const { mods } = getModList();
    const onProgress = (percent, message) => send('mods-sync-progress', { percent, message });
    const res = await syncWorkshop(mods, config, onProgress, signal, { from: 0, to: 100 });
    return { ok: res.ok, error: res.error, cancelled: res.cancelled };
  } catch (e) {
    return signal.aborted ? { ok: false, cancelled: true } : { ok: false, error: e.message || 'Ошибка загрузки модов' };
  } finally {
    syncControl = null;
    send('mods-sync-progress', null);
  }
});

ipcMain.handle('sync-mods-cancel', () => {
  syncControl?.abort();
  return { ok: true };
});

ipcMain.handle('launch', async (event, { serverId = null, profileName = '' } = {}) => {
  if (isArmaRunning(true)) {
    return { ok: false, error: 'Arma 3 уже запущена — закройте игру или переключитесь на неё.' };
  }
  if (launchControl) return { ok: false, error: 'Запуск уже идёт' };
  if (syncControl) return { ok: false, error: 'Идёт загрузка модов. Дождитесь её окончания.' };
  launchControl = new AbortController();
  const { signal } = launchControl;
  const server = serverId ? SERVERS.find((s) => s.id === serverId) : null;
  const progress = (percent, message) => event.sender.send('launch-progress', { percent, message });
  try {
    await ensurePaths();
    await refreshServerMods();
    signal.throwIfAborted();
    // TeamSpeak до игры (настройка «Подключаться к TeamSpeak при запуске игры»): ждём, пока клиент зайдёт на сервер,
    // иначе TFAR в игре стартует без TS. Не дождались (нет плагина ClientQuery / таймаут) - игра всё равно запускается.
    if (store.get('tsAutoConnect') !== false) {
      progress(1, 'Проверка плагина TFAR...');
      await checkTfarPlugin();
      signal.throwIfAborted();
      progress(2, 'Запуск TeamSpeak...');
      const ts = await ensureTeamSpeak(LINKS.teamspeak, { onStep: (m) => progress(3, m) });
      if (ts.ok) {
        progress(5, 'TeamSpeak подключён');
      } else {
        console.warn('[ts3] Не удалось подключиться к TeamSpeak:', ts.state, ts.detail || '');
        const msg = ts.state === 'not_found'
          ? 'TeamSpeak 3 не найден — запуск игры без TS3'
          : ts.state === 'launch_failed'
            ? 'Ошибка запуска TeamSpeak 3 — запуск игры без TS3'
            : 'TeamSpeak 3 не ответил — запуск игры';
        progress(5, msg);
        if (ts.state === 'launch_failed' && mainWindow && !mainWindow.isDestroyed()) {
          dialog.showMessageBox(mainWindow, {
            type: 'warning',
            title: 'TeamSpeak 3',
            message: 'Не удалось запустить TeamSpeak 3 (игра запускается без него)',
            detail: `${ts.detail || ''}\n\nПроверьте ассоциацию ts3server:// в реестре Windows или переустановите TeamSpeak 3.`.trim(),
            buttons: ['OK'],
          }).catch(() => {});
        }
      }
    }
    signal.throwIfAborted();
    // помощник Steam-билета (вход через Discord) держит сессию Steam как Arma 3 - закрыть до запуска игры
    releaseSteamTicket();
    const result = await prepareAndLaunch({
      mods: getModList(serverId || 'farabad').mods,
      config: getConfig(),
      server,
      profileName: profileName ? listPlayerProfiles().find(p => p.displayName === profileName)?.displayName || '' : '',
      onProgress: progress,
      signal,
    });
    if (result.ok) {
      watchGameProcess(result.pid);
      if (store.get('minimizeOnLaunch') !== false) setTimeout(() => mainWindow?.minimize(), 800);
    }
    return result;
  } catch (e) {
    return signal.aborted ? { ok: false, cancelled: true } : { ok: false, error: e.message || 'Ошибка запуска' };
  } finally {
    launchControl = null;
  }
});

ipcMain.handle('launch-cancel', () => {
  launchControl?.abort();
  return { ok: true };
});

// Персонажи меню Phoenix из профилей Arma (+ папка профиля, чтобы запустить игру под ним)
ipcMain.handle('get-characters', () => {
  try {
    const res = readCharacters();
    const profiles = listPlayerProfiles();
    return {
      ...res,
      chars: res.chars.map((c) => ({ ...c, profileId: profiles.find((p) => p.displayName === c.profile)?.id || '' })),
    };
  } catch (e) {
    return { ok: false, error: e.message, chars: [] };
  }
});

ipcMain.handle('get-holonet', async (_, { force = false } = {}) => {
  if (!holonet) return { posts: [] };
  if (force || !holonet.get()) return holonet.refresh();
  return holonet.get();
});

ipcMain.handle('get-account', (_, { force = false } = {}) => getAccount(force));

ipcMain.handle('netcheck-get', () => netcheck?.get() || null);
ipcMain.handle('netcheck-run', () => netcheck?.run() ?? { state: 'error', error: 'Проверка недоступна' });
// отдельная программа Phoenix NetCheck (исправления) - только страница скачивания в браузере
ipcMain.handle('netcheck-open', () => { shell.openExternal(NETCHECK_URL); return { ok: true }; });

// Привязка Discord к меню Phoenix: тот же путь, что у кнопки «Войти через Discord» в игре
ipcMain.handle('menu-pair-start', async () => {
  stopPairPolling();
  let steam = await getSteamUser({ force: true });
  // Steam-билет Arma 3: Steam подтверждает аккаунт сам (как в игре), без входа в Steam в браузере. Steam ID - того
  // аккаунта, в котором Steam сейчас запущен (loginusers.vdf может указать на другой). Не вышло - вход по-старому.
  const armaExe = getConfig().armaExe;
  const proof = armaExe ? await getSteamTicket(path.dirname(armaExe), { holdSeconds: 25 }) : { ok: false, error: 'no_arma' };
  if (proof.ok) {
    steam = { ...(steam && steam.steamId === proof.steamId ? steam : {}), steamId: proof.steamId };
  } else {
    console.warn('[pair] Steam ticket unavailable:', proof.error);
  }
  if (!steam) return { ok: false, error: 'Не найден аккаунт Steam. Запустите Steam и войдите.' };
  const pair = await startMenuPair(steam.steamId, proof.ok ? proof.ticket : '');
  if (!pair.ok) {
    releaseSteamTicket();
    return pair;
  }
  shell.openExternal(pair.url);
  // помощник с билетом живёт сам (25 с - phx_roleapi проверяет билет до 20 с) - здесь только таймер опроса
  if (pairPollTimer) clearInterval(pairPollTimer);
  const started = Date.now();
  pairPollTimer = setInterval(async () => {
    if (Date.now() - started > pair.expiresIn * 1000) {
      stopPairPolling();
      send('pair-status', { status: 'expired' });
      return;
    }
    const roles = await getMenuRoles(steam.steamId);
    if (roles.ok && roles.linked && !roles.pending) {
      stopPairPolling();
      // ключ лаунчера для «Выйти из аккаунта» (по SteamID)
      store.set('menuTokens', { ...(store.get('menuTokens') || {}), [steam.steamId]: pair.token });
      send('pair-status', { status: 'linked' });
      send('account-update', {
        steam: { steamId: steam.steamId, personaName: steam.personaName || steam.accountName, avatarUrl: steam.avatarUrl || '' },
        roles,
      });
      if (Notification.isSupported()) {
        new Notification({ title: 'Phoenix Launcher', body: 'Discord привязан к меню Phoenix' }).show();
      }
    }
  }, 4000);
  return { ok: true, code: pair.code, url: pair.url };
});

// «Выйти из аккаунта»: удалить привязку Discord на сервере ролей (ключом, полученным при входе в лаунчере)
ipcMain.handle('menu-logout', async () => {
  const steam = await getSteamUser({ force: true });
  if (!steam) return { ok: false, error: 'Не найден аккаунт Steam.' };
  const tokens = store.get('menuTokens') || {};
  const token = tokens[steam.steamId];
  if (!token) return { ok: false, noToken: true };
  const res = await unlinkMenu(steam.steamId, token);
  if (res.ok || res.noToken) {
    delete tokens[steam.steamId];
    store.set('menuTokens', tokens);
  }
  if (res.ok) send('account-update', await getAccount(true));
  return res;
});

ipcMain.handle('menu-pair-cancel', () => {
  stopPairPolling();
  return { ok: true };
});

// Плагин TFAR в TeamSpeak 3: нет или устарел - ставим из мода TFAR (Steam Workshop 894678801)
const TFAR_WORKSHOP_ID = '894678801';
async function checkTfarPlugin() {
  const mod = arma.locateModFolder(TFAR_WORKSHOP_ID, getConfig());
  const pkg = mod ? path.join(mod.folder, 'teamspeak', 'task_force_radio.ts3_plugin') : '';
  const wasRunning = ts3Running();
  const res = ensureTfarPlugin(pkg);
  if (res.state === 'installed' && wasRunning) {
    await dialog.showMessageBox(mainWindow, { type: 'info', title: 'TeamSpeak 3', message: 'Плагин TFAR установлен',
      detail: 'Перезапустите TeamSpeak 3, чтобы рация в игре заработала.', buttons: ['OK'] });
  } else if (res.state === 'locked') {
    await dialog.showMessageBox(mainWindow, { type: 'warning', title: 'TeamSpeak 3', message: 'Плагин TFAR устарел',
      detail: 'Закройте TeamSpeak 3 и нажмите «Подключиться» ещё раз - лаунчер обновит плагин.', buttons: ['OK'] });
  }
  return res;
}

// TeamSpeak 3 сразу на сервере Phoenix; нет клиента - предложить скачать (askIfMissing)
async function tsConnect(askIfMissing = true) {
  const res = await connectTeamSpeak(LINKS.teamspeak);
  if (res.ok || !askIfMissing) return res;
  if (res.error !== 'not_found') {
    console.error('[ts3] Ошибка запуска TeamSpeak:', res.detail || res.error);
    await dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'TeamSpeak 3',
      message: 'Не удалось запустить TeamSpeak 3',
      detail: `${res.detail || res.error}\n\nПроверьте ассоциацию ts3server:// в реестре Windows или переустановите TeamSpeak 3.`.trim(),
      buttons: ['OK'],
    });
    return res;
  }
  const r = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'TeamSpeak 3',
    message: 'TeamSpeak 3 не найден',
    detail: `Рация в игре (TFAR) работает только с TeamSpeak 3. Установите его и нажмите кнопку ещё раз.
Сервер: ${LINKS.teamspeakHost}`,
    buttons: ['Скачать TeamSpeak 3', 'Закрыть'],
    defaultId: 0,
    cancelId: 1,
  });
  if (r.response === 0) shell.openExternal('https://www.teamspeak.com/en/downloads/#ts3client');
  return res;
}

ipcMain.handle('ts-connect', () => tsConnect(true));

ipcMain.handle('open-url', (_, url) => {
  if (/^(https?|steam|ts3server):\/\//i.test(String(url || ''))) shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('open-folder', (_, target) => {
  const p = String(target || '');
  if (p && fs.existsSync(p)) shell.openPath(p);
  return { ok: true };
});

ipcMain.handle('auto-detect-paths', async () => {
  const detected = await detectGamePaths();
  const validation = validateGamePaths(detected);
  if (!validation.valid) return { success: false, errors: validation.errors, ...detected };
  store.set('armaExe', detected.armaExe);
  store.set('steamPath', detected.steamPath);
  store.set('workshopDir', detected.workshopDir);
  store.set('pathsConfigured', true);
  await ensurePaths(true);
  return { success: true, settings: settingsPayload() };
});

ipcMain.handle('pick-arma-exe', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выберите arma3_x64.exe',
    filters: [{ name: 'Arma 3', extensions: ['exe'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths?.[0]) return { success: false, canceled: true };
  const derived = derivePathsFromArmaExe(result.filePaths[0]);
  const validation = validateGamePaths(derived);
  if (!validation.valid) return { success: false, errors: validation.errors };
  store.set('armaExe', derived.armaExe);
  store.set('steamPath', derived.steamPath);
  store.set('workshopDir', derived.workshopDir);
  store.set('pathsConfigured', true);
  await ensurePaths(true);
  return { success: true, settings: settingsPayload() };
});

ipcMain.handle('pick-workshop-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выберите папку Workshop модов Arma 3 (…\\workshop\\content\\107410)',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths?.[0]) return { success: false, canceled: true };
  store.set('workshopDir', result.filePaths[0]);
  await ensurePaths(true);
  return { success: true, settings: settingsPayload() };
});

ipcMain.handle('pick-preset-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выберите HTML-пресет Arma 3',
    filters: [{ name: 'HTML preset', extensions: ['html'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths?.[0]) return { success: false, canceled: true };
  store.set('presetPath', result.filePaths[0]);
  try {
    loadModsList();
  } catch (e) {
    store.set('presetPath', '');
    loadModsList();
    return { success: false, error: e.message };
  }
  return { success: true, settings: settingsPayload() };
});

ipcMain.handle('reset-preset', () => {
  store.set('presetPath', '');
  loadModsList();
  return { success: true, settings: settingsPayload() };
});

ipcMain.handle('game-download-state', () => gameDownloader?.getState() || { phase: 'idle' });
ipcMain.handle('game-download-pick-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выберите папку для установки Arma 3',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
  return { canceled: false, dir: result.filePaths[0] };
});
ipcMain.handle('game-download-start', (_, targetDir) => {
  if (!gameDownloader) return { ok: false, error: 'Загрузчик не инициализирован' };
  return gameDownloader.start(targetDir);
});
ipcMain.handle('game-download-pause', () => gameDownloader?.pause() || { ok: false });
ipcMain.handle('game-download-resume', () => gameDownloader?.resume() || { ok: false });
ipcMain.handle('game-download-cancel', () => gameDownloader?.cancel() || { ok: false });

ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-close', () => {
  if (isArmaRunning(true) && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
    return;
  }
  mainWindow?.close();
});
