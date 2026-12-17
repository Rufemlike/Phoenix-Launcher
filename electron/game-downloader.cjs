const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const { GAME_DOWNLOAD } = require('./phx-config.cjs');

const UA = 'PhoenixLauncher-GameDownloader/1.0';

function decryptApiKey(enc) {
  const parts = String(enc || '').split(':');
  if (parts.length !== 3) return '';
  try {
    const key = crypto.createHash('sha256').update('PhoenixLauncher:DriveKey:v1').digest();
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function resolve7za() {
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, '7za.exe') : '';
  if (packaged && fs.existsSync(packaged)) return packaged;
  const dev = path.join(__dirname, '..', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
  if (fs.existsSync(dev)) return dev;
  return '';
}

function extractDriveId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const mPath = /\/d\/([a-zA-Z0-9_-]{10,})/.exec(s);
  if (mPath) return mPath[1];
  const mQuery = /[?&]id=([a-zA-Z0-9_-]{10,})/.exec(s);
  if (mQuery) return mQuery[1];
  return s;
}

function requestRaw(url, { headers = {}, signal, timeout = 20000, hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, { headers: { 'User-Agent': UA, ...headers }, timeout }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 6) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        resolve(requestRaw(nextUrl, { headers, signal, timeout, hops: hops + 1 }));
        return;
      }
      resolve(res);
    });
    const onAbort = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      req.destroy(err);
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new Error('Таймаут соединения')));
    req.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
  });
}

async function fetchJson(url, signal) {
  const res = await requestRaw(url, { headers: { Accept: 'application/json' }, signal, timeout: 15000 });
  const chunks = [];
  for await (const c of res) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(parseDriveError(res.statusCode, text));
  }
  return JSON.parse(text);
}

function parseDriveError(statusCode, bodyText) {
  let reason = '';
  let message = '';
  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed?.error;
    reason = err?.errors?.[0]?.reason || '';
    message = err?.message || '';
  } catch {
    /* ignore */
  }
  if (/quota|rateLimit|dailyLimit/i.test(reason) || /quota/i.test(message)) {
    return 'Google Drive: превышена квота скачивания файла. Попробуйте позже.';
  }
  if (statusCode === 404 || reason === 'notFound') {
    return 'Файл не найден на Google Drive (проверьте ID и доступ по ссылке).';
  }
  if (statusCode === 400 || reason === 'keyInvalid') {
    return 'Неверный Google Drive API key.';
  }
  if (statusCode === 403) {
    return message ? `Google Drive (403): ${message}` : 'Доступ к файлу на Google Drive запрещён (403).';
  }
  return message ? `HTTP ${statusCode}: ${message}` : `Ошибка загрузки (HTTP ${statusCode})`;
}

async function resolveManifest(signal) {
  let cfg = {
    apiKey: String(GAME_DOWNLOAD?.apiKey || decryptApiKey(GAME_DOWNLOAD?.apiKeyEnc) || '').trim(),
    manifestUrl: String(GAME_DOWNLOAD?.manifestUrl || '').trim(),
    files: Array.isArray(GAME_DOWNLOAD?.files) ? GAME_DOWNLOAD.files : [],
  };

  if (cfg.manifestUrl) {
    const remote = await fetchJson(cfg.manifestUrl, signal);
    if (remote?.apiKey) cfg.apiKey = String(remote.apiKey).trim();
    if (Array.isArray(remote?.files) && remote.files.length) cfg.files = remote.files;
  }

  if (!cfg.apiKey) {
    throw new Error('Загрузка игры не настроена: отсутствует Google Drive API key в phx-config.cjs (GAME_DOWNLOAD.apiKey).');
  }
  const files = cfg.files
    .map((f, idx) => ({
      id: extractDriveId(f?.id),
      name: String(f?.name || `arma3_part_${idx + 1}.zip`).trim(),
      size: Number(f?.size) || 0,
    }))
    .filter((f) => Boolean(f.id));

  if (!files.length) {
    throw new Error('Загрузка игры не настроена: список файлов GAME_DOWNLOAD.files пуст.');
  }

  // Подтягиваем точный размер и имя из Google Drive API, если size не задан
  for (const file of files) {
    if (file.size > 0 && file.name) continue;
    const metaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?fields=name,size&supportsAllDrives=true&key=${encodeURIComponent(cfg.apiKey)}`;
    const meta = await fetchJson(metaUrl, signal);
    if (meta?.name) file.name = path.basename(meta.name);
    if (meta?.size) file.size = Number(meta.size) || file.size;
  }

  return { apiKey: cfg.apiKey, files };
}

function findArmaExeInDir(rootDir) {
  const direct = path.join(rootDir, 'arma3_x64.exe');
  if (fs.existsSync(direct)) return direct;
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const nested = path.join(rootDir, entry.name, 'arma3_x64.exe');
      if (fs.existsSync(nested)) return nested;
    }
  } catch {
    /* ignore */
  }
  return '';
}

function archivesToExtract(filePaths) {
  const volumes = filePaths.filter((p) => /\.001$/i.test(p));
  if (volumes.length) return volumes;
  return filePaths;
}

function extractArchive(sevenZipExe, archivePath, targetDir, { onPercent, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const child = spawn(sevenZipExe, ['x', '-y', '-bsp1', `-o${targetDir}`, archivePath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const onAbort = () => {
      try {
        child.kill();
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const matches = chunk.match(/(\d{1,3})%/g);
      if (matches && matches.length) {
        const last = parseInt(matches[matches.length - 1], 10);
        if (!Number.isNaN(last)) onPercent?.(Math.min(100, last));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return reject(err);
      }
      if (code === 0) resolve();
      else reject(new Error(`Ошибка распаковки (код ${code})${stderr ? `: ${stderr.trim().slice(0, 180)}` : ''}`));
    });
  });
}

function extractRarWithTar(archivePath, targetDir, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const child = spawn('tar', ['-xf', archivePath, '-C', targetDir], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const onAbort = () => {
      try {
        child.kill();
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return reject(err);
      }
      if (code === 0) resolve();
      else reject(new Error(`Ошибка распаковки фикса (код ${code})${stderr ? `: ${stderr.trim().slice(0, 180)}` : ''}`));
    });
  });
}

async function downloadAndInstallFix({ repo, assetName, stagingDir, armaDir, signal, onStatus }) {
  if (!repo || !assetName) return;
  const url = `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(assetName)}`;
  const fixPath = path.join(stagingDir, assetName);
  onStatus?.(0, `Скачивание ${assetName} с GitHub…`);

  const res = await requestRaw(url, {
    headers: { Accept: 'application/octet-stream' },
    signal,
    timeout: 30000,
  });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`Не удалось скачать фикс ${assetName} (HTTP ${res.statusCode})`);
  }
  const total = Number(res.headers['content-length']) || 0;
  let got = 0;

  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(fixPath);
    const onAbort = () => {
      res.destroy();
      out.close(() => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    res.on('data', (chunk) => {
      got += chunk.length;
      if (total > 0) {
        const pct = Math.min(90, Math.round((got / total) * 90));
        onStatus?.(pct, `Скачивание ${assetName}: ${pct}%`);
      }
    });
    res.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      out.close(() => reject(e));
    });
    out.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      res.destroy();
      reject(e);
    });
    out.on('finish', () => {
      signal?.removeEventListener('abort', onAbort);
      out.close(resolve);
    });
    res.pipe(out);
  });

  onStatus?.(95, `Установка ${assetName}…`);
  if (/\.rar$/i.test(assetName)) {
    await extractRarWithTar(fixPath, armaDir, signal);
  } else {
    const sevenZipExe = resolve7za();
    if (!sevenZipExe) throw new Error('Не найден распаковщик 7za.exe');
    await extractArchive(sevenZipExe, fixPath, armaDir, { signal });
  }
}

function createGameDownloader({ store, onProgress, onComplete }) {
  let state = loadInitialState();
  let controller = null;
  let pauseRequested = false;
  let cancelRequested = false;
  let activePromise = null;

  function loadInitialState() {
    const savedDir = store.get('gameDownloadDir') || '';
    if (savedDir) {
      const stateFile = path.join(savedDir, '.phoenix-download', 'state.json');
      try {
        if (fs.existsSync(stateFile)) {
          const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          if (parsed && parsed.targetDir === savedDir) {
            return {
              ...parsed,
              phase: parsed.phase === 'downloading' || parsed.phase === 'extracting' ? 'paused' : parsed.phase,
              speedBytesPerSec: 0,
              etaSeconds: 0,
              message: parsed.phase === 'paused' || parsed.phase === 'downloading' ? 'Загрузка на паузе' : parsed.message || '',
            };
          }
        }
      } catch {
        /* ignore */
      }
    }
    return {
      phase: 'idle', // idle | downloading | paused | extracting | done | error
      targetDir: savedDir,
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      currentFile: '',
      fileIndex: 0,
      fileCount: 0,
      message: '',
      error: '',
    };
  }

  function persistState() {
    if (!state.targetDir) return;
    try {
      const staging = path.join(state.targetDir, '.phoenix-download');
      fs.mkdirSync(staging, { recursive: true });
      fs.writeFileSync(path.join(staging, 'state.json'), JSON.stringify(state, null, 2));
    } catch {
      /* ignore */
    }
  }

  function emit(patch = {}, persist = false) {
    state = { ...state, ...patch };
    if (persist) persistState();
    onProgress?.(state);
  }

  async function downloadSingleFile({ apiKey, file, stagingDir, signal, onChunk }) {
    const finalPath = path.join(stagingDir, file.name);
    const partPath = `${finalPath}.part`;

    if (fs.existsSync(finalPath)) {
      const sz = fs.statSync(finalPath).size;
      if (!file.size || sz === file.size) {
        return { path: finalPath, bytes: sz, skipped: true };
      }
      fs.rmSync(finalPath, { force: true });
    }

    let offset = 0;
    if (fs.existsSync(partPath)) {
      offset = fs.statSync(partPath).size;
      if (file.size && offset >= file.size) {
        fs.renameSync(partPath, finalPath);
        return { path: finalPath, bytes: offset, skipped: true };
      }
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media&acknowledgeAbuse=true&supportsAllDrives=true&key=${encodeURIComponent(apiKey)}`;
    const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
    const res = await requestRaw(url, { headers, signal, timeout: 30000 });

    if (res.statusCode === 416 && file.size && offset >= file.size) {
      res.resume();
      fs.renameSync(partPath, finalPath);
      return { path: finalPath, bytes: offset, skipped: true };
    }

    if (res.statusCode !== 200 && res.statusCode !== 206) {
      const errChunks = [];
      for await (const c of res) errChunks.push(c);
      throw new Error(parseDriveError(res.statusCode, Buffer.concat(errChunks).toString('utf8')));
    }

    const append = res.statusCode === 206 && offset > 0;
    if (!append) offset = 0;

    if (!file.size) {
      const contentLength = Number(res.headers['content-length']) || 0;
      if (contentLength > 0) file.size = offset + contentLength;
    }

    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
      let currentBytes = offset;
      let closed = false;

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        res.destroy();
        out.close(() => {
          if (!closed) {
            closed = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }
        });
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      res.on('data', (chunk) => {
        currentBytes += chunk.length;
        onChunk?.(currentBytes, file.size);
      });
      res.on('error', (err) => {
        cleanup();
        out.close(() => {
          if (!closed) {
            closed = true;
            reject(err);
          }
        });
      });
      out.on('error', (err) => {
        cleanup();
        res.destroy();
        if (!closed) {
          closed = true;
          reject(err);
        }
      });
      out.on('finish', () => {
        cleanup();
        out.close(() => {
          if (!closed) {
            closed = true;
            resolve();
          }
        });
      });
      res.pipe(out);
    });

    const finalSize = fs.statSync(partPath).size;
    if (file.size && finalSize < file.size) {
      throw new Error(`Файл ${file.name} скачался не полностью (${finalSize} из ${file.size} байт)`);
    }
    fs.renameSync(partPath, finalPath);
    return { path: finalPath, bytes: finalSize, skipped: false };
  }

  async function run(targetDir) {
    const dest = path.normalize(String(targetDir || state.targetDir || '').trim());
    if (!dest) throw new Error('Укажите папку для установки Arma 3');

    fs.mkdirSync(dest, { recursive: true });
    const stagingDir = path.join(dest, '.phoenix-download');
    fs.mkdirSync(stagingDir, { recursive: true });

    store.set('gameDownloadDir', dest);
    pauseRequested = false;
    cancelRequested = false;
    controller = new AbortController();
    const signal = controller.signal;

    emit({
      phase: 'downloading',
      targetDir: dest,
      error: '',
      message: 'Получение списка файлов с Google Drive…',
    }, true);

    try {
      const { apiKey, files } = await resolveManifest(signal);
      const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);

      // Подсчитываем уже скачанное на диске (для корректного прогресса при возобновлении)
      const existingBytes = files.map((f) => {
        const finalPath = path.join(stagingDir, f.name);
        const partPath = `${finalPath}.part`;
        if (fs.existsSync(finalPath)) return fs.statSync(finalPath).size;
        if (fs.existsSync(partPath)) return fs.statSync(partPath).size;
        return 0;
      });

      let completedBase = 0;
      let lastReportAt = 0;
      let speedSampleAt = Date.now();
      let speedSampleBytes = existingBytes.reduce((a, b) => a + b, 0);
      let speedBps = 0;

      const downloadedPaths = [];
      for (let i = 0; i < files.length; i++) {
        signal.throwIfAborted?.();
        const file = files[i];
        completedBase = existingBytes.slice(0, i).reduce((a, b) => a + b, 0);

        emit({
          phase: 'downloading',
          fileIndex: i + 1,
          fileCount: files.length,
          currentFile: file.name,
          totalBytes,
          downloadedBytes: completedBase + existingBytes[i],
          percent: totalBytes > 0 ? Math.min(99, Math.round(((completedBase + existingBytes[i]) / totalBytes) * 100)) : 0,
          message: `Скачивание ${file.name} (${i + 1}/${files.length})…`,
        }, true);

        const res = await downloadSingleFile({
          apiKey,
          file,
          stagingDir,
          signal,
          onChunk(fileBytes) {
            existingBytes[i] = fileBytes;
            const now = Date.now();
            if (now - lastReportAt < 350) return;
            const totalDone = completedBase + fileBytes;
            const dt = (now - speedSampleAt) / 1000;
            if (dt >= 0.8) {
              const inst = Math.max(0, (totalDone - speedSampleBytes) / dt);
              speedBps = speedBps > 0 ? speedBps * 0.65 + inst * 0.35 : inst;
              speedSampleAt = now;
              speedSampleBytes = totalDone;
            }
            const remaining = Math.max(0, totalBytes - totalDone);
            const eta = speedBps > 0 ? Math.round(remaining / speedBps) : 0;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((totalDone / totalBytes) * 100)) : 0;
            lastReportAt = now;
            emit({
              phase: 'downloading',
              downloadedBytes: totalDone,
              totalBytes,
              percent,
              speedBytesPerSec: Math.round(speedBps),
              etaSeconds: eta,
              currentFile: file.name,
              fileIndex: i + 1,
              fileCount: files.length,
              message: `Скачивание ${file.name} (${i + 1}/${files.length})…`,
            });
          },
        });
        existingBytes[i] = res.bytes;
        downloadedPaths.push(res.path);
      }

      // Распаковка архивов
      const sevenZipExe = resolve7za();
      if (!sevenZipExe) {
        throw new Error('Не найден распаковщик 7za.exe');
      }
      const archives = archivesToExtract(downloadedPaths);
      for (let i = 0; i < archives.length; i++) {
        const archive = archives[i];
        emit({
          phase: 'extracting',
          percent: 0,
          speedBytesPerSec: 0,
          etaSeconds: 0,
          currentFile: path.basename(archive),
          fileIndex: i + 1,
          fileCount: archives.length,
          message: `Распаковка ${path.basename(archive)} (${i + 1}/${archives.length})…`,
        }, true);

        await extractArchive(sevenZipExe, archive, dest, {
          signal,
          onPercent(pct) {
            const overall = Math.round(((i + pct / 100) / archives.length) * 100);
            emit({
              phase: 'extracting',
              percent: overall,
              message: `Распаковка ${path.basename(archive)}: ${pct}%`,
            });
          },
        });
      }

      const armaExe = findArmaExeInDir(dest);
      if (!armaExe) {
        throw new Error('Архив распакован, но arma3_x64.exe не найден в выбранной папке.');
      }
      const armaDir = path.dirname(armaExe);

      // Скачивание и установка фикса с GitHub Releases
      if (GAME_DOWNLOAD?.fixRepo && GAME_DOWNLOAD?.fixAsset) {
        await downloadAndInstallFix({
          repo: GAME_DOWNLOAD.fixRepo,
          assetName: GAME_DOWNLOAD.fixAsset,
          stagingDir,
          armaDir,
          signal,
          onStatus(pct, message) {
            emit({
              phase: 'extracting',
              percent: pct,
              currentFile: GAME_DOWNLOAD.fixAsset,
              message,
            });
          },
        });
      }

      const workshopDir = path.join(armaDir, 'steamapps', 'workshop', 'content', '107410');
      fs.mkdirSync(workshopDir, { recursive: true });

      // Очищаем временные архивы после успешной распаковки
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      store.set('gameDownloadDir', '');

      emit({
        phase: 'done',
        percent: 100,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        message: 'Arma 3 установлена и готова к запуску',
        error: '',
      });

      await onComplete?.({ armaExe, workshopDir, steamPath: armaDir });
      return { ok: true, armaExe, workshopDir };
    } catch (err) {
      if (err?.name === 'AbortError' || signal.aborted) {
        if (cancelRequested) {
          try {
            fs.rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
          store.set('gameDownloadDir', '');
          emit({
            phase: 'idle',
            targetDir: '',
            percent: 0,
            downloadedBytes: 0,
            totalBytes: 0,
            speedBytesPerSec: 0,
            etaSeconds: 0,
            currentFile: '',
            fileIndex: 0,
            fileCount: 0,
            message: '',
            error: '',
          });
          return { ok: false, cancelled: true };
        }
        if (pauseRequested) {
          emit({
            phase: 'paused',
            speedBytesPerSec: 0,
            etaSeconds: 0,
            message: 'Загрузка приостановлена',
          }, true);
          return { ok: false, paused: true };
        }
      }
      const msg = err?.message || 'Ошибка загрузки Arma 3';
      emit({
        phase: 'error',
        speedBytesPerSec: 0,
        etaSeconds: 0,
        error: msg,
        message: msg,
      }, true);
      return { ok: false, error: msg };
    } finally {
      controller = null;
      activePromise = null;
    }
  }

  return {
    getState: () => state,
    start(targetDir) {
      if (activePromise) return activePromise;
      activePromise = run(targetDir);
      return activePromise;
    },
    pause() {
      if (!controller) return { ok: false };
      pauseRequested = true;
      controller.abort();
      return { ok: true };
    },
    resume() {
      if (activePromise) return activePromise;
      if (!state.targetDir) return Promise.resolve({ ok: false, error: 'Нет приостановленной загрузки' });
      activePromise = run(state.targetDir);
      return activePromise;
    },
    cancel() {
      cancelRequested = true;
      if (controller) {
        controller.abort();
        return { ok: true };
      }
      if (state.targetDir) {
        try {
          fs.rmSync(path.join(state.targetDir, '.phoenix-download'), { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      store.set('gameDownloadDir', '');
      emit({
        phase: 'idle',
        targetDir: '',
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        currentFile: '',
        fileIndex: 0,
        fileCount: 0,
        message: '',
        error: '',
      });
      return { ok: true };
    },
  };
}

module.exports = { createGameDownloader, extractDriveId, resolve7za };
