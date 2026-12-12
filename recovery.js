// Inicialização e recuperação do app: configurações que vivem no processo
// principal (não na tela), porque a tela pode ser justamente quem caiu.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const settingsFile = () => path.join(app.getPath('userData'), 'app-settings.json');
const logFile = () => path.join(app.getPath('userData'), 'recovery.log');

// Recuperar a tela sozinho é o padrão: um monitor com a janela morta não monitora.
// runInBackground: fechar a janela só esconde (o app segue monitorando na bandeja).
// startHidden: quando o Windows abre o app no login, ele já nasce na bandeja.
const DEFAULTS = { autoRecover: true, runInBackground: false, startHidden: false };
function readSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; }
  catch (e) { return { ...DEFAULTS }; }
}

// Argumento que o Windows passa ao abrir o app no login quando "iniciar
// escondido" está ligado. A tela de Configurações nunca vê isso: é só como o
// processo principal sabe que não deve mostrar a janela.
const HIDDEN_ARG = '--hidden';
const launchedHidden = () => process.argv.includes(HIDDEN_ARG);

// O Windows guarda o comando completo (exe + argumentos) no registro, e a
// consulta compara o comando inteiro -- então checa as duas formas (com e sem
// o argumento) pra enxergar também o atalho criado por versões anteriores.
function loginState() {
  if (!app.isPackaged) return { openAtLogin: false, blocked: false };
  const variants = [[], [HIDDEN_ARG]].map(args => app.getLoginItemSettings({ args }));
  const on = variants.find(v => v.openAtLogin);
  return {
    openAtLogin: !!on,
    // Windows: a pessoa pode ter desligado em Gerenciador de Tarefas > Inicializar,
    // e aí o registro continua lá mas o Windows não abre o app.
    blocked: !!on && on.executableWillLaunchAtLogin === false,
  };
}
// Registra (ou remove) o item de inicialização com o argumento certo. Remove
// as duas formas antes pra não sobrar uma entrada antiga.
function applyLogin(enabled, hidden) {
  app.setLoginItemSettings({ openAtLogin: false });
  app.setLoginItemSettings({ openAtLogin: false, args: [HIDDEN_ARG] });
  if (enabled) app.setLoginItemSettings({ openAtLogin: true, args: hidden ? [HIDDEN_ARG] : [] });
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try { fs.writeFileSync(settingsFile(), JSON.stringify(next)); } catch (e) { /* sem disco: segue com o valor em memória */ }
  return next;
}
function log(msg) {
  try { fs.appendFileSync(logFile(), `${new Date().toISOString()} ${msg}\n`); } catch (e) {}
}

// A tela pergunta uma vez, ao abrir, se foi reiniciada por falha (a mensagem
// pode chegar antes dela estar pronta pra ouvir, então é ela quem busca).
let pendingNote = null;
const consumeRecovery = () => { const n = pendingNote; pendingNote = null; return n; };

// Último sinal de vida de cada tela (webContents.id -> ms). A tela manda um a
// cada poucos segundos; se ela congelar, eles param.
const beats = new Map();
const noteHeartbeat = (webContentsId) => beats.set(webContentsId, Date.now());

/* Recarrega a tela se o processo dela cair ou congelar.
   - Queda: evento 'render-process-gone'.
   - Congelamento: sem sinal de vida por hangMs. Não dá pra usar o evento
     'unresponsive' do Electron: ele só dispara quando alguém interage com a
     janela, e um monitor parado numa sala nunca seria pego.
   - Limite de recargas numa janela de tempo: se estiver quebrando em loop
     (ex.: erro logo ao abrir), desiste em vez de piscar pra sempre.
   - Só a tela é recarregada; falha do processo principal não dá pra tratar
     daqui (nem JS roda mais) -- isso exigiria um vigia externo. */
function attachRecovery(win, opts = {}) {
  const {
    getSettings = readSettings,
    reloadDelayMs = 2000,
    hangMs = 3 * 60 * 1000,   // bem acima do 1 aviso/minuto que o Chromium dá a janela escondida
    checkMs = 20 * 1000,
    maxReloads = 5,
    windowMs = 2 * 60 * 1000,
  } = opts;
  const id = win.webContents.id;
  const times = [];
  let hangKilled = false;

  function recover(reason) {
    if (win.isDestroyed()) return;
    if (!getSettings().autoRecover) { log(`tela falhou (${reason}); recuperação automática desligada`); return; }
    const now = Date.now();
    while (times.length && now - times[0] > windowMs) times.shift();
    if (times.length >= maxReloads) { log(`tela falhou (${reason}); ${maxReloads} recargas em ${windowMs / 1000}s — desistindo`); return; }
    times.push(now);
    log(`tela falhou (${reason}); recarregando`);
    pendingNote = { ts: now, reason };
    setTimeout(() => { if (!win.isDestroyed()) win.webContents.reload(); }, reloadDelayMs);
  }

  win.webContents.on('render-process-gone', (e, details) => {
    if (details.reason === 'clean-exit') return;
    const reason = hangKilled ? 'hang' : details.reason;
    hangKilled = false;
    recover(reason);
  });

  // Cada carga da página zera o relógio (ainda não deu tempo de mandar sinal).
  win.webContents.on('did-start-loading', () => beats.set(id, Date.now()));
  beats.set(id, Date.now());

  const watch = setInterval(() => {
    if (win.isDestroyed()) return;
    if (Date.now() - (beats.get(id) || 0) < hangMs) return;
    if (!getSettings().autoRecover) return;
    log(`tela sem sinal de vida há ${Math.round(hangMs / 1000)}s; encerrando o processo dela`);
    hangKilled = true;
    beats.set(id, Date.now());   // não dispara de novo enquanto a recarga não termina
    // O 'render-process-gone' que isso dispara faz o resto (recarrega).
    win.webContents.forcefullyCrashRenderer();
  }, checkMs);
  win.on('closed', () => { clearInterval(watch); beats.delete(id); });
}

// Handlers que a tela de Configurações usa. Num único lugar pra o app e os
// testes registrarem exatamente os mesmos.
function registerIpc(ipcMain) {
  ipcMain.handle('startup-get', () => {
    const li = loginState();
    const st = readSettings();
    return {
      packaged: app.isPackaged,
      openAtLogin: li.openAtLogin,
      blockedByWindows: li.blocked,
      autoRecover: st.autoRecover,
      runInBackground: !!st.runInBackground,
      startHidden: !!st.startHidden,
    };
  });
  ipcMain.handle('startup-set-login', (event, enabled) => {
    if (!app.isPackaged) return { success: false, error: 'Só funciona no app instalado (não no modo de desenvolvimento).' };
    try { applyLogin(!!enabled, readSettings().startHidden); return { success: true }; }
    catch (e) { return { success: false, error: e.message || String(e) }; }
  });
  ipcMain.handle('startup-set-background', (event, enabled) => {
    writeSettings({ runInBackground: !!enabled });
    return { success: true };
  });
  // Trocar "iniciar escondido" refaz o item de inicialização se ele já existe.
  ipcMain.handle('startup-set-hidden', (event, enabled) => {
    writeSettings({ startHidden: !!enabled });
    if (!app.isPackaged) return { success: true };
    try { if (loginState().openAtLogin) applyLogin(true, !!enabled); return { success: true }; }
    catch (e) { return { success: false, error: e.message || String(e) }; }
  });
  ipcMain.handle('startup-set-recover', (event, enabled) => {
    writeSettings({ autoRecover: !!enabled });
    return { success: true };
  });
  ipcMain.handle('recovery-consume', () => consumeRecovery());
  ipcMain.on('app-heartbeat', (event) => noteHeartbeat(event.sender.id));
}

module.exports = { attachRecovery, registerIpc, launchedHidden, readSettings, writeSettings, consumeRecovery, noteHeartbeat };
