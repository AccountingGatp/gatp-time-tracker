const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tracker', {
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  getState: () => ipcRenderer.invoke('get-state'),
  setCompact: compact => ipcRenderer.invoke('set-compact', compact),
  showTrackerMenu: () => ipcRenderer.invoke('show-tracker-menu'),
  signInWithGoogle: () => ipcRenderer.invoke('google-sign-in'),
  cancelGoogleSignIn: () => ipcRenderer.invoke('cancel-google-sign-in'),
  signOut: () => ipcRenderer.invoke('sign-out'),
  saveConfig: cfg => ipcRenderer.invoke('save-config', cfg),
  start: sel => ipcRenderer.invoke('start', sel),
  stop: () => ipcRenderer.invoke('stop'),
  resolveIdle: choice => ipcRenderer.invoke('resolve-idle', choice),
  select: sel => ipcRenderer.invoke('select', sel),
  refresh: () => ipcRenderer.invoke('refresh'),
  openDashboard: () => ipcRenderer.invoke('open-dashboard'),
  openScreenPermission: () => ipcRenderer.invoke('open-screen-permission'),
  setAutoLaunch: on => ipcRenderer.invoke('set-auto-launch', on),
  quit: () => ipcRenderer.invoke('quit'),
});
