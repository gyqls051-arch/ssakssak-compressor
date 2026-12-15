'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('ssak', {
    pathForFile: (f) => webUtils.getPathForFile(f),
    presets: () => ipcRenderer.invoke('presets'),
    selectFiles: () => ipcRenderer.invoke('select-files'),
    selectOutputDir: () => ipcRenderer.invoke('select-output-dir'),
    probe: (p) => ipcRenderer.invoke('probe', p),
    assessFit: (args) => ipcRenderer.invoke('assess-fit', args),
    transcode: (args) => ipcRenderer.invoke('transcode', args),
    cancel: () => ipcRenderer.invoke('cancel'),
    setBatchRunning: (active) => ipcRenderer.invoke('set-batch-running', Boolean(active)),
    reveal: (p) => ipcRenderer.invoke('reveal', p),
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    checkUpdate: () => ipcRenderer.invoke('check-update'),
    getPromo: () => ipcRenderer.invoke('get-promo'),
    onProgress: (fn) => {
      const h = (_e, p) => fn(p);
      ipcRenderer.on('progress', h);
      return () => ipcRenderer.removeListener('progress', h);
    },
    onEncoderReady: (fn) => {
      const h = (_e, enc) => fn(enc);
      ipcRenderer.on('encoder-ready', h);
      return () => ipcRenderer.removeListener('encoder-ready', h);
    },
  });
}
