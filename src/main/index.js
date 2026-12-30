const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeImage,
  powerSaveBlocker,
  safeStorage,
  screen,
  shell,
  Tray,
} = require('electron');

const { ClipTracker } = require('./clipboardGuard');
const { renderIconPng, pngToIco } = require('./iconGen');
const { MdnsResponder } = require('./mdns');
const { AeroServer, localIPs } = require('./server');
const { Store } = require('./store');
const { WinBridge, allowPrivateFirewall } = require('./winbridge');
const { getTheme, themeForPhone } = require('../shared/themes');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const PRELOAD_PATH = path.join(__dirname, 'preload.js');
const APP_ROOT = path.resolve(__dirname, '..', '..');

const CORNER_W = 190;
const CORNER_H = 172;
const APPROVE_W = 388;
const APPROVE_H = 218;

// Tek örnek kilidi
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

process.on('uncaughtException', (err) => {
  console.error('[AirDrop] uncaughtException:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[AirDrop] unhandledRejection:', err);
});

app.setAppUserModelId('AirDrop.Local');

let store;
let server;
let mdns;
let winBridge;
let tray;
let flightWin = null;
let cornerWin = null;
let approveWin = null;
let serverFailed = false;

let ips = localIPs();
const clip = new ClipTracker();
let flights = new Map();
let trayIconPath = '';

let cornerVisible = false;
let cornerDragActive = false;
let dropBusy = false;               // klasör ZIP'leniyor / dosyalar hazırlanıyor
const activeDownloads = new Set();  // telefona süren indirmeler (tid)
let cornerMouseTimer = null;
let awakeId = null;
let awakeTimer = null;
let cornerHideTimer = null;
let cornerJustDroppedUntil = 0;
let dragStartedOutsideCorner = false;

function fileExtLabel(name) {
  const parts = String(name || '').split('.');
  if (parts.length > 1) {
    const ext = parts.pop().replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5);
    if (ext) return ext;
  }
  return 'DOSYA';
}

function formatEta(sec) {
  const s = Math.max(1, Math.ceil(Number(sec) || 0));
  if (s < 60) return `~${s} sn kaldı`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r > 0 ? `~${m} dk ${r} sn kaldı` : `~${m} dk kaldı`;
}

function resolveDesktopDir() {
  try {
    const desk = app.getPath('desktop');
    if (desk && fs.existsSync(desk)) return desk;
  } catch { /* fallback below */ }
  const oneDrive = path.join(app.getPath('home'), 'OneDrive', 'Masaüstü');
  if (fs.existsSync(oneDrive)) return oneDrive;
  return path.join(app.getPath('home'), 'Desktop');
}

function extractSafeUrl(raw) {
  const t = String(raw || '').trim();
  if (!t || /\s/.test(t)) return '';
  let candidate = '';
  if (/^https?:\/\/\S+$/i.test(t)) candidate = t;
  else if (/^www\.[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t)) candidate = 'https://' + t;
  else if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|io|tr|gov|edu|app|dev|co|me|tv|ai|gg|xyz)(\/\S*)?$/i.test(t)) {
    candidate = 'https://' + t;
  }
  if (!candidate) return '';
  try {
    const u = new URL(candidate);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch { /* ignore */ }
  return '';
}

const cornerBusy = () => dropBusy || activeDownloads.size > 0;

/** Aktarım sürerken bilgisayar uykuya geçmesin; son hareketten 30 sn sonra bırakılır. */
function keepAwake() {
  if (awakeId === null) awakeId = powerSaveBlocker.start('prevent-app-suspension');
  clearTimeout(awakeTimer);
  awakeTimer = setTimeout(() => {
    powerSaveBlocker.stop(awakeId);
    awakeId = null;
  }, 30_000);
}

/** Arayüz süreci çökerse pencereyi yeniden yükle. */
function reloadOnCrash(win) {
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[AirDrop] Pencere süreci kapandı:', details.reason);
    if (details.reason === 'clean-exit' || app.isQuitting) return;
    setTimeout(() => { if (!win.isDestroyed()) win.reload(); }, 1000);
  });
}

function currentIp() {
  if (!ips.length) ips = localIPs();
  return ips[0] || '127.0.0.1';
}

function permanentAddress() {
  const port = server ? server.port : 47820;
  return mdns && mdns.running
    ? `http://airdrop.local:${port}`
    : (server ? server.accessUrl(currentIp()) : `http://airdrop.local:${port}`);
}

function buildIcons() {
  const png256 = renderIconPng(256);
  const png32 = renderIconPng(32);
  const pwa180 = renderIconPng(180, { fullBleed: true });
  const pwa192 = renderIconPng(192, { fullBleed: true });
  const pwa512 = renderIconPng(512, { fullBleed: true });
  const assetsDir = path.join(APP_ROOT, 'assets');
  trayIconPath = path.join(assetsDir, 'tray.ico');
  try {
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, 'airdrop.ico'), pngToIco(png256, 256));
    fs.writeFileSync(trayIconPath, pngToIco(png32, 32));
  } catch (err) {
    // Klasör salt okunursa depodaki hazır simgeler kullanılır
    console.error('[AirDrop] Simge yazılamadı:', err.message);
  }
  return {
    '/icon-180.png': pwa180,
    '/icon-192.png': pwa192,
    '/icon-512.png': pwa512,
  };
}

// ------------------------------------------------------------------ Ses & Uçuş Katmanı
function sendSound(kind) {
  if (flightWin && !flightWin.isDestroyed()) {
    flightWin.webContents.send('flight:event', { type: 'sound', kind });
  }
}

function sendFlight(type, payload = {}) {
  if (!flightWin || flightWin.isDestroyed()) return;
  if (!flightWin.isVisible()) {
    const disp = screen.getPrimaryDisplay().bounds;
    flightWin.setBounds(disp);
    flightWin.showInactive();
    flightWin.setAlwaysOnTop(true, 'screen-saver');
  }
  flightWin.webContents.send('flight:event', { type, ...payload });
}

function flightAllowed() {
  return !winBridge || !winBridge.fullscreen;
}

function flightConfig() {
  const disp = screen.getPrimaryDisplay().bounds;
  const th = getTheme(store.get('theme'));
  return {
    phoneSide: store.get('phoneSide') || 'right',
    speed: 0.92,
    scale: 1.0,
    arc: 1.0,
    a1: th.a1,
    a2: th.a2,
    // Ada olmadığı için masaüstünün üst-orta alanına zarifçe inip kıvılcımla kaybolur
    target: { x: Math.round(disp.width * 0.5), y: Math.round(disp.height * 0.36) },
  };
}

function createFlightWindow() {
  const disp = screen.getPrimaryDisplay().bounds;
  flightWin = new BrowserWindow({
    x: disp.x,
    y: disp.y,
    width: disp.width,
    height: disp.height,
    title: '',
    frame: false,
    thickFrame: false,
    transparent: true,
    roundedCorners: false,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  flightWin.setIgnoreMouseEvents(true);
  flightWin.setAlwaysOnTop(true, 'screen-saver');
  flightWin.loadFile(path.join(RENDERER_DIR, 'flight.html'));
  reloadOnCrash(flightWin);
}

// ------------------------------------------------------------------ Yeni Telefon Onayı
function positionApproveWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  approveWin.setBounds({
    x: wa.x + wa.width - APPROVE_W,
    y: wa.y + wa.height - APPROVE_H,
    width: APPROVE_W,
    height: APPROVE_H,
  });
}

function createApproveWindow() {
  approveWin = new BrowserWindow({
    width: APPROVE_W,
    height: APPROVE_H,
    title: '',
    frame: false,
    thickFrame: false,
    transparent: true,
    roundedCorners: false,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false, // yazı yazarken Enter/Boşluk ile yanlışlıkla izin verilmesin
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  approveWin.webContents.on('did-finish-load', syncApproveWindow);
  approveWin.loadFile(path.join(RENDERER_DIR, 'approve.html'));
  reloadOnCrash(approveWin);
}

/** Sıradaki isteği gösterir; bekleyen yoksa pencereyi gizler. */
function syncApproveWindow() {
  if (!approveWin || approveWin.isDestroyed()) return;
  const req = server.pendingApprovals()[0] || null;
  approveWin.webContents.send('approval:show', req);
  if (!req) {
    approveWin.hide();
    return;
  }
  if (approveWin.isVisible()) return;
  positionApproveWindow();
  approveWin.showInactive();
  approveWin.setAlwaysOnTop(true, 'screen-saver');
  sendSound('url');
}

// ------------------------------------------------------------------ Sağ Üst Köşe Fırlatma Portalı (PC -> Telefon)
function positionCornerWindow() {
  if (!cornerWin || cornerWin.isDestroyed()) return;
  const disp = screen.getPrimaryDisplay().bounds;
  cornerWin.setBounds({
    x: disp.x + disp.width - CORNER_W,
    y: disp.y,
    width: CORNER_W,
    height: CORNER_H,
  });
}

function createCornerWindow() {
  const disp = screen.getPrimaryDisplay().bounds;
  cornerWin = new BrowserWindow({
    x: disp.x + disp.width - CORNER_W,
    y: disp.y,
    width: CORNER_W,
    height: CORNER_H,
    title: '',
    frame: false,
    thickFrame: false,
    transparent: true,
    roundedCorners: false,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  cornerWin.setAlwaysOnTop(true, 'screen-saver');
  cornerWin.loadFile(path.join(RENDERER_DIR, 'corner.html'));
  reloadOnCrash(cornerWin);
}

/** İlerleme gösterilirken panel tıklamayı engellemesin (alttaki pencerenin X düğmesi); sürüklemede açılır. */
function updateCornerMouse() {
  if (!cornerWin || cornerWin.isDestroyed()) return;
  const dragging = Boolean(winBridge && winBridge.lbuttonDown && dragStartedOutsideCorner);
  cornerWin.setIgnoreMouseEvents(cornerBusy() && !dragging);
}

function showCornerPortal() {
  if (!cornerWin || cornerWin.isDestroyed()) return;
  clearTimeout(cornerHideTimer);
  cornerHideTimer = null;
  if (cornerVisible) return;
  const online = server ? server.onlineDevices() : [];
  if (!online.length) return;
  cornerVisible = true;
  positionCornerWindow();
  cornerWin.showInactive();
  cornerWin.setAlwaysOnTop(true, 'screen-saver');
  cornerWin.webContents.send('corner:event', { type: 'open', deviceName: online[0].name });
}

function hideCornerPortal(delayMs = 0) {
  if (!cornerWin || cornerWin.isDestroyed() || !cornerVisible) return;
  clearTimeout(cornerHideTimer);
  const doHide = () => {
    cornerHideTimer = null;
    if (!cornerWin || cornerWin.isDestroyed()) return;
    cornerVisible = false;
    cornerDragActive = false;
    cornerWin.webContents.send('corner:event', { type: 'close' });
    setTimeout(() => {
      if (!cornerVisible && cornerWin && !cornerWin.isDestroyed()) {
        cornerWin.hide();
      }
    }, 180);
  };
  if (delayMs > 0) cornerHideTimer = setTimeout(doHide, delayMs);
  else doHide();
}

function isPointInTopRight(pt) {
  const disp = screen.getPrimaryDisplay().bounds;
  return pt.x >= disp.x + disp.width - 176 && pt.y >= disp.y && pt.y <= disp.y + 158;
}

function startCornerWatcher() {
  setInterval(() => {
    if (!server || server.paused || !cornerWin || cornerWin.isDestroyed()) return;
    if (winBridge && winBridge.fullscreen) {
      if (cornerVisible) hideCornerPortal(0);
      return;
    }
    if (cornerBusy() || Date.now() < cornerJustDroppedUntil) return;

    const hasPhone = server.onlineDevices().length > 0;
    if (!hasPhone) {
      if (cornerVisible) hideCornerPortal(0);
      return;
    }

    const pt = screen.getCursorScreenPoint();
    const inTopRight = isPointInTopRight(pt);
    const dragging = Boolean(winBridge && winBridge.lbuttonDown);

    if (dragging && dragStartedOutsideCorner && inTopRight) {
      showCornerPortal();
    } else if (cornerVisible && !cornerDragActive) {
      if (!dragging) {
        // Bırakma (drop) olayı tetiklenebilsin diye kısa bekleme sonrası gizle
        if (!cornerHideTimer) hideCornerPortal(180);
      } else if (!inTopRight) {
        hideCornerPortal(0);
      }
    }
  }, 45);
}

// ------------------------------------------------------------------ Telefon -> PC Uçuş ve İniş Mantığı
function handleLiveEvent(kind, d, dev) {
  const who = dev ? dev.name : '';
  const fid = d.fid || '';
  if (kind === 'batch' || kind === 'pgot') return;

  if (kind === 'start') {
    const f = {
      name: d.name || 'dosya',
      size: d.size || 0,
      who,
      dataUrl: '',
      path: '',
      state: 'picked',
      video: d.kind === 'video',
      move: null,
    };
    flights.set(fid, f);
    while (flights.size > 30) flights.delete(flights.keys().next().value);
    if (flightAllowed()) {
      f.state = 'live';
      sendFlight('begin-live', { fid, dataUrl: '', label: fileExtLabel(f.name), video: f.video, cfg: flightConfig() });
    }
    return;
  }

  const f = flights.get(fid);
  if (!f) return;

  if (kind === 'preview') {
    f.dataUrl = 'data:image/jpeg;base64,' + Buffer.from(d.data).toString('base64');
    if (f.state === 'live' || f.state === 'flying') {
      sendFlight('update-preview', { fid, dataUrl: f.dataUrl });
    } else if (f.state === 'picked' && flightAllowed()) {
      f.state = 'live';
      sendFlight('begin-live', { fid, dataUrl: f.dataUrl, label: fileExtLabel(f.name), video: f.video, cfg: flightConfig() });
      if (f.move) sendFlight('set-live', { fid, ...f.move });
    } else if (f.state === 'dropped') {
      releaseFlightNow(fid, f);
    }
    return;
  }

  if (kind === 'move') {
    const wasHot = f.move && f.move.p >= 0.3;
    f.move = { p: d.p, x: d.x, r: d.r };
    if (f.state === 'live') {
      sendFlight('set-live', { fid, p: d.p, x: d.x, r: d.r });
      if (Boolean(wasHot) !== (d.p >= 0.3)) sendSound('tick');
    }
    return;
  }

  if (kind === 'cancel' || kind === 'gone') {
    if (f.state === 'live' || f.state === 'picked') {
      if (f.state === 'live') sendFlight('cancel-live', { fid });
      flights.delete(fid);
    }
    return;
  }

  if (kind === 'drop') {
    releaseFlightNow(fid, f);
  }
}

function releaseFlightNow(fid, f) {
  if (f.state === 'live') {
    f.state = 'flying';
    sendFlight('release', { fid, cfg: flightConfig() });
    sendSound('send');
  } else if (flightAllowed()) {
    f.state = 'flying';
    const drift = f.move ? (f.move.x - 0.5) * 2 : 0;
    sendFlight('launch', { fid, dataUrl: f.dataUrl || '', label: fileExtLabel(f.name), video: f.video, drift, cfg: flightConfig() });
    sendSound('send');
  } else {
    f.state = 'in';
    if (f.path) finishLanding(f.path);
  }
}

function finishLanding(filePath) {
  sendSound('land');
  server.broadcast({ a: 'landed', id: path.basename(filePath) });
}

// ------------------------------------------------------------------ PC -> Telefon Pano İzleyici (Metin & URL)
function startClipboardWatcher() {
  const read = () => (clipboard.readText() || '').slice(0, 20000);
  clip.observe(read());
  setInterval(() => {
    if (!server || server.paused) return;
    const text = clip.observe(read(), { sourceApp: winBridge ? winBridge.foregroundApp : '' });
    if (text) server.broadcast({ a: 'clip', text });
  }, 450);
}

// ------------------------------------------------------------------ Sade Sistem Tepsisi (Ayar Penceresi Yok)
function rebuildTrayMenu() {
  if (!tray) return;
  const paused = server ? server.paused : false;
  const online = server ? server.onlineDevices() : [];
  const statusLabel = serverFailed
    ? 'Sunucu başlatılamadı'
    : paused
    ? 'Duraklatıldı'
    : online.length
      ? `${online[0].name} bağlı`
      : 'Bağlantı bekleniyor';
  const addr = permanentAddress();
  const devices = store.listDevices().sort((a, b) => b.seen - a.seen);

  tray.setToolTip(`AirDrop — ${statusLabel} (${addr})`);
  const menu = Menu.buildFromTemplate([
    { label: `AirDrop · ${statusLabel}`, enabled: false },
    { type: 'separator' },
    {
      label: `Adresi Kopyala (${addr.replace(/^https?:\/\//, '')})`,
      click: () => {
        clip.setOwn(addr);
        clipboard.writeText(addr);
        sendSound('clip');
      },
    },
    {
      label: 'İzinli Telefonlar',
      enabled: devices.length > 0,
      submenu: devices.map((d) => ({
        label: `${d.name} (${d.ip || 'IP yok'}) — İzni Kaldır`,
        click: () => server.removeDevice(d.id),
      })),
    },
    {
      label: 'Masaüstünü Aç',
      click: () => shell.openPath(store.get('saveDir')),
    },
    {
      label: 'Güvenlik Duvarına İzin Ver',
      click: async () => {
        const ok = await allowPrivateFirewall(server ? server.port : 47820);
        sendSound(ok ? 'land' : 'clip');
      },
    },
    { type: 'separator' },
    {
      label: paused ? 'Bağlantıyı Yeniden Aç' : 'Bağlantıyı Duraklat',
      click: () => {
        if (server) server.setPaused(!server.paused);
      },
    },
    {
      label: 'Çıkış',
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(trayIconPath);
  tray.on('click', () => tray.popUpContextMenu());
  rebuildTrayMenu();
}

function cleanupOutboxZips() {
  try {
    if (!store || !store.dir) return;
    const outDir = path.join(store.dir, 'outbox');
    if (!fs.existsSync(outDir)) return;
    for (const entry of fs.readdirSync(outDir)) {
      if (entry.toLowerCase().endsWith('.zip') || entry.startsWith('zip-')) {
        try { fs.rmSync(path.join(outDir, entry), { recursive: true, force: true }); } catch { /* noop */ }
      }
    }
  } catch { /* noop */ }
}

function zipDirectory(dirPath, onProgress) {
  return new Promise((resolve, reject) => {
    // Her ZIP kendi klasöründe: aynı isimli iki klasör birbirinin ZIP'ini ezmesin
    const outRoot = path.join(store.dir, 'outbox');
    fs.mkdirSync(outRoot, { recursive: true });
    const outDir = fs.mkdtempSync(path.join(outRoot, 'zip-'));
    const base = path.basename(dirPath).replace(/[<>:"/\\|?*]+/g, '_') || 'Klasor';
    const zipPath = path.join(outDir, `${base}.zip`);

    const ps = `
      $ErrorActionPreference = 'SilentlyContinue'
      Add-Type -AssemblyName System.IO.Compression
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $src = (Resolve-Path -LiteralPath $env:AD_SRC).Path.TrimEnd('\\')
      $dst = $env:AD_DST
      $baseName = Split-Path -Leaf $src
      $files = @(Get-ChildItem -LiteralPath $src -Recurse -File -Force)
      $total = [long]0
      foreach ($f in $files) { $total += $f.Length }
      if ($total -le 0) { $total = 1 }
      $done = [long]0
      $skipped = 0
      $lastT = [DateTime]::MinValue
      $zip = [System.IO.Compression.ZipFile]::Open($dst, [System.IO.Compression.ZipArchiveMode]::Create)
      try {
        foreach ($f in $files) {
          $rel = $f.FullName.Substring($src.Length + 1).Replace('\\', '/')
          $entryName = "$baseName/$rel"
          try {
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Fastest) | Out-Null
          } catch { $skipped++ }
          $done += $f.Length
          $now = [DateTime]::UtcNow
          if (($now - $lastT).TotalMilliseconds -ge 110) {
            $lastT = $now
            [Console]::Out.WriteLine("P $done $total")
            [Console]::Out.Flush()
          }
        }
      } finally {
        $zip.Dispose()
      }
      [Console]::Out.WriteLine("P $total $total")
      [Console]::Out.WriteLine("S $skipped")
      [Console]::Out.Flush()
    `;

    const started = Date.now();
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, env: { ...process.env, AD_SRC: dirPath, AD_DST: zipPath }, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let buf = '';
    let skipped = 0;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith('S ')) skipped = Number(line.slice(2)) || 0;
        if (line.startsWith('P ') && onProgress) {
          const parts = line.split(' ');
          const done = Number(parts[1]) || 0;
          const total = Math.max(1, Number(parts[2]) || 1);
          const pct = Math.min(100, Math.round((done / total) * 100));
          const elapsed = Math.max(0.15, (Date.now() - started) / 1000);
          const bps = done / elapsed;
          const etaSec = bps > 0 ? Math.max(0, (total - done) / bps) : 0;
          onProgress({ pct, etaSec });
        }
      }
    });
    proc.on('close', (code) => {
      if (code !== 0 || !fs.existsSync(zipPath)) return reject(new Error('ZIP oluşturulamadı'));
      resolve({ zipPath, skipped });
    });
    proc.on('error', reject);
  });
}

function sendCorner(ev) {
  if (!cornerWin || cornerWin.isDestroyed()) return;
  if (!cornerVisible) {
    if (winBridge && winBridge.fullscreen) return; // film/oyun/sunum üstüne çıkma
    cornerVisible = true;
    positionCornerWindow();
    cornerWin.showInactive();
    cornerWin.setAlwaysOnTop(true, 'screen-saver');
  }
  updateCornerMouse();
  cornerWin.webContents.send('corner:event', ev);
}

// ------------------------------------------------------------------ IPC
function registerIpc() {
  ipcMain.on('flight:near', () => {});

  ipcMain.on('approval:resolve', (e, id, ok) => {
    if (!approveWin || e.sender !== approveWin.webContents) return;
    server.resolveApproval(String(id), ok === true);
  });

  ipcMain.on('flight:arrived', (_e, fid) => {
    const f = flights.get(fid);
    if (!f) return;
    f.state = 'in';
    if (f.path) {
      finishLanding(f.path);
      flights.delete(fid);
    } else {
      sendSound('land');
    }
  });

  ipcMain.on('flight:idle', () => {
    if (flightWin && !flightWin.isDestroyed()) flightWin.hide();
  });

  ipcMain.on('corner:drag-active', (_e, active) => {
    cornerDragActive = Boolean(active);
  });

  ipcMain.on('corner:drop-files', async (_e, paths) => {
    if (!Array.isArray(paths) || !server) return;
    dropBusy = true;
    clearTimeout(cornerHideTimer);
    cornerHideTimer = null;
    let skippedCount = 0;
    let sentCount = 0;
    for (const p of paths) {
      try {
        if (!fs.existsSync(p)) continue;
        const st = fs.statSync(p);
        if (st.isFile()) {
          server.offer(p, true);
          sentCount++;
          if (flightAllowed()) {
            sendFlight('send-out', {
              fid: 'out_' + Date.now() + '_' + sentCount,
              label: fileExtLabel(path.basename(p)),
              video: /\.(mp4|mov|m4v|webm|mkv|3gp)$/i.test(p),
              cfg: flightConfig(),
            });
          }
        } else if (st.isDirectory()) {
          sendCorner({ type: 'busy', label: 'Hazırlanıyor…', sub: 'Hesaplanıyor', pct: 6 });
          const { zipPath, skipped } = await zipDirectory(p, ({ pct, etaSec }) => {
            keepAwake();
            sendCorner({
              type: 'busy',
              label: `Hazırlanıyor %${pct}`,
              sub: pct >= 99 ? 'Tamamlanıyor…' : formatEta(etaSec),
              pct,
            });
          });
          server.offer(zipPath, true);
          skippedCount += skipped;
          sentCount++;
          if (flightAllowed()) {
            sendFlight('send-out', {
              fid: 'out_' + Date.now() + '_' + sentCount,
              label: fileExtLabel(path.basename(zipPath)),
              video: false,
              cfg: flightConfig(),
            });
          }
        }
      } catch (err) {
        console.error('[AirDrop] Gönderim hatası:', err);
      }
    }
    dropBusy = false;
    if (sentCount > 0) {
      const holdMs = skippedCount ? 4000 : 1000;
      sendSound('send');
      sendCorner({
        type: 'sent',
        count: sentCount,
        sub: skippedCount ? `${skippedCount} dosya okunamadı` : 'Telefonunda hazır',
      });
      cornerJustDroppedUntil = Date.now() + holdMs + 100;
      hideCornerPortal(holdMs);
    } else {
      sendCorner({ type: 'failed', label: 'Gönderilemedi', sub: 'Dosya okunamadı' });
      cornerJustDroppedUntil = Date.now() + 2100;
      hideCornerPortal(2000);
    }
  });
}

// ------------------------------------------------------------------ Uygulama Başlangıcı
app.on('second-instance', () => {
  // Ek pencere açma — zaten arka planda sessizce çalışıyor
  sendSound('clip');
});

app.whenReady().then(async () => {
  const icons = buildIcons();
  store = new Store({ safeStorage });
  cleanupOutboxZips();

  // Sade sabit çalışma ayarlarını garanti altına al
  const desktopDir = resolveDesktopDir();
  if (store.get('saveDir') !== desktopDir) store.set('saveDir', desktopDir);
  // Eski sürüm herkesi onaysız kaydediyordu: o izinler bir kez sıfırlanır, telefonlar yeniden onay ister
  if (store.get('requireApproval') !== true) {
    store.clearDevices();
    store.set('requireApproval', true);
  }
  if (store.get('clipShare') !== true) store.set('clipShare', true);
  if (store.get('clipShield') !== true) store.set('clipShield', true);

  // Açılışta otomatik başlatma kapalı — kullanıcı yalnızca ihtiyaç halinde manuel açar

  ips = localIPs();

  server = new AeroServer(store, {
    icons,
    helloExtra: () => {
      const extra = { theme: themeForPhone(store.get('theme')) };
      if (clip.shared) extra.clip = clip.shared;
      return extra;
    },
  });

  server.on('online-changed', () => rebuildTrayMenu());
  server.on('state-changed', () => { rebuildTrayMenu(); syncApproveWindow(); });
  server.on('devices-changed', () => rebuildTrayMenu());
  server.on('approvals-changed', () => syncApproveWindow());
  server.on('progress', () => keepAwake());
  server.on('dl-progress', (info) => {
    activeDownloads.add(info.tid);
    keepAwake();
    clearTimeout(cornerHideTimer);
    cornerHideTimer = null;
    sendCorner({
      type: 'busy',
      label: `Gönderiliyor %${info.pct}`,
      sub: info.pct >= 99 ? 'Tamamlanıyor…' : formatEta(info.etaSec),
      pct: info.pct,
    });
  });
  server.on('dl-done', (info) => {
    activeDownloads.delete(info.tid);
    if (info.ok) sendSound('send');
    if (cornerBusy()) return; // diğer aktarımın ilerlemesi görünmeye devam etsin
    sendCorner(info.ok
      ? { type: 'sent', label: 'Telefona indi ✓', sub: 'Tamamlandı' }
      : { type: 'failed', label: 'Yarıda kaldı', sub: 'Telefondan tekrar indir' });
    const holdMs = info.ok ? 880 : 2500;
    cornerJustDroppedUntil = Date.now() + holdMs + 70;
    hideCornerPortal(holdMs);
  });
  server.on('live', (kind, d, dev) => handleLiveEvent(kind, d, dev));

  server.on('incoming', (info) => {
    const f = flights.get(info.fid);
    if (f) {
      f.name = info.name;
      f.size = info.size;
    }
  });

  server.on('file', (info) => {
    const f = flights.get(info.fid);
    if (f) {
      f.path = info.path;
      if (['flying', 'live', 'picked', 'dropped'].includes(f.state)) return;
      finishLanding(info.path);
      flights.delete(info.fid);
    } else {
      finishLanding(info.path);
    }
  });

  // Telefondan URL gelirse direkt tarayıcıda aç; metin gelirse direkt PC panosuna kopyala
  server.on('text', (text) => {
    const clean = String(text || '');
    if (!clean.trim()) return;
    clip.setOwn(clean);
    clipboard.writeText(clean);

    const url = extractSafeUrl(clean);
    if (url) {
      shell.openExternal(url);
      sendSound('url');
    } else {
      sendSound('clip');
    }
  });

  try {
    await server.start();
  } catch (err) {
    serverFailed = true;
    console.error('[AirDrop] Sunucu başlatılamadı:', err);
  }

  mdns = new MdnsResponder({ getPreferredIp: currentIp });
  await mdns.start();

  winBridge = new WinBridge();
  winBridge.on('drag', (down) => {
    if (down) {
      dragStartedOutsideCorner = !isPointInTopRight(screen.getCursorScreenPoint());
    } else {
      dragStartedOutsideCorner = false;
    }
    // Bırakma anında kısa bekle ki drop olayı pencereye ulaşsın
    clearTimeout(cornerMouseTimer);
    cornerMouseTimer = setTimeout(updateCornerMouse, down ? 0 : 400);
  });
  winBridge.start();

  registerIpc();
  createFlightWindow();
  createCornerWindow();
  createApproveWindow();
  createTray();
  startClipboardWatcher();
  startCornerWatcher();

  const relayoutDisplays = () => {
    positionCornerWindow();
    if (approveWin && !approveWin.isDestroyed()) positionApproveWindow();
    if (flightWin && !flightWin.isDestroyed() && flightWin.isVisible()) {
      flightWin.setBounds(screen.getPrimaryDisplay().bounds);
    }
  };
  screen.on('display-metrics-changed', relayoutDisplays);
  screen.on('display-added', relayoutDisplays);
  screen.on('display-removed', relayoutDisplays);

  // Wi-Fi / Hotspot ağı değişirse IP ve sabit mDNS adresini anında yenile
  setInterval(() => {
    const fresh = localIPs();
    if (fresh.join(',') !== ips.join(',')) {
      ips = fresh;
      if (mdns) {
        mdns.refreshInterfaces();
        mdns.announce();
      }
      rebuildTrayMenu();
    }
  }, 8000);
});

let quitDone = false;
app.on('before-quit', (e) => {
  if (quitDone) return;
  e.preventDefault();
  app.isQuitting = true;
  if (mdns) mdns.stop();
  if (winBridge) winBridge.stop();
  cleanupOutboxZips();
  const finish = () => {
    if (quitDone) return;
    quitDone = true;
    app.quit();
  };
  const guard = setTimeout(finish, 2000);
  Promise.resolve(server ? server.stop() : null)
    .catch(() => {})
    .finally(() => {
      clearTimeout(guard);
      finish();
    });
});

app.on('window-all-closed', (e) => {
  e.preventDefault();
});
