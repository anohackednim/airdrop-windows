const { spawn, execFile, execFileSync } = require('node:child_process');
const EventEmitter = require('node:events');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const HELPER_SCRIPT = path.join(__dirname, 'win-helper.ps1');
const RUN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_NAME = 'AirDrop';

class WinBridge extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.buf = '';
    this.ready = false;
    this.lbuttonDown = false;
    this.fullscreen = false;
    this.foregroundApp = '';
    this.stopped = false;
    this.restartTimer = null;
    this.restartDelay = 1000;
  }

  start() {
    if (!IS_WIN || this.proc) return;
    this.stopped = false;
    this.buf = '';
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_SCRIPT],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    this.proc = proc;
    proc.stdin.on('error', () => {});
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'ready') {
            this.ready = true;
            this.restartDelay = 1000;
            this.emit('ready');
          } else if (msg.type === 'drag') {
            this.lbuttonDown = Boolean(msg.down);
            this.emit('drag', this.lbuttonDown);
          } else if (msg.type === 'win') {
            const changedFs = msg.fullscreen !== this.fullscreen;
            this.fullscreen = Boolean(msg.fullscreen);
            this.foregroundApp = String(msg.app || '');
            if (changedFs) this.emit('fullscreen', this.fullscreen);
          }
        } catch {
          // Ignore malformed partial output
        }
      }
    });
    const onGone = () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      this.lbuttonDown = false;
      this.fullscreen = false;
      this.foregroundApp = '';
      if (this.stopped) return;
      // Yardımcı süreç beklenmedik kapanırsa artan aralıklarla yeniden başlat
      this.restartTimer = setTimeout(() => this.start(), this.restartDelay);
      this.restartDelay = Math.min(30_000, this.restartDelay * 2);
    };
    proc.on('exit', onGone);
    proc.on('error', onGone);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    if (!this.proc) return;
    try {
      this.proc.stdin.write('quit\n');
    } catch { /* noop */ }
    try {
      this.proc.kill();
    } catch { /* noop */ }
    this.proc = null;
  }
}

function allowPrivateFirewall(port) {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve(false);
    const p = Math.max(1024, Math.min(65530, parseInt(port, 10) || 47820));
    const cmd = [
      `netsh advfirewall firewall delete rule name="AeroDrop Yerel Wi-Fi" >nul 2>nul`,
      `netsh advfirewall firewall delete rule name="AirDrop Yerel Wi-Fi" >nul 2>nul`,
      `netsh advfirewall firewall delete rule name="AirDrop Sabit Adres (mDNS)" >nul 2>nul`,
      `netsh advfirewall firewall add rule name="AirDrop Yerel Wi-Fi" dir=in action=allow protocol=TCP localport=${p}-${p + 2} profile=private`,
      `netsh advfirewall firewall add rule name="AirDrop Sabit Adres (mDNS)" dir=in action=allow protocol=UDP localport=5353 profile=private`,
    ].join(' & ');
    const ps = `Start-Process cmd.exe -ArgumentList '/c ${cmd.replace(/'/g, "''")}' -Verb RunAs -WindowStyle Hidden -Wait`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true },
      (err) => resolve(!err)
    );
  });
}

function getAutostart() {
  if (!IS_WIN) return false;
  try {
    const out = execFileSync('reg.exe', ['query', RUN_REG_KEY, '/v', AUTOSTART_NAME], {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.includes(AUTOSTART_NAME);
  } catch {
    return false;
  }
}

function setAutostart(enabled, exePath, appRoot) {
  if (!IS_WIN) return false;
  try {
    if (enabled) {
      const cmd = `"${exePath}" "${appRoot}" --background`;
      execFileSync('reg.exe', ['add', RUN_REG_KEY, '/v', AUTOSTART_NAME, '/t', 'REG_SZ', '/d', cmd, '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      try {
        execFileSync('reg.exe', ['delete', RUN_REG_KEY, '/v', AUTOSTART_NAME, '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch { /* already removed */ }
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { WinBridge, allowPrivateFirewall, getAutostart, setAutostart };
