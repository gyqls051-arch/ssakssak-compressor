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
    cancelProbe: (p) => ipcRenderer.invoke('cancel-probe', p),
    assessFit: (args) => ipcRenderer.invoke('assess-fit', args),
    transcode: (args) => ipcRenderer.invoke('transcode', args),
    cancel: () => ipcRenderer.invoke('cancel'),
    setBatchRunning: (active) => ipcRenderer.invoke('set-batch-running', Boolean(active)),
    reveal: (p) => ipcRenderer.invoke('reveal', p),
    revealInput: (p) => ipcRenderer.invoke('reveal-input', p),
    saveJobs: (items) => ipcRenderer.invoke('save-jobs', items),
    // 창이 닫히는 순간에 쓴다. 저장이 끝날 때까지 기다려야 하므로 동기로 보낸다.
    saveJobsNow: (items) => ipcRenderer.sendSync('save-jobs-now', items),
    saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    sendReport: () => ipcRenderer.invoke('send-report'),
    checkUpdate: (options) => ipcRenderer.invoke('check-update', options),
    updateNow: (expected) => ipcRenderer.invoke('update-now', expected),
    updateReinstall: () => ipcRenderer.invoke('update-reinstall'),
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
    onUpdateProgress: (fn) => {
      const h = (_e, p) => fn(p);
      ipcRenderer.on('update-progress', h);
      return () => ipcRenderer.removeListener('update-progress', h);
    },
    onUpdateOutcome: (fn) => {
      const h = (_e, outcome) => fn(outcome);
      ipcRenderer.on('update-outcome', h);
      return () => ipcRenderer.removeListener('update-outcome', h);
    },
    onUpdateCheckResult: (fn) => {
      const h = (_e, result) => fn(result);
      ipcRenderer.on('update-check-result', h);
      return () => ipcRenderer.removeListener('update-check-result', h);
    },
  });
}
