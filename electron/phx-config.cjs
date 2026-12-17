// Адреса систем Phoenix: серверы, бот (Discord OAuth), phx_roleapi (роли меню), сайт подготовки клона
const PHX_HOST = '109.248.4.45';

module.exports = {
  PHX_HOST,
  SERVERS: [
    {
      id: 'farabad',
      name: 'Фарабад',
      tag: 'ФРОНТ',
      subtitle: 'Война с КНС · ALiVE · опорники и щиты',
      host: PHX_HOST,
      port: 2302,
      queryPort: 2303,
    },
    {
      id: 'kamino',
      name: 'Камино',
      tag: 'УЧЕБНЫЙ ХАБ',
      subtitle: 'Обучение клонов · симуляции · рекорды',
      host: PHX_HOST,
      port: 2402,
      queryPort: 2403,
    },
  ],
  BOT_API: `http://${PHX_HOST}:5003`,
  // лента HoloNet: канал Discord Phoenix читает бот «Phoenix | Online Bot» на хосте Phoenix (host\holonet_feed.py)
  HOLONET_API: 'http://109.248.4.45:8795/api/holonet',
  ROLE_API: `http://${PHX_HOST}:8792`,
  MENU_LOGIN_URL: `https://phoenixrp.ru/phx/menu/login?code=`,
  LINKS: {
    discord: 'https://discord.gg/5FgEANx7Yu',
    // TeamSpeak Phoenix (TFAR): клиент TS3 открывается сразу на сервере
    teamspeak: 'ts3server://185.104.249.127?port=10026&password=190',
    teamspeakHost: '185.104.249.127:10026',
    workshopMod: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3821631465',
  },
  // Скачивание копии Arma 3 с Google Drive (если у игрока нет лицензии Steam)
  // apiKey: ключ Google Drive API v3 (Google Cloud Console -> APIs & Services -> Credentials)
  // manifestUrl: необязательный URL на JSON { apiKey?, files: [{ id, name, size? }] } для обновления ссылок без пересборки
  // files: список архивов (.zip / .7z / .7z.001...) в Google Drive
  GAME_DOWNLOAD: {
    apiKey: '',
    // Зашифрованный (AES-256-GCM) Google Drive API key (проект phoenix-arma-4821, ограничен только drive.googleapis.com)
    apiKeyEnc: '7b2acc8c939b8a216f8e1551:7e03aa0701aadf7c9492b8f18a693324:1f024decf4fdf6d6996e36bb8d251609fc9549c5f0270024009470bb7ec56ebd7af0906b2d1cec',
    manifestUrl: '',
    defaultFolderName: 'Arma 3',
    fixRepo: 'Rufemlike/Phoenix-Fix',
    fixAsset: '3_Client_Fix.rar',
    files: [
      { id: '1jiphgFPg07A0AqMpEC7oO8L_LGu_chHP', name: 'Arma3_Phoenix.7z.001', size: 4294967296 },
      { id: '10nnoFiFxAaJOGzNLZI87pHfi_8Nr3ox6', name: 'Arma3_Phoenix.7z.002', size: 4294967296 },
      { id: '15_ODVIbGCMh5tx-zlFT2n53Tpa9rzsGh', name: 'Arma3_Phoenix.7z.003', size: 4294967296 },
      { id: '1YAAznzluy6XeNVqDIJ9s-oGelUK79rqK', name: 'Arma3_Phoenix.7z.004', size: 4294967296 },
      { id: '1aEcyxYZkKEO1OfPFvHEaR78uuMNoLVls', name: 'Arma3_Phoenix.7z.005', size: 4294967296 },
      { id: '145XQO8kBv7pD0g2-WSIw93Z2y7uM6spc', name: 'Arma3_Phoenix.7z.006', size: 4294967296 },
      { id: '1kZLb7ogENi9eUkhHp3JBTI_MbrVO_-Nw', name: 'Arma3_Phoenix.7z.007', size: 4294967296 },
      { id: '1DpXZeyjzzS5_5852wpBN1L0kWEcFVTSb', name: 'Arma3_Phoenix.7z.008', size: 4294967296 },
      { id: '1yEeWVNkp6CGz7GENefZ_w91NSCiz5DEH', name: 'Arma3_Phoenix.7z.009', size: 4294967296 },
      { id: '11cL2F-Pnm3cV1q2N6LS3KXSz-a_OUhnA', name: 'Arma3_Phoenix.7z.010', size: 4294967296 },
      { id: '1M5V2KKpE5L1uJmtIaMWsUB28SvDViRPw', name: 'Arma3_Phoenix.7z.011', size: 831222006 },
    ],
  },
};
