'use strict';
// The only things the location window may ask the main process for.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gamewallLocation', {
  get: () => ipcRenderer.invoke('location:get'),
  save: choice => ipcRenderer.invoke('location:save', choice),
});
