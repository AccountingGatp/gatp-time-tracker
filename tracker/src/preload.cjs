const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tracker', {
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  getState: () => ipcRenderer.invoke('get-state'),
  signIn: (email, password) => ipcRenderer.invoke('sign-in', { email, password }),
  signUp: (email, password) => ipcRenderer.invoke('sign-up', { email, password }),
  signOut: () => ipcRenderer.invoke('sign-out'),
  saveConfig: cfg => ipcRenderer.invoke('save-config', cfg),
  start: sel => ipcRenderer.invoke('start', sel),
  stop: () => ipcRenderer.invoke('stop'),
  select: sel => ipcRenderer.invoke('select', sel),
  refresh: () => ipcRenderer.invoke('refresh'),
  deleteScreenshot: () => ipcRenderer.invoke('delete-screenshot'),
  openDashboard: () => ipcRenderer.invoke('open-dashboard'),
  openScreenPermission: () => ipcRenderer.invoke('open-screen-permission'),
  setAutoLaunch: on => ipcRenderer.invoke('set-auto-launch', on),
  quit: () => ipcRenderer.invoke('quit'),
});
