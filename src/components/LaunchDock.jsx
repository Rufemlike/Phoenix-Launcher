import { IconAlert, IconCheck, IconDownload, IconMods, IconPlay } from './Icons';

export default function LaunchDock({
  launch,
  modSummary,
  modsChecking,
  syncing,
  pathsValid,
  gameDownload,
  onPauseGameDownload,
  onResumeGameDownload,
  onPlay,
  onCancel,
  onOpenMods,
  onOpenSettings,
}) {
  const busy = launch.phase === 'preparing';
  const running = launch.phase === 'running';
  const gd = gameDownload || {};
  const gdActive = gd.phase === 'downloading' || gd.phase === 'paused' || gd.phase === 'extracting';

  let modsLine = 'Проверка модов…';
  let modsState = 'is-wait';
  if (gdActive) {
    modsLine = gd.phase === 'paused' ? `Пауза · ${gd.percent || 0}%` : `Загрузка Arma 3 · ${gd.percent || 0}%`;
    modsState = gd.phase === 'paused' ? 'is-warn' : 'is-wait';
  } else if (!pathsValid) {
    modsLine = 'Скачать или указать Arma 3';
    modsState = 'is-bad';
  } else if (modSummary && !modsChecking) {
    if (modSummary.missing) {
      modsLine = `Не хватает ${modSummary.missing} из ${modSummary.total}`;
      modsState = 'is-bad';
    } else if (modSummary.outdated) {
      modsLine = `Обновить ${modSummary.outdated} · готово ${modSummary.ok}/${modSummary.total}`;
      modsState = 'is-warn';
    } else {
      modsLine = `Все ${modSummary.total} модов готовы`;
      modsState = 'is-ok';
    }
  }

  const ModsIcon = modsState === 'is-ok' ? IconCheck : modsState === 'is-bad' ? IconAlert : modsState === 'is-warn' ? IconDownload : IconMods;

  return (
    <footer className={`dock ${busy ? 'is-busy' : ''} ${running ? 'is-running' : ''}`}>
      <button type="button" className={`dock-mods ${modsState}`} onClick={pathsValid ? onOpenMods : onOpenSettings}>
        <span className="dock-mods-icon">
          <ModsIcon size={20} />
        </span>
        <span className="dock-mods-text">
          <small>Сборка Phoenix</small>
          <b>{modsLine}</b>
        </span>
      </button>

      <div className="dock-progress">
        <div className="dock-message">
          <span className={launch.phase === 'error' || gd.phase === 'error' ? 'txt-bad' : ''}>
            {gdActive ? gd.message : launch.message}
          </span>
          {(busy || gdActive) && <em>{Math.round(gdActive ? gd.percent || 0 : launch.percent)}%</em>}
          {busy && (
            <button type="button" className="btn btn-link dock-cancel" onClick={onCancel}>
              Отмена
            </button>
          )}
          {!busy && gd.phase === 'downloading' && (
            <button type="button" className="btn btn-link dock-cancel" onClick={onPauseGameDownload}>
              Пауза
            </button>
          )}
          {!busy && gd.phase === 'paused' && (
            <button type="button" className="btn btn-link dock-cancel" onClick={onResumeGameDownload}>
              Продолжить
            </button>
          )}
        </div>
        <div className="progress">
          <span style={{ width: `${gdActive ? gd.percent || 0 : busy || running ? launch.percent : 0}%` }} />
        </div>
      </div>

      <button type="button" className="btn-play" onClick={onPlay} disabled={busy || running || syncing || !pathsValid}>
        <span className="btn-play-fire" />
        <span className="btn-play-label">
          <IconPlay size={22} />
          {running ? 'В ИГРЕ' : busy ? 'ЗАПУСК…' : 'ИГРАТЬ'}
        </span>
      </button>
    </footer>
  );
}
