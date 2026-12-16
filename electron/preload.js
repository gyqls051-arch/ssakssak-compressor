'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('ssak', {
    pathForFile: (f) => webUtils.getPathForFile(f),
    presets: () => ipcRenderer.invoke('presets'),
    selectFiles: () => ipcRenderer.invoke('select-files'),
    registerInputs: (paths) => ipcRenderer.invoke('register-inputs', paths),
    selectOutputDir: () => ipcRenderer.invoke('select-output-dir'),
    probe: (p) => ipcRenderer.invoke('probe', p),
    assessFit: (args) => ipcRenderer.invoke('assess-fit', args),
    transcode: (args) => ipcRenderer.invoke('transcode', args),
    cancel: () => ipcRenderer.invoke('cancel'),
    setBatchRunning: (active) => ipcRenderer.invoke('set-batch-running', Boolean(active)),
    reveal: (p) => ipcRenderer.invoke('reveal', p),
    revealInput: (p) => ipcRenderer.invoke('reveal-input', p),
    saveJobs: (items) => ipcRenderer.invoke('save-jobs', items),
    saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    checkUpdate: (options) => ipcRenderer.invoke('check-update', options),
    getUpdatePrefs: () => ipcRenderer.invoke('get-update-prefs'),
    setUpdateAutoCheck: (enabled) => ipcRenderer.invoke('set-update-auto-check', enabled),
    snoozeUpdateAlerts: () => ipcRenderer.invoke('snooze-update-alerts'),
    skipUpdateVersion: (version) => ipcRenderer.invoke('skip-update-version', version),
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
    onUpdateCheckResult: (fn) => {
      const h = (_e, result) => fn(result);
      ipcRenderer.on('update-check-result', h);
      return () => ipcRenderer.removeListener('update-check-result', h);
    },
  });
}
