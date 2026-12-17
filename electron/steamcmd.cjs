const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const { readZip } = require('./zip.cjs');
const { ARMA_APP_ID } = require('./paths.cjs');

const STEAMCMD_ZIP_URL = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip';

function getDefaultSteamCmdDir() {
  const appData = process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'PhoenixLauncher', 'steamcmd');
}

function findSteamCmdExe(armaDir) {
  const candidates = [
    armaDir ? path.join(armaDir, 'steamcmd', 'steamcmd.exe') : '',
    path.join(getDefaultSteamCmdDir(), 'steamcmd.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function downloadFile(url, destPath, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const req = https.get(url, { timeout: 30000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        resolve(downloadFile(res.headers.location, destPath, signal));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} при скачивании SteamCMD`));
      }
      const out = fs.createWriteStream(destPath);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      res.on('error', reject);
    });
    const onAbort = () => {
      req.destroy();
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new Error('Таймаут скачивания SteamCMD')));
    req.on('error', reject);
  });
}

async function ensureSteamCmd(armaDir, onProgress, signal) {
  const existing = findSteamCmdExe(armaDir);
  if (existing) return existing;

  const dir = getDefaultSteamCmdDir();
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(dir, 'steamcmd.zip');
  onProgress?.(12, 'Загрузка SteamCMD для скачивания модов…');
  await downloadFile(STEAMCMD_ZIP_URL, zipPath, signal);

  const entries = readZip(zipPath);
  for (const entry of entries) {
    const outPath = path.join(dir, path.basename(entry.name));
    fs.writeFileSync(outPath, entry.data);
  }
  try {
    fs.rmSync(zipPath, { force: true });
  } catch {
    /* ignore */
  }
  const exe = path.join(dir, 'steamcmd.exe');
  if (!fs.existsSync(exe)) throw new Error('Не удалось распаковать steamcmd.exe');
  return exe;
}

function resolveInstallBase(workshopDir, armaDir) {
  const norm = path.normalize(String(workshopDir || ''));
  const suffix = path.join('steamapps', 'workshop', 'content', ARMA_APP_ID);
  if (norm.toLowerCase().endsWith(suffix.toLowerCase())) {
    return norm.slice(0, norm.length - suffix.length).replace(/[\\\/]+$/, '');
  }
  return armaDir || getDefaultSteamCmdDir();
}

async function syncModsWithSteamCmd(mods, config, onProgress, signal, { from = 15, to = 88 } = {}) {
  if (!mods.length) return { ok: true };
  const armaDir = config.armaExe ? path.dirname(config.armaExe) : '';
  const exe = await ensureSteamCmd(armaDir, onProgress, signal);
  signal?.throwIfAborted?.();

  const installBase = resolveInstallBase(config.workshopDir, armaDir);
  fs.mkdirSync(installBase, { recursive: true });

  const scriptPath = path.join(path.dirname(exe), 'phoenix_workshop_sync.txt');
  const lines = [
    '@ShutdownOnFailedCommand 0',
    '@NoPromptForPassword 1',
    `force_install_dir "${installBase}"`,
    'login anonymous',
    ...mods.map((m) => `workshop_download_item ${ARMA_APP_ID} ${m.workshopId}`),
    'quit',
  ];
  fs.writeFileSync(scriptPath, lines.join('\r\n'), 'utf8');

  const modNames = new Map(mods.map((m) => [String(m.workshopId), m.name || m.workshopId]));
  let doneCount = 0;
  let currentMod = '';
  const failedIds = [];

  await new Promise((resolve, reject) => {
    const child = spawn(exe, ['+runscript', scriptPath], {
      cwd: path.dirname(exe),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onAbort = () => {
      try {
        child.kill();
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let buf = '';
    const handleLine = (line) => {
      const mDown = /Downloading item (\d+)/i.exec(line);
      if (mDown) {
        currentMod = modNames.get(mDown[1]) || mDown[1];
        const pct = from + ((to - from) * doneCount) / mods.length;
        onProgress?.(Math.round(pct), `SteamCMD: загрузка ${currentMod} (${doneCount}/${mods.length})…`);
      }
      const mOk = /Success\. Downloaded item (\d+)/i.exec(line);
      if (mOk) {
        doneCount++;
        const pct = from + ((to - from) * doneCount) / mods.length;
        onProgress?.(Math.min(to - 1, Math.round(pct)), `SteamCMD: установлено ${doneCount}/${mods.length}`);
      }
      const mErr = /ERROR! Download item (\d+) failed/i.exec(line);
      if (mErr) {
        failedIds.push(mErr[1]);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() || '';
      parts.forEach(handleLine);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => {});
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (buf) handleLine(buf);
      try {
        fs.rmSync(scriptPath, { force: true });
      } catch {
        /* ignore */
      }
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return reject(err);
      }
      resolve(code);
    });
  });

  if (failedIds.length && doneCount === 0) {
    return { ok: false, error: `SteamCMD не смог скачать моды (${failedIds.slice(0, 4).join(', ')}). Возможно, для них требуется авторизованный аккаунт Steam.` };
  }
  return { ok: true, failedIds };
}

module.exports = { syncModsWithSteamCmd, findSteamCmdExe };
