// Gives the dashboard window the same Supabase project and sign-in as the tracker,
// so nobody has to sign in twice.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('TRACKER_BRIDGE', ipcRenderer.sendSync('dashboard-bridge'));
