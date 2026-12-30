'use strict';
/**
 * AeroDrop Telefon Arayüzü — %100 yerel Wi-Fi.
 * PC adresini aç -> ilk seferde PC'de "İzin Ver" de -> Fırlatmaya başla!
 */

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  del: (k) => { try { localStorage.removeItem(k); } catch {} },
};

const enc = new TextEncoder();
const dec = new TextDecoder();

const human = (n) =>
  n < 1024 ? n + ' B'
  : n < 1048576 ? (n / 1024).toFixed(0) + ' KB'
  : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB'
  : (n / 1073741824).toFixed(2) + ' GB';

const extOf = (name) => ((name.split('.').pop() || '').slice(0, 4) || 'DOSYA').toUpperCase();
const rid = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isImage = (f) => /^image\//.test(f.type || '') || /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(f.name || '');
const isVideo = (f) => /^video\//.test(f.type || '') || /\.(mp4|mov|m4v|webm|3gp)$/i.test(f.name || '');

function guessDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const m = ua.match(/Android [\d.]+; ([^;)]+)/);
  return m ? m[1].replace(/Build.*/, '').trim().slice(0, 28) : 'Telefonum';
}

function randomBytes(len) {
  const b = new Uint8Array(len);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < len; i++) b[i] = (Math.random() * 256) | 0;
  }
  return b;
}

function haptic(kind) {
  const pattern = { tick: 8, drop: 14, land: [10, 40, 22], error: [30, 60, 30] }[kind] || 10;
  try { if (navigator.vibrate && navigator.vibrate(pattern)) return; } catch {}
  try {
    $('hapticLabel').click();
    if (Array.isArray(pattern)) setTimeout(() => $('hapticLabel').click(), 90);
  } catch {}
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function showView(which) {
  $('joinView').classList.toggle('hidden', which !== 'join');
  $('mainView').classList.toggle('hidden', which !== 'main');
}

let pcName = '';
let offlineTimer;
function setStatus(on) {
  $('status').classList.toggle('on', Boolean(on));
  $('status').classList.toggle('off', !on);
  $('statusText').textContent = on ? (pcName || 'Bağlı') : 'Bağlanıyor…';
  clearTimeout(offlineTimer);
  offlineTimer = null;
  if (on) $('offline').classList.add('hidden');
}
/** Kısa kopmalarda uyarı gösterme; 5 sn sürerse ne yapılacağını söyle. */
function noteOffline() {
  if (offlineTimer || !$('offline').classList.contains('hidden')) return;
  offlineTimer = setTimeout(() => {
    offlineTimer = null;
    $('statusText').textContent = 'Bağlı değil';
    $('offline').classList.remove('hidden');
  }, 5000);
}

// Aynı anda giden tüm dosyaların ortak ilerlemesi
const xfer = { items: new Map(), sent: 0, hideTimer: null };
function xferStart(id, file) {
  xfer.items.set(id, { name: file.name || 'dosya', size: Math.max(1, file.size), got: 0, done: false });
  drawXfer();
}
function xferProgress(id, got) {
  const it = xfer.items.get(id);
  if (!it) return;
  it.got = Math.min(it.size, got);
  drawXfer();
}
function xferEnd(id, ok) {
  const it = xfer.items.get(id);
  if (!it) return;
  if (ok) { it.done = true; it.got = it.size; xfer.sent++; } else xfer.items.delete(id);
  drawXfer();
}
function drawXfer() {
  clearTimeout(xfer.hideTimer);
  const all = [...xfer.items.values()];
  const active = all.filter((i) => !i.done);
  $('xfer').classList.toggle('hidden', !all.length);
  $('xfer').classList.toggle('done', Boolean(all.length) && !active.length);
  if (!all.length) return;
  if (!active.length) {
    $('xferText').textContent = xfer.sent > 1 ? xfer.sent + ' dosya gönderildi' : 'Gönderildi';
    $('xferBar').style.transform = 'scaleX(1)';
    xfer.items.clear();
    xfer.hideTimer = setTimeout(() => { xfer.sent = 0; $('xfer').classList.add('hidden'); }, 2200);
    return;
  }
  const part = all.reduce((s, i) => s + i.got, 0) / all.reduce((s, i) => s + i.size, 0);
  $('xferText').textContent = (active.length > 1 ? active.length + ' dosya' : active[0].name) + ' gönderiliyor, %' + Math.floor(part * 100);
  $('xferBar').style.transform = `scaleX(${part})`;
}

function applyTheme(th) {
  if (!th) return;
  const r = document.documentElement.style;
  const map = { '--acc': th.a1, '--acc2': th.a2, '--ok': th.ok, '--isl': th.island, '--isltext': th.itext };
  for (const [k, v] of Object.entries(map)) {
    if (v) r.setProperty(k, v);
  }
  document.documentElement.classList.toggle('light', Boolean(th.light));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = th.light ? '#eef2f8' : '#08090e';
  store.set('aerodrop.theme', JSON.stringify(th));
}
try { applyTheme(JSON.parse(store.get('aerodrop.theme') || 'null')); } catch {}

// ------------------------------------------------------------------ Binary paketleme
function pack(kind, id, data) {
  const idBytes = enc.encode(id);
  const body = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(2 + idBytes.length + body.length);
  out[0] = kind.charCodeAt(0);
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  out.set(body, 2 + idBytes.length);
  return out;
}

function unpack(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const n = u[1];
  return [String.fromCharCode(u[0]), dec.decode(u.subarray(2, 2 + n)), u.subarray(2 + n)];
}

// ------------------------------------------------------------------ Şifreli WebSocket bağlantısı
const CRED_KEY = 'aerodrop.cred.' + location.host;
let cred = null; // { id: 10-hex-chars, key: base64url }
let keyBytes = null;
try {
  cred = JSON.parse(store.get(CRED_KEY) || 'null');
  if (cred && cred.id && cred.key) keyBytes = AeroCrypto.b64uDecode(cred.key);
  else cred = null;
} catch {
  cred = null;
}

function saveCred(id, keyB64) {
  cred = { id, key: keyB64 };
  keyBytes = AeroCrypto.b64uDecode(keyB64);
  store.set(CRED_KEY, JSON.stringify(cred));
}

function clearCred() {
  cred = null;
  keyBytes = null;
  store.del(CRED_KEY);
}

const link = {
  ws: null,
  ready: false,
  retry: 0,
  handlers: {},
  waitingApproval: false,
  denied: false, // reddedildi/süresi doldu: kullanıcı düğmeye basmadan yeniden isteme
  pendingJoinName: '',
  lastRx: 0,
  probeTimer: null,
  reconnectTimer: null,

  on(a, fn) { (this.handlers[a] = this.handlers[a] || []).push(fn); },
  emit(a, m) { for (const fn of this.handlers[a] || []) { try { fn(m); } catch (e) { console.error(e); } } },

  connect() {
    clearTimeout(this.reconnectTimer);
    if (this.ws && this.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let ws;
    try { ws = new WebSocket(proto + location.host + '/ws'); } catch { return; }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      this.lastRx = Date.now();
      if (cred && keyBytes) {
        this.send({ a: 'auth' });
      } else if (!this.denied || this.pendingJoinName) {
        const nm = this.pendingJoinName || store.get('aerodrop.devname') || guessDeviceName();
        this.pendingJoinName = '';
        this.requestJoin(nm);
      }
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      clearTimeout(this.probeTimer);
      this.receive(e.data);
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearTimeout(this.probeTimer);
      this.ws = null;
      this.ready = false;
      this.waitingApproval = false;
      this.emit('down', {});
      this.reconnectTimer = setTimeout(() => this.connect(), Math.min(5000, 600 * ++this.retry));
    };

    ws.onerror = () => {};
  },

  ensureAlive() {
    if (!this.ws || this.ws.readyState > 1) {
      this.retry = 0;
      this.connect();
      return;
    }
    if (this.ws.readyState === 1 && cred && keyBytes) {
      const sent = this.send({ a: this.ready ? 'ping' : 'auth' });
      if (!sent) return;
      const probeStart = Date.now();
      clearTimeout(this.probeTimer);
      this.probeTimer = setTimeout(() => {
        // iOS ana ekran uygulaması arka plandan dönünce ölü soketi anında yenile
        if (this.lastRx < probeStart && this.ws) {
          try { this.ws.close(); } catch {}
        }
      }, 1800);
    }
  },

  requestJoin(name) {
    if (!this.ws || this.ws.readyState !== 1) {
      this.pendingJoinName = name;
      this.retry = 0;
      this.connect();
      return true;
    }
    try {
      this.ws.send(JSON.stringify({ a: 'join', name }));
      return true;
    } catch {
      this.pendingJoinName = name;
      try { this.ws.close(); } catch {}
      return false;
    }
  },

  send(msg) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || !cred || !keyBytes) return false;
    const plain = msg instanceof Uint8Array ? msg : enc.encode(JSON.stringify(msg));
    const nonce = randomBytes(12);
    const aad = enc.encode(`aerodrop:sess:${cred.id}:c2s`);
    const sealed = AeroCrypto.seal(keyBytes, nonce, plain, aad);
    const idBytes = enc.encode(cred.id);
    const frame = new Uint8Array(1 + idBytes.length + nonce.length + sealed.length);
    frame[0] = 0x02;
    frame.set(idBytes, 1);
    frame.set(nonce, 1 + idBytes.length);
    frame.set(sealed, 1 + idBytes.length + nonce.length);
    try {
      ws.send(frame);
      return true;
    } catch {
      try { ws.close(); } catch {}
      return false;
    }
  },

  receive(data) {
    // Metin mesajları yalnızca ilk onay süreci içindir
    if (typeof data === 'string') {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      this.emit(m.a, m);
      return;
    }

    // Şifreli binary oturum paketi (0x02)
    const buf = new Uint8Array(data);
    if (buf.length < 1 + 10 + 12 + 16 || buf[0] !== 0x02 || !cred || !keyBytes) return;
    const devId = dec.decode(buf.subarray(1, 11));
    if (devId !== cred.id) return;
    const nonce = buf.subarray(11, 23);
    const sealed = buf.subarray(23);
    const aad = enc.encode(`aerodrop:sess:${devId}:s2c`);
    const plain = AeroCrypto.open(keyBytes, nonce, sealed, aad);
    if (!plain) return;

    if (plain[0] === 123) { // '{' JSON
      let m;
      try { m = JSON.parse(dec.decode(plain)); } catch { return; }
      if (m.a === 'ok') this.ready = true;
      this.emit(m.a, m);
    } else {
      const [kind, id, body] = unpack(plain);
      this.emit('bin:' + kind, { id, body });
    }
  },

  buffered() { return this.ws ? this.ws.bufferedAmount : 0; },
};

setInterval(() => { if (link.ready) link.send({ a: 'ping' }); }, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) link.ensureAlive(); });
window.addEventListener('pageshow', () => link.ensureAlive());
window.addEventListener('focus', () => link.ensureAlive());
window.addEventListener('online', () => link.ensureAlive());

// iPhone / Android klavyesi açılınca metin çubuğunu tam klavyenin üstüne sabitle (yukarı kaymayı engelle)
let baseViewportH = window.innerHeight;
function fitViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  if (vv.height > baseViewportH) baseViewportH = vv.height;
  const kbOpen = document.activeElement === $('textIn') || vv.height < baseViewportH - 110;
  document.body.classList.toggle('kb-open', kbOpen);
  const appEl = $('app');
  appEl.style.height = Math.round(vv.height) + 'px';
  appEl.style.top = Math.round(vv.offsetTop) + 'px';
  if (kbOpen) window.scrollTo(0, 0);
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitViewport);
  window.visualViewport.addEventListener('scroll', fitViewport);
  fitViewport();
}
$('textIn').addEventListener('focus', () => {
  document.body.classList.add('kb-open');
  setTimeout(fitViewport, 60);
  setTimeout(fitViewport, 260);
});
$('textIn').addEventListener('blur', () => {
  setTimeout(() => {
    document.body.classList.remove('kb-open');
    fitViewport();
    window.scrollTo(0, 0);
  }, 80);
});

// ------------------------------------------------------------------ Onay / Olaylar
$('devName').value = store.get('aerodrop.devname') || guessDeviceName();

$('joinBtn').addEventListener('click', () => {
  const nm = ($('devName').value || '').trim() || guessDeviceName();
  store.set('aerodrop.devname', nm);
  $('joinErr').textContent = '';
  $('joinBtn').disabled = true;
  $('joinBtn').textContent = 'Bilgisayardan onay bekleniyor…';
  link.requestJoin(nm);
});

link.on('pairwait', (m) => {
  link.waitingApproval = true;
  link.denied = false;
  showView('join');
  $('joinErr').textContent = '';
  $('joinCode').textContent = m.code || '';
  $('joinCode').classList.toggle('hidden', !m.code);
  $('joinTitle').textContent = 'Onay Bekleniyor';
  const desc = $('joinDesc');
  desc.textContent = '';
  const bPc = document.createElement('b');
  bPc.textContent = m.pc || 'Bilgisayar';
  const bAllow = document.createElement('b');
  bAllow.textContent = 'İzin Ver';
  desc.append(bPc, ' ekranında aynı kodu görünce ', bAllow, ' de. Bu yalnızca bir kez gerekir.');
  $('joinBtn').disabled = true;
  $('joinBtn').textContent = 'Bilgisayardan onay bekleniyor…';
});

link.on('paired', (m) => {
  saveCred(m.id, m.key);
  link.waitingApproval = false;
  link.denied = false;
  $('joinCode').classList.add('hidden');
  $('joinBtn').disabled = false;
  $('joinBtn').textContent = 'Bağlantı İzni İste';
  setStatus(false);
  haptic('land');
  // Sunucudan "ok" paketi gelmezse yedek olarak auth gönder
  setTimeout(() => {
    if (!link.ready && cred && keyBytes) link.send({ a: 'auth' });
  }, 500);
});

link.on('pairerr', (m) => {
  link.waitingApproval = false;
  link.denied = true;
  showView('join');
  $('joinCode').classList.add('hidden');
  $('joinDesc').textContent = 'Bağlanmak için bilgisayardan izin gerekiyor.';
  $('joinTitle').textContent = 'Bilgisayara Bağlan';
  $('joinBtn').disabled = false;
  $('joinBtn').textContent = 'Tekrar İzin İste';
  const msgs = {
    rejected: 'Bilgisayardan istek reddedildi.',
    revoked: 'Bu telefonun izni bilgisayardan kaldırıldı.',
    timeout: 'Onay süresi doldu. Tekrar deneyebilirsin.',
    busy: 'Bilgisayarda bekleyen çok istek var, 1 dakika sonra dene.',
  };
  $('joinErr').textContent = msgs[m.why] || 'Bağlantı kurulamadı.';
  haptic('error');
});

link.on('no', (m) => {
  clearCred();
  link.ready = false;
  setStatus(false);
  if (m.revoked) {
    link.emit('pairerr', { why: 'revoked' });
    return;
  }
  // Eski anahtar geçersizse beklemeden otomatik yeniden bağlan
  const nm = store.get('aerodrop.devname') || guessDeviceName();
  link.requestJoin(nm);
});

link.on('ok', (m) => {
  pcName = m.name || '';
  applyTheme(m.theme);
  showView('main');
  layout();
  setStatus(true);
  renderInbox(m.outbox || []);
  showClip(m.clip || '');
});

link.on('down', () => {
  if ($('offline').classList.contains('hidden')) {
    if (!offlineTimer) setStatus(false);
    noteOffline();
  }
  $('joinBtn').disabled = false;
  $('joinBtn').textContent = 'Bağlantı İzni İste';
  for (const id of Object.keys(downloads)) {
    const d = downloads[id];
    if (d.timer) clearTimeout(d.timer);
    delete downloads[id];
    if (d.resolve) d.resolve(null);
  }
});

link.on('theme', (m) => applyTheme(m.theme));
link.on('offer', (m) => {
  addInbox(m.file, true);
  showIncomingDrop(m.file);
  toast('Bilgisayardan geldi: ' + m.file.name);
  haptic('land');
});
link.on('clip', (m) => showClip(m.text));
link.on('landed', () => { haptic('land'); burst(innerWidth / 2, 42, 26); });

// ------------------------------------------------------------------ PC Panosu
let clipText = '';
function showClip(text) {
  clipText = String(text || '');
  $('clip').classList.toggle('hidden', !clipText);
  $('clipText').textContent = clipText.replace(/\s+/g, ' ').slice(0, 200);
}

$('clipCopy').addEventListener('click', async () => {
  let ok = false;
  try { await navigator.clipboard.writeText(clipText); ok = true; } catch {
    const ta = document.createElement('textarea');
    ta.value = clipText;
    ta.readOnly = true;
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, clipText.length);
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  toast(ok ? 'Panoya kopyalandı' : 'Kopyalanamadı');
  haptic(ok ? 'tick' : 'error');
});

// ------------------------------------------------------------------ Bilgisayardan Gelenler & Galeri Önizleme
let inbox = [];
const mediaCache = {}; // id -> { blob, url, file, kind: 'image'|'video', name, size }
let activeGalleryItem = null;

// Büyük videolar belleğe alınmaz, normal dosya gibi iner
const MAX_PREVIEW = 45 * 1024 * 1024;
const isMediaItem = (it) => (isImage(it) || isVideo(it)) && (it.size || 0) <= MAX_PREVIEW;
const canShareFiles = (file) => Boolean(navigator.canShare && navigator.canShare({ files: [file] }));

function renderInbox(items) {
  inbox = items.slice(0, 30);
  drawInbox();
  // Gelen fotoğraf/videoları arka planda hemen indir ki küçük önizleme ve tek dokunuşla galeri hazır olsun
  for (const it of inbox.slice(0, 8)) {
    if (isMediaItem(it) && !mediaCache[it.id]) {
      prefetchMedia(it);
    }
  }
}

function addInbox(f, fresh) {
  inbox = [f, ...inbox.filter((x) => x.id !== f.id)].slice(0, 30);
  drawInbox(fresh ? f.id : null);
  if (isMediaItem(f) && !mediaCache[f.id]) {
    prefetchMedia(f);
  }
}

function drawInbox(freshId) {
  const box = $('inbox');
  $('inboxEmpty').classList.toggle('hidden', inbox.length > 0);
  box.innerHTML = '';
  for (const it of inbox) {
    const cached = mediaCache[it.id];
    const isMed = isMediaItem(it);
    const a = document.createElement('a');
    a.className = 'item' + (it.id === freshId ? ' fresh' : '');
    if (!isMed && it.dlUrl) {
      // Normal dosyalar (ZIP, PDF, DOCX vb.) doğrudan yerel HTTP akışıyla iPhone Dosyalar -> İndirilenler'e iner
      a.href = it.dlUrl;
      a.download = it.name;
      a.addEventListener('click', () => {
        toast('İndirme başladı · Dosyalar → İndirilenler');
        haptic('tick');
      });
    } else {
      a.href = '#';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        if (isMed) openInGallery(it);
        else downloadFile(it, false);
      });
    }
    const btnText = isMed ? 'Aç' : 'İndir';
    a.innerHTML = `<div class="ic"></div><div class="tx"><b></b><span></span></div><div class="dl">${btnText}</div>`;
    const ic = a.querySelector('.ic');
    if (cached && cached.kind === 'image') {
      const im = new Image();
      im.src = cached.url;
      ic.appendChild(im);
    } else if (cached && cached.kind === 'video') {
      const v = document.createElement('video');
      v.src = cached.url + '#t=0.1';
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      ic.appendChild(v);
      ic.insertAdjacentHTML('beforeend', '<span class="vbadge">▶</span>');
    } else if (it.thumb) {
      const im = new Image();
      im.src = it.thumb;
      ic.appendChild(im);
    } else {
      ic.textContent = extOf(it.name);
    }
    a.querySelector('b').textContent = it.name;
    a.querySelector('.tx span').textContent = human(it.size);
    box.appendChild(a);
  }
}

const downloads = {};
function resetDlTimeout(id) {
  const d = downloads[id];
  if (!d) return;
  clearTimeout(d.timer);
  d.timer = setTimeout(() => {
    if (downloads[id] !== d) return;
    delete downloads[id];
    d.resolve(null);
    if (!d.silent) toast('İndirme zaman aşımına uğradı, tekrar dene');
  }, 15000);
}

const PHONE_MIME_MAP = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heic', bmp: 'image/bmp',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm',
  '3gp': 'video/3gpp', pdf: 'application/pdf', zip: 'application/zip',
};
function guessPhoneMime(name, fallback) {
  const ext = (String(name || '').split('.').pop() || '').toLowerCase();
  return PHONE_MIME_MAP[ext] || fallback || 'application/octet-stream';
}

function downloadFile(it, silent = false) {
  if (downloads[it.id]) return downloads[it.id].promise;
  if (it && it.dlUrl) {
    if (!silent) toast('İndiriliyor…');
    const promise = (async () => {
      try {
        const res = await fetch(it.dlUrl, { cache: 'no-store' });
        if (!res.ok) throw new Error('http_' + res.status);
        const rawBlob = await res.blob();
        const name = it.name || 'dosya';
        const type = guessPhoneMime(name, rawBlob.type);
        const blob = rawBlob.type === type ? rawBlob : new Blob([rawBlob], { type });
        const file = new File([blob], name, { type });
        const url = URL.createObjectURL(blob);
        const kind = isImage({ name, type }) ? 'image' : isVideo({ name, type }) ? 'video' : 'file';
        const entry = { blob, url, file, kind, name, size: blob.size, dlUrl: it.dlUrl };

        if (kind === 'image' || kind === 'video') {
          if (mediaCache[it.id] && mediaCache[it.id].url) URL.revokeObjectURL(mediaCache[it.id].url);
          mediaCache[it.id] = entry;
          drawInbox();
          if (!silent) openInGallery(it);
          return entry;
        }
        if (!silent) {
          await saveBlobToDevice(entry);
          setTimeout(() => URL.revokeObjectURL(url), 30000);
        }
        return entry;
      } catch {
        if (!silent) toast('İndirilemedi');
        return null;
      } finally {
        if (downloads[it.id] && downloads[it.id].promise === promise) {
          delete downloads[it.id];
        }
      }
    })();
    downloads[it.id] = { promise };
    return promise;
  }

  if (!link.ready) {
    if (!silent) toast('Bağlantı yok');
    return Promise.resolve(null);
  }
  if (!silent) toast('İndiriliyor…');
  let resolveFn;
  const promise = new Promise((resolve) => { resolveFn = resolve; });
  downloads[it.id] = { parts: [], got: 0, acked: 0, meta: null, silent, item: it, resolve: resolveFn, promise, timer: null };
  resetDlTimeout(it.id);
  link.send({ a: 'get', id: it.id });
  return promise;
}

function prefetchMedia(it) {
  if (!link.ready || mediaCache[it.id] || downloads[it.id]) return;
  downloadFile(it, true);
}

async function saveBlobToDevice(entry) {
  if (!entry) return;
  if (canShareFiles(entry.file)) {
    try {
      await navigator.share({ files: [entry.file] });
      toast('Paylaşıldı');
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  if (entry.dlUrl) {
    const a = document.createElement('a');
    a.href = entry.dlUrl;
    a.download = entry.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(entry.kind === 'image' ? 'İndirildi · Fotoğrafa basılı tutup Galeriye kaydedebilirsin' : 'İndirme başladı · Dosyalar → İndirilenler');
    return;
  }
  const a = document.createElement('a');
  a.href = entry.url;
  a.download = entry.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (entry.kind === 'image') {
    toast('Fotoğrafa basılı tutup "Fotoğraflara Kaydet" diyebilirsin');
  } else if (entry.kind === 'video') {
    toast('İndirildi · Paylaş → Videoyu Kaydet seçebilirsin');
  } else {
    toast('✓ Dosya indirildi');
  }
}

async function openInGallery(it) {
  let entry = mediaCache[it.id];
  if (!entry) {
    toast('Yükleniyor…');
    entry = await downloadFile(it, true);
  }
  if (!entry) return toast('Yüklenemedi');
  activeGalleryItem = entry;
  const share = canShareFiles(entry.file);
  $('galSave').textContent = share ? 'Kaydet' : 'İndir';
  $('galTitle').textContent = entry.name;
  $('galSub').textContent = human(entry.size || entry.blob.size);
  const body = $('galBody');
  body.innerHTML = '';
  if (entry.kind === 'image') {
    const img = new Image();
    img.src = entry.url;
    img.alt = entry.name;
    body.appendChild(img);
    $('galHint').textContent = 'Galeriye eklemek için fotoğrafa basılı tut, sonra “Fotoğraflara Kaydet”i seç.';
  } else {
    const v = document.createElement('video');
    v.src = entry.url;
    v.controls = true;
    v.playsInline = true;
    v.autoplay = true;
    body.appendChild(v);
    $('galHint').textContent = share
      ? 'Galeriye eklemek için Kaydet’e bas, sonra “Videoyu Kaydet”i seç.'
      : 'Galeriye eklemek için önce indir, sonra Dosyalar’da Paylaş → “Videoyu Kaydet”i seç.';
  }
  $('galleryModal').classList.remove('hidden');
}

$('galClose').addEventListener('click', () => {
  $('galleryModal').classList.add('hidden');
  $('galBody').innerHTML = '';
  activeGalleryItem = null;
});
$('galSave').addEventListener('click', () => saveBlobToDevice(activeGalleryItem));

link.on('dl', (m) => { const d = downloads[m.id]; if (d) { d.meta = m; resetDlTimeout(m.id); } });
link.on('bin:D', ({ id, body }) => {
  const d = downloads[id];
  if (!d) return;
  resetDlTimeout(id);
  d.parts.push(body.slice());
  d.got += body.length;
  if (d.got - d.acked >= 1048576) {
    d.acked = d.got;
    link.send({ a: 'dlack', id, got: d.got });
  }
});
link.on('dlerr', (m) => {
  const d = downloads[m.id];
  if (!d) return;
  clearTimeout(d.timer);
  delete downloads[m.id];
  d.resolve(null);
  if (!d.silent) toast('İndirilemedi');
});
link.on('dlend', async (m) => {
  const d = downloads[m.id];
  if (!d) return;
  clearTimeout(d.timer);
  delete downloads[m.id];
  const name = d.meta ? d.meta.name : (d.item ? d.item.name : 'dosya');
  const type = d.meta ? d.meta.type : 'application/octet-stream';
  const blob = new Blob(d.parts, { type });
  const file = new File([blob], name, { type });
  const url = URL.createObjectURL(blob);
  const kind = isImage({ name, type }) ? 'image' : isVideo({ name, type }) ? 'video' : 'file';
  const dlUrl = d.item ? d.item.dlUrl : '';
  const entry = { blob, url, file, kind, name, size: blob.size, dlUrl };

  if (kind === 'image' || kind === 'video') {
    if (mediaCache[m.id] && mediaCache[m.id].url) URL.revokeObjectURL(mediaCache[m.id].url);
    mediaCache[m.id] = entry;
    drawInbox();
    d.resolve(entry);
    if (!d.silent) openInGallery(d.item || { id: m.id, name, size: blob.size });
    return;
  }

  d.resolve(entry);
  if (!d.silent) {
    await saveBlobToDevice(entry);
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
});

// ------------------------------------------------------------------ Dosya Seçme & Kart Yığını
let queue = [];
$('pickMedia').addEventListener('click', () => $('fileMedia').click());
$('pickFile').addEventListener('click', () => $('file').click());
$('addMore').addEventListener('click', () => $('file').click());
for (const id of ['file', 'fileMedia']) {
  $(id).addEventListener('change', (e) => {
    for (const f of e.target.files) addCard(f);
    e.target.value = '';
    layout();
  });
}
window.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { files.forEach(addCard); layout(); }
});

function addCard(file) {
  const el = document.createElement('div');
  el.className = 'card';
  const url = URL.createObjectURL(file);
  if (isImage(file)) {
    const img = new Image();
    img.src = url;
    img.alt = '';
    el.appendChild(img);
  } else if (isVideo(file)) {
    const v = document.createElement('video');
    v.src = url + '#t=0.1';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    el.appendChild(v);
    el.insertAdjacentHTML('beforeend', '<div class="play">▶</div>');
  } else {
    el.innerHTML = '<div class="doc"><div class="ext"></div><div class="nm"></div><div class="sz"></div></div>';
    el.querySelector('.ext').textContent = extOf(file.name);
    el.querySelector('.nm').textContent = file.name;
    el.querySelector('.sz').textContent = human(file.size);
  }
  const item = { file, url, el };
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'rm';
  rm.setAttribute('aria-label', 'Vazgeç: ' + (file.name || 'dosya'));
  rm.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  rm.addEventListener('click', () => {
    queue = queue.filter((q) => q !== item);
    el.remove();
    URL.revokeObjectURL(url);
    layout();
  });
  el.appendChild(rm);
  item.prev = makePreview(file).catch(() => null);
  queue.push(item);
  $('stack').appendChild(el);
  bindCard(item);
}

function layout() {
  const n = queue.length;
  // Seçim varken yalnızca gönderme görünür; son kart uçup bitene kadar düzen değişmez
  const sending = n > 0 || $('stack').childElementCount > 0;
  $('mainView').classList.toggle('sending', sending);
  $('pick').classList.toggle('hidden', sending);
  $('dock').classList.toggle('hidden', sending);
  $('sendbar').classList.toggle('hidden', !sending);
  $('stage').classList.toggle('hidden', !sending);
  if (n) $('sendAll').textContent = n > 1 ? n + ' dosyayı gönder' : 'Gönder';
  queue.forEach((it, i) => {
    const el = it.el;
    if (el.dataset.flying) return;
    el.style.zIndex = String(100 - i);
    el.classList.toggle('top', i === 0);
    const d = Math.min(i, 3);
    el.style.transition = 'transform .42s cubic-bezier(.2,1.3,.4,1), opacity .28s';
    el.style.transform = `translate(-50%, -50%) translateY(${d * 14}px) scale(${1 - d * 0.05}) rotate(${i ? (i % 2 ? 2.5 : -2.5) * d : 0}deg)`;
    el.style.opacity = i > 3 ? '0' : '1';
  });
}

async function makePreview(file) {
  let src = null, w = 0, h = 0, done = () => {};
  try {
    if (isImage(file)) {
      src = await createImageBitmap(file);
      w = src.width; h = src.height;
      done = () => src.close && src.close();
    } else if (isVideo(file)) {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      const url = URL.createObjectURL(file);
      v.src = url;
      await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = rej; setTimeout(rej, 4000); });
      v.currentTime = Math.min(0.5, (v.duration || 1) / 3);
      await new Promise((res) => { v.onseeked = res; setTimeout(res, 1500); });
      src = v; w = v.videoWidth; h = v.videoHeight;
      done = () => URL.revokeObjectURL(url);
    } else {
      return null;
    }
    if (!w || !h) return null;
    const k = Math.min(1, 640 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k);
    c.height = Math.round(h * k);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    done();
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.82));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } catch {
    done();
    return null;
  }
}

// ------------------------------------------------------------------ Yukarı İtme & Fırlatma Fiziği
function edgeOut(el) {
  const r = el.getBoundingClientRect();
  return Math.max(0, -r.top / Math.max(1, r.height));
}

function bindCard(item) {
  const el = item.el;
  let x0 = 0, y0 = 0, dx = 0, dy = 0, pts = [], active = false, hot = false;

  el.addEventListener('pointerdown', (e) => {
    if (queue[0] !== item || el.dataset.flying || e.target.closest('.rm')) return;
    active = true; hot = false;
    el.setPointerCapture(e.pointerId);
    x0 = e.clientX; y0 = e.clientY; dx = dy = 0;
    pts = [[e.timeStamp, e.clientX, e.clientY]];
    el.style.transition = 'none';
    liveStart(item);
  });

  el.addEventListener('pointermove', (e) => {
    if (!active) return;
    dx = e.clientX - x0; dy = e.clientY - y0;
    pts.push([e.timeStamp, e.clientX, e.clientY]);
    if (pts.length > 8) pts.shift();
    const lift = Math.min(1, Math.max(0, -dy / 180));
    el.style.transform = `translate(-50%, -50%) translate(${dx}px, ${dy}px) rotate(${dx / 18}deg) scale(${1 - lift * 0.08})`;
    const out = edgeOut(el);
    const nowHot = out >= 0.3;
    if (nowHot !== hot) {
      hot = nowHot;
      if (hot) haptic('tick');
    }
    el.classList.toggle('armed', dy < -90 || hot);
    liveMove(item, dx);
  });

  const finish = () => {
    if (!active) return;
    active = false;
    const now = pts[pts.length - 1];
    let ref = pts[0];
    for (const p of pts) if (now[0] - p[0] <= 80) { ref = p; break; }
    const dt = Math.max(1, now[0] - ref[0]);
    const vy = (now[2] - ref[2]) / dt;
    const vx = (now[1] - ref[1]) / dt;
    el.classList.remove('armed');

    if (edgeOut(el) >= 0.3 || (vy < -0.55 && dy < -30) || dy < -210) {
      fling(item, dx, dy, vx, vy);
    } else {
      if (link.ready && item.live) link.send({ a: 'cancel', id: item.fid });
      item.live = false;
      el.style.transition = 'transform .5s cubic-bezier(.2,1.5,.4,1)';
      layout();
    }
  };
  el.addEventListener('pointerup', finish);
  el.addEventListener('pointercancel', finish);
}

function liveStart(item) {
  item.live = false;
  item.fid = rid();
  if (!link.ready) return;
  item.live = true;
  link.send({ a: 'start', id: item.fid, name: item.file.name || 'foto', size: item.file.size, kind: isVideo(item.file) ? 'video' : '' });
  item.prev.then((p) => { if (p && link.ready) link.send(pack('P', item.fid, p)); });
}

let moveQueued = false;
function liveMove(item, dx) {
  if (!item.live || moveQueued) return;
  moveQueued = true;
  requestAnimationFrame(() => {
    moveQueued = false;
    if (!item.live || !link.ready) return;
    const r = item.el.getBoundingClientRect();
    link.send({
      a: 'move',
      id: item.fid,
      p: +edgeOut(item.el).toFixed(3),
      x: +((r.left + r.width / 2) / innerWidth).toFixed(3),
      r: +(dx / 18).toFixed(1),
    });
  });
}

function fling(item, dx, dy, vx, vy) {
  const el = item.el;
  el.dataset.flying = '1';
  haptic('drop');
  const rect = el.getBoundingClientRect();
  const toY = -(rect.top + rect.height * 0.9);
  const drift = dx + vx * 220;
  const dur = Math.max(260, Math.min(520, 420 / Math.max(0.6, -vy || 0.6)));
  el.style.transition = `transform ${dur}ms cubic-bezier(.3,.1,.7,1), opacity ${dur}ms ease-in`;
  el.style.transform = `translate(-50%, -50%) translate(${drift * 0.35}px, ${dy + toY}px) rotate(${drift / 14}deg) scale(.18)`;
  el.style.opacity = '0.85';
  queue = queue.filter((q) => q !== item);
  setTimeout(() => {
    $('flash').classList.add('on');
    setTimeout(() => $('flash').classList.remove('on'), 70);
    burst(rect.left + rect.width / 2, 10, 18);
  }, dur * 0.72);
  setTimeout(() => { el.remove(); layout(); }, dur + 40);
  layout();
  if (item.live) { link.send({ a: 'drop', id: item.fid }); item.live = false; }
  uploadFile(item);
}

let sendingAll = false;
$('sendAll').addEventListener('click', async () => {
  const n = queue.length;
  if (!n || sendingAll) return;
  if (!link.ready) {
    link.ensureAlive();
    toast('Bilgisayara bağlı değil');
    return;
  }
  sendingAll = true;
  if (n > 1) link.send({ a: 'batch', n });
  // Yalnızca basıldığı andaki kartlar: başarısız olup geri dönen dosya döngüye girmesin
  for (const item of [...queue]) {
    if (!queue.includes(item)) continue;
    if (!link.ready) break;
    liveStart(item);
    if (item.live) {
      const p = await Promise.race([item.prev, sleep(600)]);
      if (p) await sleep(60);
    }
    fling(item, (Math.random() - 0.5) * 60, -300, (Math.random() - 0.5) * 0.4, -1.4);
    await sleep(420);
  }
  sendingAll = false;
});

// ------------------------------------------------------------------ Dosya Gönderimi (Hızlı HTTP Akışı + Şifreli Yedek)
const uploads = {};
link.on('upgo', (m) => { const u = uploads[m.id]; if (u) u.go(m); });
link.on('upack', (m) => { const u = uploads[m.id]; if (u) { u.acked = m.got; u.tick(); } });
link.on('upok', (m) => { const u = uploads[m.id]; if (u) u.done(true, m); });
link.on('uperr', (m) => { const u = uploads[m.id]; if (u) u.done(false, m); });
link.on('down', () => {
  for (const id in uploads) {
    if (uploads[id].xhr) { try { uploads[id].xhr.abort(); } catch {} }
    uploads[id].done(false, { why: 'link' });
  }
});

async function uploadFile(item) {
  if (item.sent) return;
  item.sent = true;
  const { file } = item;
  const id = item.fid || rid();
  const u = (uploads[id] = { acked: 0, ulUrl: '', xhr: null });
  const result = new Promise((resolve) => {
    let started = false;
    u.go = (m) => {
      started = true;
      u.ulUrl = m && m.ulUrl ? m.ulUrl : '';
      resolve('go');
    };
    u.tick = () => {
      xferProgress(id, u.acked);
      if (u.wake) u.wake();
    };
    u.done = (ok, m) => {
      u.finished = { ok, m };
      if (!ok && u.xhr) { try { u.xhr.abort(); } catch {} }
      if (u.wake) u.wake();
      if (!started) resolve('err');
    };
  });

  if (!link.ready || !link.send({ a: 'up', id, name: file.name || 'dosya', size: file.size })) {
    delete uploads[id];
    return failUpload(item, 'Gönderilemedi, tekrar dene');
  }
  if ((await Promise.race([result, sleep(10000).then(() => 'late')])) !== 'go') {
    delete uploads[id];
    return failUpload(item, u.finished && u.finished.m.why === 'size' ? 'Dosya çok büyük' : 'Gönderilemedi');
  }

  xferStart(id, file);
  if (u.ulUrl) {
    await new Promise((resolveDone) => {
      const xhr = new XMLHttpRequest();
      u.xhr = xhr;
      xhr.open('POST', u.ulUrl, true);
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        u.acked = e.loaded;
        xferProgress(id, e.loaded);
      };
      const settle = (ok, m = {}) => {
        if (!u.finished) u.finished = { ok, m };
        resolveDone();
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) settle(true);
        else settle(false, { why: xhr.status === 413 ? 'size' : xhr.status === 507 ? 'write' : 'http' });
      };
      xhr.onerror = () => settle(false, { why: 'net' });
      xhr.onabort = () => settle(false, { why: 'abort' });
      xhr.send(file);
    });
  } else {
    const CH = 256 * 1024;
    for (let off = 0; off < file.size && !u.finished; off += CH) {
      while (!u.finished && (off - u.acked > 3 * 1048576 || link.buffered() > 4 * 1048576)) {
        await new Promise((r) => { u.wake = r; setTimeout(r, 400); });
      }
      if (u.finished) break;
      const buf = await file.slice(off, off + CH).arrayBuffer();
      if (!link.send(pack('U', id, buf))) { u.finished = { ok: false, m: {} }; break; }
    }
    if (!u.finished) link.send({ a: 'upend', id });
    const endWaitStart = Date.now();
    while (!u.finished) {
      if (Date.now() - endWaitStart > 30000) {
        u.finished = { ok: false, m: { why: 'timeout' } };
        break;
      }
      await new Promise((r) => { u.wake = r; setTimeout(r, 800); });
    }
  }

  delete uploads[id];
  item.el.remove();
  URL.revokeObjectURL(item.url);
  xferEnd(id, u.finished.ok);
  if (!u.finished.ok) {
    const why = u.finished.m && u.finished.m.why;
    failUpload(item, why === 'write' ? 'Bilgisayara yazılamadı, disk dolu olabilir' : 'Gönderilemedi, tekrar dene', true);
  }
}

function failUpload(item, msg, removed) {
  if (!removed) { item.el.remove(); URL.revokeObjectURL(item.url); }
  toast(msg);
  haptic('error');
  addCard(item.file);
  layout();
}

// ------------------------------------------------------------------ PC'den Canlı İnen Kart
const inc = { id: null, el: $('incoming'), card: $('incoming').querySelector('.card'), url: null };
let incDropTimer1 = null;
let incDropTimer2 = null;

function showIncomingDrop(file) {
  if (!file || inc.id) return;
  clearTimeout(incDropTimer1);
  clearTimeout(incDropTimer2);
  const img = inc.card.querySelector('img');
  const doc = inc.card.querySelector('.doc');
  img.classList.add('hidden');
  doc.classList.remove('hidden');
  doc.querySelector('.ext').textContent = extOf(file.name || '');
  doc.querySelector('.nm').textContent = file.name || '';
  inc.card.style.opacity = '';
  inc.el.classList.remove('hidden');
  placeIncoming(0, false);

  requestAnimationFrame(() => {
    inc.card.style.transition = 'transform .5s cubic-bezier(.2,1.4,.4,1)';
    inc.card.style.transform = 'translate(-50%, -50%) scale(1)';
    burst(innerWidth / 2, innerHeight * 0.45, 22);
  });

  incDropTimer1 = setTimeout(() => {
    inc.card.style.transition = 'transform .38s cubic-bezier(.5,0,.7,.4), opacity .38s';
    inc.card.style.transform = `translate(-50%, ${innerHeight * 0.35}px) scale(.2)`;
    inc.card.style.opacity = '0';
    incDropTimer2 = setTimeout(() => {
      inc.el.classList.add('hidden');
      inc.card.style.opacity = '';
    }, 380);
  }, 700);
}
link.on('pstart', (m) => {
  inc.id = m.id;
  const img = inc.card.querySelector('img');
  const doc = inc.card.querySelector('.doc');
  img.classList.add('hidden');
  doc.classList.remove('hidden');
  doc.querySelector('.ext').textContent = extOf(m.name || '');
  doc.querySelector('.nm').textContent = m.name || '';
  inc.el.classList.remove('hidden');
  placeIncoming(0, false);
});
link.on('bin:Q', ({ id, body }) => {
  if (id !== inc.id) return;
  if (inc.url) URL.revokeObjectURL(inc.url);
  inc.url = URL.createObjectURL(new Blob([body.slice()], { type: 'image/jpeg' }));
  const img = inc.card.querySelector('img');
  img.src = inc.url;
  img.classList.remove('hidden');
  inc.card.querySelector('.doc').classList.add('hidden');
});
link.on('pmove', (m) => { if (m.id === inc.id) placeIncoming(m.p, false); });
link.on('pcancel', (m) => {
  if (m.id !== inc.id) return;
  placeIncoming(-0.15, true);
  setTimeout(() => { if (inc.id === m.id) { inc.el.classList.add('hidden'); inc.id = null; } }, 450);
});
link.on('pdrop', (m) => {
  if (m.id !== inc.id) return;
  inc.card.style.transition = 'transform .55s cubic-bezier(.2,1.4,.4,1)';
  inc.card.style.transform = 'translate(-50%, -50%) scale(1)';
  haptic('land');
  burst(innerWidth / 2, innerHeight * 0.45, 28);
  link.send({ a: 'pgot', id: m.id });
  const f = Object.assign({}, m.file, inc.url ? { thumb: inc.url } : {});
  inc.url = null;
  setTimeout(() => {
    inc.card.style.transition = 'transform .45s cubic-bezier(.5,0,.7,.4), opacity .45s';
    inc.card.style.transform = `translate(-50%, ${innerHeight * 0.35}px) scale(.2)`;
    setTimeout(() => {
      inc.el.classList.add('hidden');
      inc.card.style.opacity = '';
      if (m.file) addInbox(f, true);
      inc.id = null;
    }, 430);
  }, 1200);
});

function placeIncoming(p, animate) {
  const card = inc.card;
  const h = card.offsetHeight || 380;
  const stageTop = inc.el.getBoundingClientRect().top;
  const y = -stageTop - h + Math.max(-0.2, p) * h;
  const centerY = y + h / 2 - inc.el.clientHeight / 2;
  card.style.transition = animate ? 'transform .4s cubic-bezier(.5,0,.7,.4)' : 'transform .06s linear';
  card.style.transform = `translate(-50%, -50%) translateY(${centerY}px)`;
}

// ------------------------------------------------------------------ Parçacık Efekti
const fx = $('fx');
const ctx = fx.getContext('2d');
let sparks = [];
let fxOn = false;

function burst(x, y, n) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cs = getComputedStyle(document.documentElement);
  const cols = ['--acc', '--acc2', '--ok'].map((v) => cs.getPropertyValue(v).trim() || '#fff');
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2;
    const s = 2 + Math.random() * 6;
    sparks.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s * 0.8 + 1, life: 1, c: cols[i % 3], r: 2 + Math.random() * 3 });
  }
  if (!fxOn) { fxOn = true; requestAnimationFrame(drawFx); }
}

function drawFx() {
  const d = devicePixelRatio || 1;
  if (fx.width !== innerWidth * d) { fx.width = innerWidth * d; fx.height = innerHeight * d; }
  ctx.setTransform(d, 0, 0, d, 0, 0);
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  for (const s of sparks) {
    s.x += s.vx; s.y += s.vy; s.vy += 0.18; s.life -= 0.022;
    ctx.globalAlpha = Math.max(0, s.life);
    ctx.fillStyle = s.c;
    ctx.beginPath();
    ctx.arc(s.x, s.y, Math.max(0.01, s.r * s.life), 0, Math.PI * 2);
    ctx.fill();
  }
  sparks = sparks.filter((s) => s.life > 0);
  if (sparks.length) requestAnimationFrame(drawFx);
  else { ctx.clearRect(0, 0, innerWidth, innerHeight); fxOn = false; }
}

// ------------------------------------------------------------------ Metin Gönderme (sızıntısız tek dinleyici)
const pendingTexts = new Set();
link.on('done', (m) => {
  if (!m.ref || !pendingTexts.has(m.ref)) return;
  pendingTexts.delete(m.ref);
  $('textIn').value = '';
  toast('Bilgisayara gönderildi');
  haptic('tick');
});

$('textForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const t = $('textIn').value.trim();
  if (!t) return;
  if (!link.ready) {
    link.ensureAlive();
    return toast('Bilgisayara bağlı değil');
  }
  const ref = rid();
  pendingTexts.add(ref);
  setTimeout(() => pendingTexts.delete(ref), 15000);
  link.send({ a: 'text', text: t, ref });
});

// ------------------------------------------------------------------ Başlat (Direkt ana ekran)
$('status').addEventListener('click', () => link.ensureAlive());
showView('main');
setStatus(false);
noteOffline();
layout();
link.connect();
