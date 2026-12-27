/**
 * Generates iOS-style AirDrop icon and creates Desktop & Start Menu shortcuts (no console window).
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { renderIconPng, pngToIco } = require('../src/main/iconGen');

const root = path.resolve(__dirname, '..');
const assetsDir = path.join(root, 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

const png256 = renderIconPng(256);
const png32 = renderIconPng(32);
const icoPath = path.join(assetsDir, 'airdrop.ico');
fs.writeFileSync(icoPath, pngToIco(png256, 256));
fs.writeFileSync(path.join(assetsDir, 'tray.ico'), pngToIco(png32, 32));
fs.writeFileSync(path.join(assetsDir, 'icon-256.png'), png256);

if (process.platform === 'win32') {
  const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const ps = `
    $ws = New-Object -ComObject WScript.Shell
    $desktop = [Environment]::GetFolderPath('Desktop')
    $programs = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'
    foreach ($dir in @($desktop, $programs)) {
      $old = Join-Path $dir 'AeroDrop.lnk'
      if (Test-Path $old) { Remove-Item $old -Force -ErrorAction SilentlyContinue }
      $lnk = Join-Path $dir 'AirDrop.lnk'
      $s = $ws.CreateShortcut($lnk)
      $s.TargetPath = ${q(electronExe)}
      $s.Arguments = ${q(root)}
      $s.WorkingDirectory = ${q(root)}
      $s.IconLocation = ${q(icoPath)}
      $s.Description = 'AirDrop - Güvenli Yerel Dosya ve Pano Aktarımı'
      $s.Save()
    }
    Write-Output "OK"
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
  console.log('Kısayollar güncellendi: Masaüstü ve Başlat Menüsü (AirDrop)');
}
