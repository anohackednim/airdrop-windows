const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_THEME } = require('../shared/themes');

const MAX_AUDIT = 200;

function defaultDataDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'AirDrop');
}

function defaultSaveDir() {
  return path.join(os.homedir(), 'Downloads', 'AirDrop');
}

const DEFAULTS = {
  port: 47820,
  saveDir: '',
  ip: '',
  lang: 'tr',
  theme: DEFAULT_THEME,
  islandPos: 'center',   // left | center | right
  islandSize: 'normal',  // small | normal | large
  islandBelow: true,     // tüm pencerelerin altında (masaüstü katmanında) kal
  idleHide: false,
  flight: true,
  phoneSide: 'right',    // left | center | right
  speed: 'normal',       // slow | normal | fast
  photoSize: 'normal',   // small | normal | large
  arc: 'normal',         // low | normal | high
  sound: true,
  clipShare: false,
  clipShield: true,
  shotsShare: false,
  media: true,
  requireApproval: false,
  welcomed: false,
  shelf: [],
  devices: {},           // devId -> { id, name, ip, paired, seen, keyEnc | key }
  audit: [],             // [{ t, kind, level, msg, ip?, device? }]
};

class Store {
  /**
   * @param {{ dir?: string, safeStorage?: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string } }} [opts]
   */
  constructor(opts = {}) {
    this.dir = opts.dir || defaultDataDir();
    this.path = path.join(this.dir, 'settings.json');
    this.safeStorage = opts.safeStorage || null;
    this.data = JSON.parse(JSON.stringify(DEFAULTS));
    this._keyCache = new Map(); // devId -> raw base64url key (in memory only)
    this.load();
  }

  _canSeal() {
    try {
      return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  load() {
    try {
      if (fs.existsSync(this.path)) {
        const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
        this.data = { ...JSON.parse(JSON.stringify(DEFAULTS)), ...raw };
      }
    } catch {
      // Corrupt file falls back cleanly to defaults
    }
    if (!this.data.saveDir) {
      this.data.saveDir = defaultSaveDir();
    }
    if (!this.data.devices || typeof this.data.devices !== 'object') {
      this.data.devices = {};
    }
    if (!Array.isArray(this.data.audit)) {
      this.data.audit = [];
    }
    // Decrypt stored device keys into memory
    this._keyCache.clear();
    for (const [id, dev] of Object.entries(this.data.devices)) {
      if (dev.keyEnc && this._canSeal()) {
        try {
          const plain = this.safeStorage.decryptString(Buffer.from(dev.keyEnc, 'base64'));
          this._keyCache.set(id, plain);
        } catch {
          // Key could not be decrypted on this machine/user profile
        }
      } else if (dev.key) {
        this._keyCache.set(id, dev.key);
      }
    }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.path + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.path);
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }

  update(patch) {
    Object.assign(this.data, patch);
    this.save();
  }

  /**
   * Stores a paired device, sealing its 256-bit key with Windows DPAPI (Electron safeStorage) when available.
   */
  putDevice(devId, info, rawKeyB64) {
    this._keyCache.set(devId, rawKeyB64);
    const record = {
      id: devId,
      name: info.name || 'Telefon',
      ip: info.ip || '',
      paired: info.paired || Date.now(),
      seen: info.seen || Date.now(),
    };
    if (this._canSeal()) {
      record.keyEnc = this.safeStorage.encryptString(rawKeyB64).toString('base64');
    } else {
      record.key = rawKeyB64;
    }
    this.data.devices[devId] = record;
    this.save();
    return this.publicDevice(devId);
  }

  getDeviceKey(devId) {
    return this._keyCache.get(devId) || null;
  }

  publicDevice(devId) {
    const d = this.data.devices[devId];
    if (!d) return null;
    return { id: d.id, name: d.name, ip: d.ip || '', paired: d.paired, seen: d.seen };
  }

  listDevices() {
    return Object.keys(this.data.devices).map((id) => this.publicDevice(id));
  }

  touchDevice(devId, ip) {
    const d = this.data.devices[devId];
    if (!d) return null;
    d.seen = Date.now();
    if (ip) d.ip = ip;
    return this.publicDevice(devId);
  }

  removeDevice(devId) {
    delete this.data.devices[devId];
    this._keyCache.delete(devId);
    this.save();
  }

  clearDevices() {
    this.data.devices = {};
    this._keyCache.clear();
    this.save();
  }

  addAudit(entry) {
    const item = {
      t: Date.now(),
      kind: entry.kind || 'info',
      level: entry.level || 'info', // info | ok | warn | danger
      msg: entry.msg || '',
      ip: entry.ip || '',
      device: entry.device || '',
    };
    this.data.audit.unshift(item);
    if (this.data.audit.length > MAX_AUDIT) {
      this.data.audit.length = MAX_AUDIT;
    }
    this.save();
    return item;
  }

  publicSettings() {
    const out = { ...this.data };
    out.devices = this.listDevices();
    out.dpapiProtected = this._canSeal();
    return out;
  }
}

module.exports = { Store, DEFAULTS, defaultDataDir, defaultSaveDir };
