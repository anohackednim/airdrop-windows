const { contextBridge, ipcRenderer, webUtils } = require('electron');

function on(channel, cb) {
  const fn = (_e, ...args) => cb(...args);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('aero', {
  // Flight overlay callbacks
  flightNear: (fid) => ipcRenderer.send('flight:near', fid),
  flightArrived: (fid) => ipcRenderer.send('flight:arrived', fid),
  flightIdle: () => ipcRenderer.send('flight:idle'),

  // Top-right corner throw portal callbacks
  cornerDropFiles: (paths) => ipcRenderer.send('corner:drop-files', paths),
  cornerDragActive: (active) => ipcRenderer.send('corner:drag-active', Boolean(active)),
  getPathForFile: (file) => (webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : file.path || ''),

  // Telefon bağlantı onayı
  resolveApproval: (id, ok) => ipcRenderer.send('approval:resolve', id, Boolean(ok)),
  onApproval: (cb) => on('approval:show', cb),

  // Subscriptions
  onFlightEvent: (cb) => on('flight:event', cb),
  onCornerEvent: (cb) => on('corner:event', cb),
});
