'use strict';
// The only things the pairing window may ask the main process for.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gamewallPair', {
  requestCode: () => ipcRenderer.invoke('pair:code'),
  getWelcome: () => ipcRenderer.invoke('pair:welcome'),
  onPaired: handler => ipcRenderer.on('pair:paired', (_event, name) => handler(String(name))),
});
