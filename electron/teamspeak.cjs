// TeamSpeak Phoenix: запуск именно TeamSpeak 3 (рация TFAR работает только с ним) сразу с адресом сервера.
// Ссылку ts3server:// Windows может отдавать новому TeamSpeak (5/6) или удалённому клиенту - тогда ничего не происходит,
// поэтому ищем ts3client_win64.exe сами: Program Files, реестр (деинсталляторы, обработчик ts3file), профиль.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// путь к клиенту запоминаем: опрос диска занимает доли секунды
let ts3ExeCache = null;
function findTs3Client() {
  if (ts3ExeCache && fs.existsSync(ts3ExeCache)) return ts3ExeCache;
  ts3ExeCache = findTs3ClientUncached();
  return ts3ExeCache;
}

function findTs3ClientUncached() {
  const candidates = [
    'C:\\Program Files\\TeamSpeak 3 Client\\ts3client_win64.exe',
    'C:\\Program Files (x86)\\TeamSpeak 3 Client\\ts3client_win32.exe',
    'C:\\Program Files\\TeamSpeak 3 Client\\ts3client_win32.exe',
    path.join(process.env.LOCALAPPDATA || '', 'TeamSpeak 3 Client', 'ts3client_win64.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'TeamSpeak 3 Client', 'ts3client_win64.exe'),
  ];
  for (const drive of ['D', 'E', 'F', 'G']) {
    candidates.push(`${drive}:\\Program Files\\TeamSpeak 3 Client\\ts3client_win64.exe`);
    candidates.push(`${drive}:\\Program Files (x86)\\TeamSpeak 3 Client\\ts3client_win32.exe`);
    candidates.push(`${drive}:\\TeamSpeak 3 Client\\ts3client_win64.exe`);
  }
  return candidates.find((p) => {
    try {
      return p && fs.existsSync(p);
    } catch {
      return false;
    }
  }) || null;
}

// { ok: true, exe, method } | { ok: false, error: 'not_found'|'launch_failed', detail, exe? }
function spawnDetached(exe, args) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      resolve(err || null);
    };
    try {
      const child = spawn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', done);
      child.once('spawn', () => {
        child.unref();
        done(null);
      });
    } catch (e) {
      done(e);
    }
  });
}

async function connectTeamSpeak(url) {
  const exe = findTs3Client();
  if (!exe) return { ok: false, error: 'not_found', detail: 'Клиент TeamSpeak 3 не найден в стандартных папках.' };
  if (await tsConnectViaQuery(url)) return { ok: true, exe, method: 'clientquery' };
  // Прямой запуск клиента. Старой 3.1.x в профиле нужны права администратора - spawn тогда даёт EACCES (25.10):
  // ошибка ловится, и ссылку ts3server:// открывает Windows (ShellExecute сам спросит UAC). Без PowerShell -
  // скрытый PowerShell антивирусы (Kaspersky PDM) считают признаком вредоноса.
  const spawnErr = await spawnDetached(exe, [url]);
  if (!spawnErr) return { ok: true, exe, method: 'spawn' };

  const { shell } = require('electron');
  let shellErr = null;
  try {
    await shell.openExternal(url);
    return { ok: true, exe, method: 'shell' };
  } catch (e) {
    shellErr = e;
  }

  // Если ассоциация ts3server:// в реестре сломана (0x483 / 0x800401F5), запускаем сам exe через ShellExecute (openPath)
  const openPathErr = await shell.openPath(exe).catch((e) => e?.message || String(e));
  if (!openPathErr) return { ok: true, exe, method: 'openPath' };

  const parts = [
    `Прямой запуск (${exe}): ${spawnErr.code || spawnErr.message || spawnErr}`,
    `Запуск через ts3server:// (реестр): ${shellErr?.message || shellErr}`,
    `Запуск через ShellExecute (openPath): ${openPathErr}`,
  ];
  return { ok: false, error: 'launch_failed', detail: parts.join('\n'), exe };
}

// ---- ClientQuery (плагин clientquery TS3, 127.0.0.1:25639): подключён ли клиент к серверу ----
// ключ API клиент сам пишет в %APPDATA%\TS3Client\clientquery.ini (api_key=...)
const net = require('net');

function clientQueryKey() {
  try {
    const ini = fs.readFileSync(path.join(process.env.APPDATA || '', 'TS3Client', 'clientquery.ini'), 'utf8');
    const m = ini.match(/^\s*api_key\s*=\s*([A-Z0-9-]+)/im);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function ts3QueryEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/\//g, '\\/').replace(/ /g, '\\s').replace(/\|/g, '\\p');
}

function parseTs3ServerTarget(url) {
  try {
    const u = new URL(url);
    const port = u.searchParams.get('port') || u.port;
    const address = port ? `${u.hostname}:${port}` : u.hostname;
    const password = u.searchParams.get('password') || '';
    return { address, password };
  } catch {
    return { address: '', password: '' };
  }
}

function withClientQuery(fn, timeoutMs = 3000) {
  const key = clientQueryKey();
  return new Promise((resolve) => {
    const sock = net.connect(25639, '127.0.0.1');
    let buf = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    // команды по очереди: ответ каждой заканчивается строкой «error id=...»
    const queue = [];
    let pending = null;
    const send = (cmd) => new Promise((res) => { queue.push({ cmd, res }); pump(); });
    const pump = () => {
      if (pending || !queue.length || !ready) return;
      pending = queue.shift();
      sock.write(pending.cmd + '\n');
    };
    let ready = false;
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (!ready) {
        if (!/selected schandlerid=\d+/.test(buf)) return;
        ready = true;
        buf = '';
        pump();
        return;
      }
      const m = buf.match(/error id=(\d+)[^\n]*/);
      if (!m || !pending) return;
      const body = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const p = pending;
      pending = null;
      p.res({ id: Number(m[1]), body });
      pump();
    });
    sock.on('error', () => finish(null));
    sock.on('close', () => finish(null));
    (async () => {
      try {
        if (key && (await send(`auth apikey=${key}`)).id !== 0) return finish(null);
        finish(await fn(send));
      } catch {
        finish(null);
      }
    })();
  });
}

// число вкладок TS3, подключённых к серверу; null - ClientQuery недоступен (клиент не запущен / нет плагина или ключа)
function tsConnectedCount(timeoutMs = 3000) {
  return withClientQuery(async (send) => {
    const list = await send('serverconnectionhandlerlist');
    if (list.id !== 0) return null;
    const ids = [...list.body.matchAll(/schandlerid=(\d+)/g)].map((x) => x[1]);
    let n = 0;
    for (const id of ids) {
      if ((await send(`use schandlerid=${id}`)).id !== 0) continue;
      if ((await send('whoami')).id === 0) n++;   // не подключена - error id=1794 not connected
    }
    return n;
  }, timeoutMs);
}

async function tsConnectViaQuery(url, timeoutMs = 3000) {
  const { address, password } = parseTs3ServerTarget(url);
  if (!address) return false;
  const ok = await withClientQuery(async (send) => {
    const list = await send('serverconnectionhandlerlist');
    if (list.id !== 0) return false;
    const ids = [...list.body.matchAll(/schandlerid=(\d+)/g)].map((x) => x[1]);
    if (ids.length) await send(`use schandlerid=${ids[0]}`);
    const cmd = password ? `connect address=${address} password=${ts3QueryEscape(password)}` : `connect address=${address}`;
    const res = await send(cmd);
    return res.id === 0;
  }, timeoutMs);
  return Boolean(ok);
}

// TeamSpeak перед игрой: уже на сервере - сразу; иначе запустить клиент и ждать подключения (до timeoutMs).
// onStep(message) - текст для полосы запуска. { ok, state: 'connected'|'already'|'timeout'|'no_query'|'not_found'|'launch_failed', detail? }
async function ensureTeamSpeak(url, { timeoutMs = 90000, onStep = () => {} } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if ((await tsConnectedCount()) > 0) return { ok: true, state: 'already' };
  if ((await tsConnectedCount(1500)) > 0) return { ok: true, state: 'already' };
  onStep('Запуск TeamSpeak...');
  // Если клиент уже запущен (например, вручную), пробуем подключиться через ClientQuery без перезапуска exe
  let res = (await tsConnectViaQuery(url)) ? { ok: true, method: 'clientquery' } : await connectTeamSpeak(url);
  const res = await connectTeamSpeak(url);
  if (!res.ok) return { ok: false, state: res.error === 'not_found' ? 'not_found' : 'launch_failed', detail: res.detail };
  const t0 = Date.now();
  let seenQuery = false;
  let queryConnectSent = res.method === 'clientquery';
  let lastConnectAt = res.method === 'clientquery' ? t0 : 0;
  while (Date.now() - t0 < timeoutMs) {
    await sleep(1500);
    const n = await tsConnectedCount();
    await sleep(800);
    const n = await tsConnectedCount(1500);
    if (n !== null) {
      seenQuery = true;
      if (n > 0) return { ok: true, state: 'connected' };
      if (!queryConnectSent && res.method === 'openPath') {
        queryConnectSent = true;
        await tsConnectViaQuery(url);
      if ((res.method === 'openPath' || res.method === 'clientquery') && Date.now() - lastConnectAt > 6000) {
        lastConnectAt = Date.now();
        await tsConnectViaQuery(url, 1500);
      }
    }
    // клиент запущен, а ClientQuery так и не ответил (плагин выключен) - не держим игру дольше 20 с
    if (!seenQuery && Date.now() - t0 > 20000) return { ok: false, state: 'no_query' };
    onStep(seenQuery ? 'Подключение к серверу TeamSpeak...' : 'Запуск TeamSpeak...');
  }
  return { ok: false, state: 'timeout' };
}

// ---- плагин TFAR для TeamSpeak 3: из мода TFAR (teamspeak\task_force_radio.ts3_plugin = zip с plugins\...) ----
const crypto = require('crypto');
const { readZip } = require('./zip.cjs');

// папка настроек TS3: портативная установка держит её рядом с клиентом (config\), обычная - %APPDATA%\TS3Client
function ts3ConfigDir(exe) {
  if (exe) {
    const c = path.join(path.dirname(exe), 'config');
    if (fs.existsSync(path.join(c, 'settings.db'))) return c;
  }
  return path.join(process.env.APPDATA || '', 'TS3Client');
}

function fileHash(f) {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
  } catch {
    return '';
  }
}

// файлы plugins\... из пакета (zip читается в памяти - без PowerShell и временной папки)
function packagePlugins(pkg) {
  return readZip(pkg)
    .filter((e) => /^plugins\//i.test(e.name))
    .map((e) => ({ rel: e.name.slice('plugins/'.length), data: e.data }))
    // только файлы внутри plugins\: без «..» и абсолютных путей
    .filter((e) => e.rel && !e.rel.split('/').some((s) => s === '..' || s === '') && !/^[a-z]:/i.test(e.rel));
}

// Есть такой же TFAR_win64.dll - ничего не делаем; нет / другой - копируем plugins\ из пакета в настройки TS3.
// { state: 'ok'|'installed'|'no_package'|'no_client'|'locked'|'error', running }
function ensureTfarPlugin(pkg) {
  const exe = findTs3Client();
  if (!exe) return { state: 'no_client' };
  if (!pkg || !fs.existsSync(pkg)) return { state: 'no_package' };
  const plugins = path.join(ts3ConfigDir(exe), 'plugins');
  let files;
  try {
    files = packagePlugins(pkg);
  } catch {
    return { state: 'error' };
  }
  const dll = files.find((f) => f.rel.toLowerCase() === 'tfar_win64.dll');
  if (!dll) return { state: 'error' };
  const want = crypto.createHash('sha1').update(dll.data).digest('hex');
  if (want === fileHash(path.join(plugins, 'TFAR_win64.dll'))) return { state: 'ok' };
  try {
    for (const f of files) {
      const dst = path.join(plugins, ...f.rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, f.data);
    }
  } catch (e) {
    // старый TFAR_win64.dll загружен запущенным TeamSpeak - заменить нельзя
    return { state: /EBUSY|EPERM|EACCES/.test(e.code || '') ? 'locked' : 'error' };
  }
  return { state: 'installed' };
}

function ts3Running() {
  return false;
}

module.exports = { findTs3Client, connectTeamSpeak, tsConnectedCount, ensureTeamSpeak, ensureTfarPlugin, ts3Running };
