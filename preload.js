const { contextBridge, ipcRenderer } = require('electron');

// Ponte mínima e segura: a tela só consegue pedir uma leitura Modbus (host+porta+
// faixa de registros), nunca ganha acesso direto a Node/fs/rede. Tudo que sai daqui
// passa pelo main.js, que decide o que é permitido.
contextBridge.exposeInMainWorld('modbusAPI', {
  readAlarmPage: (host, port) => ipcRenderer.invoke('modbus-read-alarm-page', { host, port }),
  readGenerator: (host, port) => ipcRenderer.invoke('modbus-read-generator', { host, port }),
  sendGenControl: (host, port, action) => ipcRenderer.invoke('modbus-gen-control', { host, port, action }),
});

contextBridge.exposeInMainWorld('snmpAPI', {
  get: (host, port, community, oids) => ipcRenderer.invoke('snmp-get', { host, port, community, oids }),
  walk: (host, port, community, baseOid) => ipcRenderer.invoke('snmp-walk', { host, port, community, baseOid }),
});

contextBridge.exposeInMainWorld('updateAPI', {
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  restartAndInstall: () => ipcRenderer.invoke('restart-and-install'),
  onStatus: (callback) => ipcRenderer.on('update-status', (event, data) => callback(data)),
});

contextBridge.exposeInMainWorld('startupAPI', {
  get: () => ipcRenderer.invoke('startup-get'),
  setLogin: (enabled) => ipcRenderer.invoke('startup-set-login', !!enabled),
  setRecover: (enabled) => ipcRenderer.invoke('startup-set-recover', !!enabled),
  setBackground: (enabled) => ipcRenderer.invoke('startup-set-background', !!enabled),
  setHidden: (enabled) => ipcRenderer.invoke('startup-set-hidden', !!enabled),
  consumeRecovery: () => ipcRenderer.invoke('recovery-consume'),
  heartbeat: () => ipcRenderer.send('app-heartbeat'),
});

// Serviço do Windows (monitorar sem ninguém logado)
contextBridge.exposeInMainWorld('serviceAPI', {
  status: () => ipcRenderer.invoke('service-status'),
  install: () => ipcRenderer.invoke('service-install'),
  uninstall: () => ipcRenderer.invoke('service-uninstall'),
  touch: () => ipcRenderer.send('service-touch'),   // a configuração mudou: atualiza o que o serviço usa
});

contextBridge.exposeInMainWorld('mobileAPI', {
  getState: () => ipcRenderer.invoke('mobile-get-state'),
  setEnabled: (on) => ipcRenderer.invoke('mobile-set-enabled', !!on),
  setPort: (n) => ipcRenderer.invoke('mobile-set-port', n),
  setAutoOff: (h) => ipcRenderer.invoke('mobile-set-autooff', h),
  onEvent: (cb) => ipcRenderer.on('mobile-event', (event, ev) => cb(ev)),
  newCode: () => ipcRenderer.invoke('mobile-new-code'),
  revoke: (id) => ipcRenderer.invoke('mobile-revoke', id),
  publish: (snap) => ipcRenderer.send('mobile-publish', snap),
  onCommand: (cb) => ipcRenderer.on('mobile-command', (event, cmd) => cb(cmd)),
  commandResult: (reqId, result) => ipcRenderer.send('mobile-command-result', reqId, result),
});

contextBridge.exposeInMainWorld('notifyAPI', {
  sendEmail: (payload) => ipcRenderer.invoke('send-email', payload),
});

contextBridge.exposeInMainWorld('backupAPI', {
  save: (jsonString) => ipcRenderer.invoke('backup-save', jsonString),
  openFolder: () => ipcRenderer.invoke('backup-open-folder'),
});

contextBridge.exposeInMainWorld('secureAPI', {
  encrypt: (plainText) => ipcRenderer.invoke('secure-encrypt', plainText),
  decrypt: (cipherB64) => ipcRenderer.invoke('secure-decrypt', cipherB64),
  isAvailable: () => ipcRenderer.invoke('secure-available'),
});
