import { useEffect, useState } from 'react';
import { IconDownload, IconFolder, IconRefresh } from './Icons';
import NetCheckPanel from './NetCheckPanel';

const SCREEN_MODES = [
  { id: 'borderless', label: 'Без рамки' },
  { id: 'fullscreen', label: 'Полный экран' },
  { id: 'windowed', label: 'В окне' },
];

const PERF = [
  { id: 'low', label: 'Слабый ПК' },
  { id: 'medium', label: 'Средний' },
  { id: 'high', label: 'Мощный' },
  { id: 'ultra', label: 'Топовый' },
];

function Toggle({ checked, onChange, label, hint }) {
  return (
    <label className="toggle">
      <span className="toggle-text">
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </span>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden>
        <span />
      </span>
    </label>
  );
}

function Segmented({ value, options, onChange }) {
  return (
    <div className="segmented">
      {options.map((o) => (
        <button key={o.id} type="button" className={value === o.id ? 'is-active' : ''} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// Текст статуса автообновления (электрон присылает update-status)
export function updateText(u) {
  if (!u) return '';
  switch (u.state) {
    case 'checking':
      return 'Проверка обновлений…';
    case 'none':
      return 'Установлена последняя версия';
    case 'available':
      return u.migrate ? 'Доступен установщик лаунчера — переход с portable-версии' : `Доступна версия ${u.latest}`;
    case 'downloading':
      return `Скачивание ${u.latest}: ${u.percent || 0}%`;
    case 'ready':
      return u.migrate
        ? 'Установщик скачан — лаунчер установится при закрытии (больше не распаковывается во временную папку)'
        : `Версия ${u.latest} скачана — установится при закрытии лаунчера`;
    case 'installed':
      return `Версия ${u.latest} установлена — включится при следующем запуске`;
    case 'error':
      return `Не удалось проверить обновления: ${u.error}`;
    case 'dev':
      return 'Автообновление работает только в установленном лаунчере';
    default:
      return '';
  }
}

function formatGb(bytes) {
  if (!bytes) return '0.0';
  return (bytes / 1073741824).toFixed(2);
}

function formatSpeed(bps) {
  if (!bps) return '';
  const mb = bps / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} МБ/с` : `${Math.round(bps / 1024)} КБ/с`;
}

function formatEta(sec) {
  if (!sec || sec <= 0) return '';
  if (sec < 60) return `~${sec} с`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `~${m} мин`;
  const h = Math.floor(m / 60);
  return `~${h} ч ${m % 60} м`;
}

export default function SettingsView({ api, settings, onSave, onApplySettings, update, gameDownload }) {
  const [extraArgs, setExtraArgs] = useState(settings.extraLaunchArgs || '');
  const [pathMsg, setPathMsg] = useState('');
  const [installDir, setInstallDir] = useState(gameDownload?.targetDir || '');

  useEffect(() => setExtraArgs(settings.extraLaunchArgs || ''), [settings.extraLaunchArgs]);
  useEffect(() => {
    if (gameDownload?.targetDir) setInstallDir(gameDownload.targetDir);
  }, [gameDownload?.targetDir]);

  const set = (patch) => onSave(patch);

  const detect = async () => {
    setPathMsg('Поиск…');
    const res = await api.autoDetectPaths();
    if (res.success) {
      onApplySettings(res.settings);
      setPathMsg('Найдено');
    } else setPathMsg(res.errors?.[0] || 'Не найдено');
  };
  const pickExe = async () => {
    const res = await api.pickArmaExe();
    if (res.success) {
      onApplySettings(res.settings);
      setPathMsg('Сохранено');
    } else if (!res.canceled) setPathMsg(res.errors?.[0] || 'Неверный файл');
  };
  const pickWorkshop = async () => {
    const res = await api.pickWorkshopFolder();
    if (res.success) onApplySettings(res.settings);
  };

  const gd = gameDownload || { phase: 'idle' };
  const gdActive = gd.phase === 'downloading' || gd.phase === 'paused' || gd.phase === 'extracting';

  const pickInstallDir = async () => {
    const res = await api.gameDownloadPickDir?.();
    if (res && !res.canceled && res.dir) {
      setInstallDir(res.dir);
      return res.dir;
    }
    return '';
  };

  const startGameDownload = async () => {
    let dir = installDir;
    if (!dir) dir = await pickInstallDir();
    if (!dir) return;
    await api.gameDownloadStart?.(dir);
  };

  const p = settings.paths || {};

  return (
    <div className="page settings">
      <div className="page-head">
        <div>
          <h1>Настройки</h1>
          <p>Пути к игре, параметры запуска и поведение лаунчера.</p>
        </div>
        <span className="version">Phoenix Launcher {settings.appVersion}</span>
      </div>

      <div className="settings-grid">
        <section className="panel settings-block">
          <h3>Arma 3</h3>
          <div className="path-row">
            <span>Игра</span>
            <code title={p.armaExe}>{p.armaExe || 'не указано'}</code>
            <button type="button" className="icon-btn" onClick={pickExe} title="Выбрать arma3_x64.exe">
              <IconFolder size={15} />
            </button>
          </div>
          <div className="path-row">
            <span>Workshop</span>
            <code title={p.workshopDir}>{p.workshopDir || 'не указано'}</code>
            <button type="button" className="icon-btn" onClick={pickWorkshop} title="Выбрать папку Workshop">
              <IconFolder size={15} />
            </button>
          </div>
          <div className="path-actions">
            <button type="button" className="btn btn-ghost" onClick={detect}>
              <IconRefresh size={15} /> Найти автоматически
            </button>
            <span className={settings.pathsValid ? 'txt-ok' : 'txt-bad'}>
              {pathMsg || (settings.pathsValid ? 'Пути в порядке' : settings.pathErrors?.[0])}
            </span>
          </div>

          {(!settings.pathsValid || gdActive || gd.phase === 'error') && (
            <div className="game-download-box">
              <div className="game-download-head">
                <div>
                  <b>Нет лицензии Arma 3?</b>
                  <small>Скачайте готовую сборку игры с Google Drive (с паузой и докачкой).</small>
                </div>
              </div>

              {!gdActive && (
                <div className="path-row">
                  <span>Папка</span>
                  <code title={installDir}>{installDir || 'не выбрана'}</code>
                  <button type="button" className="icon-btn" onClick={pickInstallDir} title="Выбрать папку установки">
                    <IconFolder size={15} />
                  </button>
                </div>
              )}

              {(gdActive || gd.phase === 'error') && (
                <div className="game-download-progress">
                  <div className="game-download-meta">
                    <span className={gd.phase === 'error' ? 'txt-bad' : ''}>{gd.message || gd.error}</span>
                    <em>
                      {gd.totalBytes > 0 ? `${formatGb(gd.downloadedBytes)} / ${formatGb(gd.totalBytes)} ГБ` : `${gd.percent || 0}%`}
                      {gd.speedBytesPerSec > 0 ? ` · ${formatSpeed(gd.speedBytesPerSec)}` : ''}
                      {gd.etaSeconds > 0 ? ` · ${formatEta(gd.etaSeconds)}` : ''}
                    </em>
                  </div>
                  <div className="progress">
                    <span style={{ width: `${gd.percent || 0}%` }} />
                  </div>
                </div>
              )}

              <div className="game-download-actions">
                {gd.phase === 'idle' && (
                  <button type="button" className="btn btn-fire" onClick={startGameDownload}>
                    <IconDownload size={15} /> Скачать Arma 3
                  </button>
                )}
                {gd.phase === 'downloading' && (
                  <>
                    <button type="button" className="btn btn-ghost" onClick={() => api.gameDownloadPause?.()}>
                      Пауза
                    </button>
                    <button type="button" className="btn btn-link" onClick={() => api.gameDownloadCancel?.()}>
                      Отменить
                    </button>
                  </>
                )}
                {gd.phase === 'paused' && (
                  <>
                    <button type="button" className="btn btn-fire" onClick={() => api.gameDownloadResume?.()}>
                      Продолжить
                    </button>
                    <button type="button" className="btn btn-link" onClick={() => api.gameDownloadCancel?.()}>
                      Отменить
                    </button>
                  </>
                )}
                {gd.phase === 'extracting' && (
                  <button type="button" className="btn btn-link" onClick={() => api.gameDownloadCancel?.()}>
                    Отменить
                  </button>
                )}
                {gd.phase === 'error' && (
                  <>
                    <button type="button" className="btn btn-fire" onClick={() => (gd.targetDir ? api.gameDownloadResume?.() : startGameDownload())}>
                      Повторить
                    </button>
                    <button type="button" className="btn btn-link" onClick={() => api.gameDownloadCancel?.()}>
                      Сбросить
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          <div className="field">
            <span>Профиль Arma</span>
            <select value={settings.profileMode === 'selected' ? settings.activeProfileId || '' : ''} onChange={(e) => set({ activeProfileId: e.target.value })}>
              <option value="">Текущий профиль Arma 3</option>
              {settings.profiles.map((pr) => (
                <option key={pr.id} value={pr.id}>
                  {pr.displayName}
                </option>
              ))}
            </select>
          </div>
        </section>

        <section className="panel settings-block">
          <h3>Запуск</h3>
          <div className="field">
            <span>Режим экрана</span>
            <Segmented value={settings.screenMode} options={SCREEN_MODES} onChange={(v) => set({ screenMode: v })} />
          </div>
          <Toggle
            checked={settings.profilingLaunch !== false}
            onChange={(v) => set({ profilingLaunch: v })}
            label="Запускать profiling-версию Arma 3"
            hint={
              settings.profilingInstalled
                ? 'Profiling-exe найден — игра запускается им'
                : settings.armaBranch === 'profiling'
                  ? 'Ветка Steam «profiling» стоит, но отдельного profiling-exe нет — запускается её основная сборка «performance». Если нужен именно profiling-exe: Steam → Arma 3 → Свойства → Установленные файлы → «Проверить целостность»'
                  : 'Ветка «profiling» не выбрана: Steam → Библиотека → Arma 3 → Свойства → Бета-версии → «profiling - Performance Profiling Build». Пока её нет, запускается обычная версия'
            }
          />
          <Toggle
            checked={settings.optimizedLaunch === true}
            onChange={(v) => set({ optimizedLaunch: v })}
            label="Оптимизированный запуск"
            hint="Потоки, память и видеопамять под ваш ПК"
          />
          {settings.optimizedLaunch && (
            <div className="field">
              <span>Профиль производительности</span>
              <Segmented value={settings.performancePreset} options={PERF} onChange={(v) => set({ performancePreset: v })} />
            </div>
          )}
          <Toggle
            checked={settings.tsAutoConnect !== false}
            onChange={(v) => set({ tsAutoConnect: v })}
            label="Подключаться к TeamSpeak при запуске игры"
            hint="Перед игрой запустит TeamSpeak 3 и дождётся входа на 185.104.249.127:10026 (рация TFAR работает только с TeamSpeak 3)"
          />
          <Toggle
            checked={settings.keepLogs === true}
            onChange={(v) => set({ keepLogs: v })}
            label="Писать лог игры (RPT)"
            hint="Нужен только для разбора вылетов; без лога чуть быстрее"
          />
          <Toggle
            checked={settings.skipLogos === true}
            onChange={(v) => set({ skipLogos: v })}
            label="Пропускать заставки BI"
            hint="Быстрее до меню Phoenix"
          />
          <div className="field">
            <span>Доп. параметры</span>
            <input
              value={extraArgs}
              onChange={(e) => setExtraArgs(e.target.value)}
              onBlur={() => extraArgs !== (settings.extraLaunchArgs || '') && set({ extraLaunchArgs: extraArgs })}
              placeholder="-noPause -noLogs"
            />
          </div>
        </section>

        <section className="panel settings-block">
          <h3>Лаунчер</h3>
          <Toggle
            checked={settings.minimizeOnLaunch !== false}
            onChange={(v) => set({ minimizeOnLaunch: v })}
            label="Сворачивать при запуске игры"
          />
          <Toggle
            checked={settings.soundsEnabled !== false}
            onChange={(v) => set({ soundsEnabled: v })}
            label="Звуки интерфейса"
          />
          <Toggle
            checked={settings.animationsEnabled !== false}
            onChange={(v) => set({ animationsEnabled: v })}
            label="Анимация пламени"
            hint="Искры на фоне и подсветка кнопки"
          />
          <Toggle
            checked={settings.autoUpdate !== false}
            onChange={(v) => set({ autoUpdate: v })}
            label="Автообновление"
            hint="Новые версии из релизов GitHub скачиваются сами и ставятся при закрытии лаунчера"
          />
          <div className="update-row">
            <span>{updateText(update) || `Версия ${settings.appVersion}`}</span>
            {update?.state === 'ready' || update?.state === 'installed' ? (
              <button type="button" className="btn btn-fire" onClick={() => api.installUpdate()}>
                Обновить и перезапустить
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => api.checkUpdate()}
                disabled={update?.state === 'checking' || update?.state === 'downloading'}
              >
                <IconRefresh size={16} /> Проверить
              </button>
            )}
          </div>
        </section>
        <NetCheckPanel api={api} settings={settings} onSave={set} />
      </div>
    </div>
  );
}
