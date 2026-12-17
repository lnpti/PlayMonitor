const { app, BrowserWindow, Menu, Tray, nativeImage, shell, globalShortcut, ipcMain, safeStorage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { autoUpdater } = require('electron-updater');
const nodemailer = require('nodemailer');
const snmp = require('net-snmp');
const recovery = require('./recovery');
const { createMobileServer, makeCommandBridge, registerMobileIpc } = require('./mobile-server');
const { execFile } = require('child_process');
const svc = require('./service-mode');

// Modo serviço: o mesmo app, iniciado pelo serviço do Windows, sem ninguém
// logado. Roda escondido, com os dados numa pasta própria (a conta do serviço
// não enxerga o perfil da pessoa) e sai assim que a pessoa abre o app.
const ENGINE = process.argv.includes('--service-engine');
if (ENGINE) {
  const engineDir = path.join(svc.sharedDir(), 'engine');
  try { fs.mkdirSync(engineDir, { recursive: true }); } catch (e) {}
  app.setPath('userData', engineDir);
  app.disableHardwareAcceleration();   // sem tela/GPU na sessão do serviço
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// O motor roda sem tela nem console: o que acontece com ele fica em engine.log
// (na pasta comum do serviço), pra dar pra entender se não subir.
function engineLog(msg) {
  if (!ENGINE) return;
  try {
    const f = path.join(svc.sharedDir(), 'engine.log');
    try { if (fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.old'); } catch (e) {}
    fs.appendFileSync(f, new Date().toISOString() + ' ' + msg + '\n');
  } catch (e) {}
}
if (ENGINE) {
  engineLog('motor iniciando; dados em ' + app.getPath('userData'));
  process.on('uncaughtException', (e) => engineLog('erro não tratado: ' + (e && e.stack || e)));
  process.on('unhandledRejection', (e) => engineLog('promessa rejeitada: ' + (e && e.stack || e)));
  app.on('child-process-gone', (ev, d) => engineLog('processo interno caiu: ' + JSON.stringify(d)));
}

let mainWindow = null;
let tray = null;
// Verdadeiro quando o app está de fato saindo (menu da bandeja, instalar
// atualização, desligar o Windows). Sem isso, "fechar vai pra bandeja" também
// seguraria o encerramento de verdade.
let quitting = false;

// Uma instância só: com "Iniciar com o Windows", é fácil o app já estar aberto
// quando alguém clica no atalho -- duas instâncias rodariam dois monitores em
// paralelo (leituras e notificações em dobro). A segunda só traz a janela da
// primeira pra frente.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
app.on('second-instance', showMainWindow);

// Ícone na bandeja do Windows (perto do relógio): é por onde se reabre a janela
// e se sai de vez quando o app roda em segundo plano.
function createTray() {
  if (tray) return;
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'PlayMonitor.png')).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('PlayMonitor — monitorando');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Abrir PlayMonitor', click: showMainWindow },
      { type: 'separator' },
      { label: 'Sair do PlayMonitor', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', showMainWindow);
  } catch (e) {
    console.error('[tray] não criou o ícone da bandeja:', e.message);
    tray = null;
  }
}

recovery.registerIpc(ipcMain);

// Acesso pelo celular (desligado até a pessoa ligar em Configurações > Celular).
// Criado só depois da inicialização (initMobile): no modo serviço, as
// configurações do celular chegam pelo bastão antes de ele nascer.
let mobile = null;
function initMobile() {
mobile = createMobileServer({
  dataDir: app.getPath('userData'),
  staticDir: path.join(__dirname, 'mobile'),
  getVersion: () => app.getVersion(),
  sendCommand: makeCommandBridge(ipcMain, () => mainWindow),
  log: (msg) => console.log('[mobile]', msg),
  // Avisos de segurança: vão pra tela (histórico + e-mail/Telegram) e, pra
  // pareamento e tentativas suspeitas, também viram notificação do Windows --
  // assim aparecem mesmo com o app minimizado.
  onEvent: (ev) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mobile-event', ev);
    if (!ENGINE && (ev.type === 'paired' || ev.type === 'pair-locked') && Notification.isSupported()) {
      new Notification({
        title: ev.type === 'paired' ? 'PlayMonitor: celular pareado' : 'PlayMonitor: tentativas de pareamento',
        body: ev.type === 'paired'
          ? `"${ev.deviceName}" ganhou acesso ao painel. Se não foi você, remova em Configurações → Celular.`
          : 'Muitos códigos errados vindos de ' + (ev.ip || 'um aparelho da rede') + '. O pareamento foi bloqueado.',
      }).show();
    }
  },
});
registerMobileIpc(ipcMain, mobile);
}

// ── Alertas por e-mail (SMTP) ──
// Envio via main process porque SMTP não é HTTP — a tela não consegue fazer
// isso sozinha por fetch(). O servidor/credenciais vêm da própria tela
// (configurados pelo usuário), nunca ficam hardcoded aqui.
ipcMain.handle('send-email', async (event, { smtp, to, subject, text }) => {
  if (!smtp || !smtp.host) return { success: false, error: 'SMTP não configurado' };
  if (!Array.isArray(to) || !to.length) return { success: false, error: 'sem destinatários' };
  try {
    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: Number(smtp.port) || 587,
      secure: !!smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: smtp.pass || '' } : undefined,
    });
    await transporter.sendMail({
      from: smtp.from || smtp.user,
      to: to.join(','),
      subject,
      text,
    });
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
});

// ── Credenciais em repouso (senha SMTP, token do bot, senha de transmissor,
// community SNMP) ── cifradas com safeStorage (DPAPI no Windows, Keychain no
// macOS, libsecret no Linux) antes de ir pro localStorage/backup automático,
// pra não ficarem em texto puro em disco. Amarrado à conta do SO desta
// máquina — por isso Exportar/Importar (ação manual do usuário) continua em
// texto puro de propósito, senão a config vira inútil ao mover pra outro PC.
ipcMain.handle('secure-encrypt', (event, plainText) => {
  if (typeof plainText !== 'string' || !plainText) return null;
  if (!safeStorage.isEncryptionAvailable()) return null;
  return safeStorage.encryptString(plainText).toString('base64');
});
ipcMain.handle('secure-decrypt', (event, cipherB64) => {
  if (typeof cipherB64 !== 'string' || !cipherB64) return null;
  try { return safeStorage.decryptString(Buffer.from(cipherB64, 'base64')); }
  catch (e) { return null; }
});
ipcMain.handle('secure-available', () => safeStorage.isEncryptionAvailable());

// ── MODBUS TCP (Página 8 do GenComm — Condições de Alarme) ──
// Unit ID 0 confirmado por teste real contra um DSE855/6120 MKIII (unit id
// padrão 1 retorna "Illegal function" nesse equipamento).
// Implementação própria via net.Socket: a biblioteca modbus-serial se mostrou
// não-confiável especificamente dentro do Electron em modo app completo
// (falha com "Illegal function" mesmo com conexão TCP e unit id corretos);
// esta implementação bruta foi testada e funciona em todos os contextos.
const MODBUS_UNIT_ID = 0;
const MODBUS_TIMEOUT_MS = 4000;
const ALARM_PAGE_START = 2048; // pagina 8 * 256
const ALARM_PAGE_END = 2304;   // pagina 9 * 256 (exclusivo)
const MODBUS_CHUNK = 20;

let modbusTxId = 0;

// O TCP entrega bytes, não mensagens: a resposta Modbus pode chegar partida em
// vários pacotes. Junta até ter a mensagem inteira (o cabeçalho MBAP informa o
// tamanho nos bytes 4-5) e só então a entrega; erro de leitura vira rejeição em
// vez de exceção solta no processo principal.
function onModbusResponse(socket, handle, fail) {
  let acc = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    acc = Buffer.concat([acc, chunk]);
    if (acc.length < 6) return;
    const total = 6 + acc.readUInt16BE(4);
    if (acc.length < total) return;
    try { handle(acc.subarray(0, total)); } catch (e) { fail(e); }
  });
}

function readHoldingRegisters(host, port, startAddr, quantity) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    const txId = (modbusTxId = (modbusTxId + 1) & 0xffff);
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(val);
    };
    socket.setTimeout(MODBUS_TIMEOUT_MS);
    socket.on('timeout', () => finish(reject, new Error('timeout')));
    socket.on('error', (e) => finish(reject, e));
    socket.connect(port, host, () => {
      const buf = Buffer.alloc(12);
      buf.writeUInt16BE(txId, 0);
      buf.writeUInt16BE(0, 2);
      buf.writeUInt16BE(6, 4);
      buf.writeUInt8(MODBUS_UNIT_ID, 6);
      buf.writeUInt8(3, 7); // function 3 = read holding registers
      buf.writeUInt16BE(startAddr, 8);
      buf.writeUInt16BE(quantity, 10);
      socket.write(buf);
    });
    socket.on('close', () => finish(reject, new Error('conexão encerrada antes da resposta')));
    onModbusResponse(socket, (data) => {
      const funcCode = data[7];
      if (funcCode & 0x80) {
        finish(reject, new Error('exception code ' + data[8]));
        return;
      }
      const byteCount = data[8];
      if (!(data.length >= 9 + byteCount)) throw new Error('resposta Modbus incompleta');
      const regs = [];
      for (let i = 0; i < byteCount / 2; i++) regs.push(data.readUInt16BE(9 + i * 2));
      finish(resolve, regs);
    }, (e) => finish(reject, e));
  });
}

// Cache do limite de registradores implementados por host:porta, pra não
// repetir a descoberta (várias conexões, halving) a cada ciclo de polling —
// só refaz se o dispositivo parar de responder no limite conhecido (reinício,
// firmware diferente, etc).
const alarmRangeCache = new Map();

async function readModbusAlarmPage(host, port) {
  const cacheKey = host + ':' + port;
  const cachedEnd = alarmRangeCache.get(cacheKey);
  if (cachedEnd != null) {
    try {
      const regs = await readHoldingRegisters(host, port, ALARM_PAGE_START, cachedEnd - ALARM_PAGE_START + 1);
      const registers = {};
      for (let i = 0; i < regs.length; i++) registers[ALARM_PAGE_START + i] = regs[i];
      return { success: true, registers };
    } catch (e) {
      alarmRangeCache.delete(cacheKey); // dispositivo mudou — refaz a descoberta abaixo
    }
  }

  // Nem todo controlador implementa a página 8 inteira (256 registradores) —
  // em testes reais, um DSE855/6120 MKIII só respondeu até o registrador 2080
  // e rejeitou (exception 1 / Illegal Function) qualquer leitura que
  // ultrapassasse esse limite, mesmo com endereço inicial válido, e mesmo
  // que o próprio endereço inicial fosse implementado. Por isso, quando um
  // bloco falha, tentamos de novo com metade do tamanho até achar exatamente
  // onde termina a faixa implementada (em vez de descartar tudo que sobrou).
  const registers = {};
  let start = ALARM_PAGE_START;
  let chunk = MODBUS_CHUNK;
  let firstError = null;
  while (start < ALARM_PAGE_END) {
    const len = Math.min(chunk, ALARM_PAGE_END - start);
    try {
      const regs = await readHoldingRegisters(host, port, start, len);
      for (let i = 0; i < regs.length; i++) registers[start + i] = regs[i];
      start += len;
      chunk = MODBUS_CHUNK;
    } catch (e) {
      if (firstError === null) firstError = e;
      if (len === 1) break; // este endereço não é implementado; para por aqui
      chunk = Math.max(1, Math.floor(len / 2));
    }
  }
  if (Object.keys(registers).length === 0) {
    return { success: false, error: (firstError && firstError.message) || String(firstError) };
  }
  alarmRangeCache.set(cacheKey, ALARM_PAGE_START + Object.keys(registers).length - 1);
  return { success: true, registers };
}

ipcMain.handle('modbus-read-alarm-page', async (event, { host, port }) => {
  if (!host || typeof host !== 'string') return { success: false, error: 'host inválido' };
  const p = Number(port) || 502;
  return readModbusAlarmPage(host, p);
});

// ── MODBUS TCP (Páginas 3, 4 e 7 — Status, Instrumentação Básica e
// Acumulada) — pra geradores sem módulo/API JSON (ex.: sem DSE855 web, só um
// gateway Modbus TCP direto no controlador). Endereços e escalas conferidos
// ao vivo contra um DSE855/6120 MKIII, batendo exatamente com os valores já
// exibidos pelo JSON (pressão de óleo, bateria, RPM, horas de funcionamento,
// partidas) — confirma também a ordem big-endian dos pares de 32 bits.
const GEN_PAGE3_START = 768;  // pagina 3 * 256 — status do grupo gerador
const GEN_PAGE3_LEN = 10;
const GEN_PAGE4_START = 1024; // pagina 4 * 256 — instrumentação básica
const GEN_PAGE4_LEN = 49;
const GEN_PAGE7_START = 1798; // pagina 7 * 256 + 6 — instrumentação acumulada (run time/partidas)
const GEN_PAGE7_LEN = 12;

async function readGenModbusFull(host, port) {
  try {
    const p3 = await readHoldingRegisters(host, port, GEN_PAGE3_START, GEN_PAGE3_LEN);
    const p4 = await readHoldingRegisters(host, port, GEN_PAGE4_START, GEN_PAGE4_LEN);
    const p7 = await readHoldingRegisters(host, port, GEN_PAGE7_START, GEN_PAGE7_LEN);
    const alarm = await readModbusAlarmPage(host, port);
    return { success: true, p3, p4, p7, alarm };
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
}

ipcMain.handle('modbus-read-generator', async (event, { host, port }) => {
  if (!host || typeof host !== 'string') return { success: false, error: 'host inválido' };
  const p = Number(port) || 502;
  return readGenModbusFull(host, p);
});

// ── MODBUS TCP escrita (Página 16 — Registradores de Controle) ──
// Função 16 (write multiple registers): escreve uma "chave" de controle no
// registrador 8 e seu complemento de um (~key & 0xFFFF) no registrador 9,
// numa única mensagem — é assim que a GenComm define comandos remotos
// (Parar/Auto/Manual/Partida), documentado na SP-228 seção 8.17. Cada chave
// equivale a apertar o botão físico correspondente no controlador.
function writeMultipleRegisters(host, port, startAddr, values) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    const txId = (modbusTxId = (modbusTxId + 1) & 0xffff);
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(val);
    };
    socket.setTimeout(MODBUS_TIMEOUT_MS);
    socket.on('timeout', () => finish(reject, new Error('timeout')));
    socket.on('error', (e) => finish(reject, e));
    socket.connect(port, host, () => {
      const byteCount = values.length * 2;
      const buf = Buffer.alloc(13 + byteCount);
      buf.writeUInt16BE(txId, 0);
      buf.writeUInt16BE(0, 2);
      buf.writeUInt16BE(7 + byteCount, 4);
      buf.writeUInt8(MODBUS_UNIT_ID, 6);
      buf.writeUInt8(16, 7); // function 16 = write multiple registers
      buf.writeUInt16BE(startAddr, 8);
      buf.writeUInt16BE(values.length, 10);
      buf.writeUInt8(byteCount, 12);
      values.forEach((v, i) => buf.writeUInt16BE(v & 0xFFFF, 13 + i * 2));
      socket.write(buf);
    });
    socket.on('close', () => finish(reject, new Error('conexão encerrada antes da resposta')));
    onModbusResponse(socket, (data) => {
      const funcCode = data[7];
      if (funcCode & 0x80) {
        finish(reject, new Error('exception code ' + data[8]));
        return;
      }
      finish(resolve, true);
    }, (e) => finish(reject, e));
  });
}

const GEN_CONTROL_ADDR = 16 * 256 + 8; // pagina 16, registrador 8 (chave) + 9 (complemento)
const GEN_CONTROL_KEYS = {
  stop: 35700,   // Select Stop mode
  auto: 35701,   // Select Auto mode
  manual: 35702, // Select Manual mode
  start: 35705,  // Start engine (só funciona em modo Manual/Teste)
};

async function sendGenControl(host, port, action) {
  const key = GEN_CONTROL_KEYS[action];
  if (!key) return { success: false, error: 'ação inválida' };
  try {
    await writeMultipleRegisters(host, port, GEN_CONTROL_ADDR, [key, (~key) & 0xFFFF]);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
}

ipcMain.handle('modbus-gen-control', async (event, { host, port, action }) => {
  if (!host || typeof host !== 'string') return { success: false, error: 'host inválido' };
  const p = Number(port) || 502;
  return sendGenControl(host, p, action);
});

// ── SNMP (transmissores Synteck RUS, MIB SINTECK-RUS-SNMP-MIB) ──
// Igual ao Modbus, SNMP é UDP puro — a tela não consegue fazer isso sozinha
// via fetch(). Usa a lib net-snmp (BER/ASN.1 é complexo demais pra valer a
// pena reimplementar à mão, diferente do framing simples do Modbus TCP).
// Alguns OIDs podem não existir em certos firmwares/modelos (confirmado ao
// vivo contra um transmissor real: 4 dos 24 OIDs voltaram "NoSuchObject") —
// por isso um OID individual faltando vira `null` no resultado, não faz o
// pedido inteiro falhar; só timeout/erro de sessão retorna success:false.
function snmpGet(host, port, community, oids) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => { if (settled) return; settled = true; resolve(val); };
    let session;
    try {
      session = snmp.createSession(host, community || 'public', {
        port: Number(port) || 161,
        version: snmp.Version2c,
        timeout: 4000,
        retries: 1,
      });
    } catch (e) {
      finish({ success: false, error: e.message || String(e) });
      return;
    }
    session.on('error', (err) => {
      try { session.close(); } catch (e) {}
      finish({ success: false, error: (err && err.message) || String(err) });
    });
    session.get(oids, (error, varbinds) => {
      try { session.close(); } catch (e) {}
      if (error) { finish({ success: false, error: error.message || String(error) }); return; }
      const values = {};
      for (const vb of varbinds) {
        if (snmp.isVarbindError(vb)) { values[vb.oid] = null; continue; }
        let v = vb.value;
        if (Buffer.isBuffer(v)) {
          // texto vira texto; bytes (MAC, data etc.) viram 0x… em vez de caracteres quebrados
          const txt = v.toString('utf8').replace(/\0+$/, '');
          v = /[\x00-\x08\x0e-\x1f\uFFFD]/.test(txt) ? '0x' + v.toString('hex') : txt;
        }
        values[vb.oid] = v;
      }
      finish({ success: true, values });
    });
  });
}

ipcMain.handle('snmp-get', async (event, { host, port, community, oids }) => {
  if (!host || typeof host !== 'string') return { success: false, error: 'host inválido' };
  if (!Array.isArray(oids) || !oids.length) return { success: false, error: 'oids inválidos' };
  return snmpGet(host, port, community, oids);
});

// Varredura (snmpwalk) de uma subárvore — ferramenta pra descobrir os OIDs de um
// transmissor novo quando ainda não se tem o MIB. Só leitura (GETBULK/GETNEXT).
const SNMP_WALK_MAX_ROWS = 4000;
const SNMP_WALK_MAX_MS = 90000;
function snmpFormatValue(v) {
  if (Buffer.isBuffer(v)) {
    const printable = v.length > 0 && v.every(b => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127));
    return printable ? v.toString('utf8') : (v.length ? '0x' + v.toString('hex') : '');
  }
  return v;
}
function snmpWalk(host, port, community, baseOid) {
  return new Promise((resolve) => {
    let settled = false, timer = null, session;
    const rows = [];
    let truncated = false;
    const finish = (val) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); try { session && session.close(); } catch (e) {} resolve(val); };
    try {
      session = snmp.createSession(host, community || 'public', { port: Number(port) || 161, version: snmp.Version2c, timeout: 4000, retries: 1 });
    } catch (e) { finish({ success: false, error: e.message || String(e) }); return; }
    session.on('error', (err) => finish({ success: false, error: (err && err.message) || String(err) }));
    timer = setTimeout(() => finish(rows.length ? { success: true, rows, truncated: true } : { success: false, error: 'tempo esgotado' }), SNMP_WALK_MAX_MS);
    session.subtree(baseOid, 20, (varbinds) => {
      for (const vb of varbinds) {
        if (snmp.isVarbindError(vb)) continue;
        if (rows.length >= SNMP_WALK_MAX_ROWS) { truncated = true; continue; }
        rows.push({ oid: vb.oid, value: snmpFormatValue(vb.value) });
      }
    }, (error) => {
      if (error && !rows.length) finish({ success: false, error: error.message || String(error) });
      else finish({ success: true, rows, truncated });
    });
  });
}
ipcMain.handle('snmp-walk', async (event, { host, port, community, baseOid }) => {
  if (!host || typeof host !== 'string') return { success: false, error: 'host inválido' };
  const base = String(baseOid || '1.3.6.1.4.1').trim();
  if (!/^\d+(\.\d+)*$/.test(base)) return { success: false, error: 'OID base inválido' };
  return snmpWalk(host, port, community, base);
});

// ── Backup automático da configuração ──
// Grava em arquivo (não em localStorage) de propósito: o objetivo é
// sobreviver a um localStorage/perfil do Chromium corrompido, não só a
// uma edição ruim salva sem querer — se o backup morasse no mesmo lugar
// que pode corromper, não protegeria contra o cenário que mais importa.
const BACKUP_RETENTION_DAYS = 7; // por idade, não por contagem — salvar várias vezes no mesmo dia não deve custar dias de histórico
function getBackupDir() {
  const dir = path.join(app.getPath('userData'), 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}
ipcMain.handle('backup-save', async (event, jsonString) => {
  try {
    if (typeof jsonString !== 'string' || !jsonString) return { success: false, error: 'configuração inválida' };
    const dir = getBackupDir();
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(dir, `config-${ts}.json`);
    fs.writeFileSync(filePath, jsonString, 'utf8');
    const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 24 * 3600 * 1000;
    const files = fs.readdirSync(dir).filter(f => f.startsWith('config-') && f.endsWith('.json'));
    for (const f of files) {
      const fp = path.join(dir, f);
      try { if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp); } catch (e) {}
    }
    return { success: true, path: filePath };
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
});
ipcMain.handle('backup-open-folder', async () => {
  try {
    const dir = getBackupDir();
    await shell.openPath(dir);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
});

let dashboardLoaded = false;
function createWindow(seed) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 900,
    minHeight: 620,
    title: 'PlayMonitor — Painel de Monitoramento',
    icon: path.join(__dirname, 'PlayMonitor.png'),
    backgroundColor: '#060E1A',
    webPreferences: {
      webSecurity: false,       // permite fetch HTTP a partir de arquivo local (sem CORS)
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      // Sem isso, com a janela minimizada/escondida o Chromium segura os
      // timers da tela (depois de 5 min, ~1 disparo por minuto): as leituras
      // dos equipamentos, os alertas e o retrato do celular atrasavam -- o
      // celular mostrava "Desktop parado". Monitor precisa rodar em segundo plano.
      backgroundThrottling: false,
    },
    autoHideMenuBar: true,
    show: false,                // evita flash branco na abertura
  });

  Menu.setApplicationMenu(null);
  recovery.attachRecovery(mainWindow);

  // Limpa só o cache HTTP (nunca localStorage/config) antes de carregar —
  // sem isso, o Chromium às vezes serve uma cópia em cache do dashboard.html
  // mesmo depois de editado, mesmo reabrindo o app do zero.
  mainWindow.webContents.on('did-fail-load', (e, code, desc, url) => engineLog('falha ao carregar ' + url + ': ' + code + ' ' + desc));
  mainWindow.webContents.on('did-finish-load', () => {
    if (/dashboard\.html/.test(mainWindow.webContents.getURL())) { dashboardLoaded = true; engineLog('tela carregada'); }
  });
  mainWindow.webContents.session.clearCache().finally(() => loadDashboard(seed));

  // Aberto pelo Windows no login com "iniciar escondido": fica só na bandeja.
  // Sem o ícone da bandeja não dá pra reabrir, então só esconde se ele existe.
  const startHidden = recovery.launchedHidden() && !!tray;
  mainWindow.once('ready-to-show', () => {
    if (!startHidden && !ENGINE) mainWindow.show();
  });

  // "Rodar em segundo plano": fechar a janela só esconde -- o monitoramento, os
  // alertas e o acesso pelo celular continuam. Saída de verdade: bandeja > Sair.
  let hintedTray = false;
  mainWindow.on('close', (e) => {
    if (!ENGINE && !quitting && tray && recovery.readSettings().runInBackground) {
      e.preventDefault();
      mainWindow.hide();
      if (!hintedTray && Notification.isSupported()) {
        hintedTray = true;
        new Notification({
          title: 'PlayMonitor continua rodando',
          body: 'A janela foi para a bandeja do Windows (perto do relógio). Para sair de vez: clique com o botão direito no ícone › Sair.',
        }).show();
      }
      return;
    }
    // Saindo de verdade com o serviço instalado: antes de fechar, passa o
    // estado (configuração e histórico) pro outro lado continuar de onde parou.
    if (!serviceDumped && dashboardLoaded && svc.serviceConfigured()) {
      e.preventDefault();
      serviceDumped = true;
      Promise.race([dumpBaton(), sleep(4000)]).finally(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
      });
    }
  });
  // Logoff/desligamento do Windows não pode ser seguro pela janela escondida.
  mainWindow.on('session-end', () => { quitting = true; });

  // links externos abrem no navegador padrão
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ── Serviço do Windows ──
   Ver service-mode.js. Aqui: passar o "bastão" (configuração + histórico) entre
   o app e o motor do serviço, e instalar/remover o serviço (pede administrador). */
let serviceDumped = false;
let booting = true;   // durante a inicialização (tela de espera) fechar uma janela não pode encerrar o app

async function loadDashboard(seed) {
  try {
    if (seed && Object.keys(seed).length) {
      // O localStorage de arquivos file:// é compartilhado entre páginas do app:
      // grava o que veio do outro lado antes da tela ler a configuração.
      await mainWindow.loadFile('seed.html');
      await mainWindow.webContents.executeJavaScript(
        '(() => { const e = ' + JSON.stringify(seed) + '; for (const k of Object.keys(e)) localStorage.setItem(k, e[k]); return true; })()');
    }
  } catch (e) { console.error('[service] não importou o estado:', e.message); }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadFile('dashboard.html');
}

async function dumpBaton(force) {
  if (!dashboardLoaded || !mainWindow || mainWindow.isDestroyed()) return;
  if (!force && !svc.serviceConfigured()) return;
  const cfgLine = ENGINE
    ? 'delete o[SK];'   // no motor a configuração está cifrada com a conta do serviço: não serve ao app
    : "try { if (typeof cfg !== 'undefined' && cfg) o[SK] = JSON.stringify(cfg); } catch (e) {}";   // no app, em texto puro (o motor não decifra a conta da pessoa)
  try {
    const entries = await mainWindow.webContents.executeJavaScript(
      '(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } ' + cfgLine + ' return o; })()');
    if (!entries || !Object.keys(entries).length) return;
    svc.writeBaton(ENGINE ? 'engine' : 'gui', entries, svc.collectFiles(app.getPath('userData')));
  } catch (e) { console.error('[service] não gravou o estado:', e.message); }
}

// Antes de abrir: se o motor do serviço está monitorando, espera ele sair (o
// serviço o encerra ao ver o app aberto) e pega o histórico que ele juntou.
async function guiBoot() {
  if (!svc.serviceConfigured()) return null;
  svc.markGui();
  if (svc.engineAlive()) {
    const splash = new BrowserWindow({ width: 440, height: 150, frame: false, resizable: false, alwaysOnTop: true, backgroundColor: '#060E1A', icon: path.join(__dirname, 'PlayMonitor.png') });
    splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<body style="margin:0;background:#060E1A;color:#e8eef7;font:15px Segoe UI,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center">' +
      '<div>PlayMonitor<br><span style="color:#8ea3bd;font-size:12px">Assumindo o monitoramento do serviço…</span></div>'));
    const t0 = Date.now();
    while (svc.engineAlive() && Date.now() - t0 < 35000) { svc.markGui(); await sleep(400); }
    if (!splash.isDestroyed()) splash.destroy();
  }
  const b = svc.readBaton();
  if (b && b.writer === 'engine') {
    svc.restoreFiles(app.getPath('userData'), b.files);
    return { seed: svc.entriesForGui(b) };
  }
  return null;
}

// O motor pega a configuração e o histórico que o app deixou.
function engineBoot() {
  if (svc.engineShouldStop()) return false;   // já tem app aberto (ou instalação em curso): nem começa
  svc.markEngine();
  const b = svc.readBaton();
  if (b && b.writer === 'gui') {
    svc.restoreFiles(app.getPath('userData'), b.files);
    return { seed: svc.entriesForEngine(b) };
  }
  return {};
}

function requestQuit() {
  quitting = true;
  app.quit();
  setTimeout(() => app.exit(0), 10000).unref();
}

function startServiceTimers() {
  if (ENGINE) {
    setInterval(() => {
      svc.markEngine();
      if (svc.engineShouldStop() || !svc.serviceConfigured()) requestQuit();
    }, 2000);
  } else {
    setInterval(() => { if (svc.serviceConfigured()) svc.markGui(); }, 5000);
  }
  // Estado passado logo no começo (marca "quem escreveu por último") e depois a cada minuto.
  setTimeout(() => dumpBaton(), 8000);
  setInterval(() => dumpBaton(), 60 * 1000);
}

let touchTimer = null;
ipcMain.on('service-touch', () => {
  clearTimeout(touchTimer);
  touchTimer = setTimeout(() => dumpBaton(), 2000);
});

function hostExe() {
  return app.isPackaged ? path.join(process.resourcesPath, 'service', 'PlayMonitorService.exe') : path.join(__dirname, 'service', 'PlayMonitorService.exe');
}
// Caminho completo: o PATH pode ter outro "whoami"/"sc" na frente (ex.: Git Bash).
const sys32 = (exe) => path.join(process.env.WINDIR || 'C:\\Windows', 'System32', exe);
const execP = (file, args) => new Promise(res => execFile(file, args, { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => res({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));
async function queryService(name) {
  const r = await execP(sys32('sc.exe'), ['query', name]);
  if (/1060/.test(r.stdout + r.stderr)) return 'absent';
  // A palavra "STATE" muda com o idioma do Windows ("ESTADO" em português); o código
  // numérico e o nome do estado (RUNNING, STOPPED...) não mudam.
  const m = /:\s*\d+\s+(RUNNING|STOPPED|START_PENDING|STOP_PENDING|PAUSE_PENDING|CONTINUE_PENDING|PAUSED)/.exec(r.stdout);
  if (!m) return r.err ? 'absent' : 'unknown';
  return m[1] === 'RUNNING' ? 'running' : m[1] === 'STOPPED' ? 'stopped' : m[1].endsWith('PENDING') ? 'changing' : 'paused';
}
async function currentUserSid() {
  const r = await execP(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const m = /"(S-1-[\d-]+)"/.exec(r.stdout);
  return m ? m[1] : '';
}
// Roda o programa do serviço como administrador (o Windows mostra o aviso de
// permissão) e devolve o que ele escreveu no arquivo de resultado.
function runElevated(args) {
  const resultFile = path.join(app.getPath('temp'), 'playmonitor-svc-' + Date.now() + '.txt');
  const quote = (a) => '"' + String(a).replace(/"/g, '\\"') + '"';
  const argLine = args.concat(['--result', resultFile]).map(quote).join(' ').replace(/'/g, "''");
  const exe = hostExe().replace(/'/g, "''");
  const ps = "try { $p = Start-Process -FilePath '" + exe + "' -ArgumentList '" + argLine + "' -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode } catch { exit 1223 }";
  return new Promise(res => {
    execFile(sys32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 180000 }, (err) => {
      let text = '';
      try { text = fs.readFileSync(resultFile, 'utf8').trim(); fs.unlinkSync(resultFile); } catch (e) {}
      const code = err ? (err.code || 1) : 0;
      if (code === 1223) return res({ success: false, error: 'Permissão de administrador negada ou cancelada.' });
      if (text.startsWith('OK')) return res({ success: true });
      res({ success: false, error: text.replace(/^ERRO:\s*/, '') || 'O instalador do serviço não respondeu (código ' + code + ').' });
    });
  });
}
const serviceAvailable = () => app.isPackaged || !!process.env.PLAYMONITOR_ALLOW_DEV_SERVICE;

ipcMain.handle('service-status', async () => {
  const name = svc.serviceName();
  let state = 'absent';
  if (svc.serviceConfigured()) state = await queryService(name);
  return { available: serviceAvailable(), installed: state !== 'absent', state, engineActive: svc.engineAlive(), name };
});
ipcMain.handle('service-install', async () => {
  if (!serviceAvailable()) return { success: false, error: 'Só funciona no app instalado.' };
  if (!fs.existsSync(hostExe())) return { success: false, error: 'Programa do serviço não encontrado: ' + hostExe() };
  const name = process.env.PLAYMONITOR_SERVICE_NAME || svc.DEFAULT_SERVICE_NAME;
  // Antes de instalar: avisa que há app aberto (o motor não deve subir em
  // paralelo) e deixa o bastão pronto com a configuração atual.
  svc.markGui();
  await dumpBaton(true);
  const args = ['install', '--name', name, '--shared', svc.sharedDir(), '--app', process.execPath, '--user-sid', await currentUserSid()];
  if (!app.isPackaged) args.push('--app-arg', app.getAppPath());
  const r = await runElevated(args);
  if (r.success) { svc.markGui(); await dumpBaton(); }
  return r;
});
ipcMain.handle('service-uninstall', async () => {
  if (!serviceAvailable()) return { success: false, error: 'Só funciona no app instalado.' };
  const cfg = svc.serviceConfig() || {};
  return runElevated(['uninstall', '--name', cfg.serviceName || svc.serviceName(), '--shared', svc.sharedDir()]);
});

// ── Atualização automática (GitHub Releases) ──
// Baixa a atualização em segundo plano assim que detecta uma versão nova
// publicada no repositório; só interrompe o uso pra perguntar quando o
// download termina (nunca reinicia sozinho, já que o app costuma ficar
// aberto monitorando 24h).
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

// Repassa o status pra tela poder mostrar feedback no botão "Verificar
// atualizações" — sem isso o processo todo fica invisível pro usuário.
function sendUpdateStatus(status, extra) {
  if (mainWindow) mainWindow.webContents.send('update-status', { status, ...extra });
}

autoUpdater.on('checking-for-update', () => sendUpdateStatus('checking'));
autoUpdater.on('update-available', (info) => sendUpdateStatus('available', { version: info.version }));
autoUpdater.on('update-not-available', () => sendUpdateStatus('not-available'));
autoUpdater.on('download-progress', (p) => sendUpdateStatus('downloading', { percent: Math.round(p.percent) }));

// O aviso agora é só na própria tela de Atualizações (cartão + botão
// "Reiniciar e instalar", mais o pontinho no sino do cabeçalho) -- o
// diálogo nativo que aparecia por cima de tudo era redundante com isso e
// interrompia o uso à toa.
autoUpdater.on('update-downloaded', (info) => {
  sendUpdateStatus('downloaded', { version: info.version });
});

autoUpdater.on('error', (err) => {
  console.error('[autoUpdater] erro ao verificar/baixar atualização:', err.message);
  sendUpdateStatus('error', { message: err.message });
});

ipcMain.handle('check-for-updates', async () => {
  try {
    await autoUpdater.checkForUpdates();
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
});

ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('restart-and-install', () => autoUpdater.quitAndInstall());

app.whenReady().then(async () => {
  if (!gotLock) return;
  if (!ENGINE) createTray();
  let boot;
  try { boot = ENGINE ? engineBoot() : await guiBoot(); }
  catch (e) { console.error('[service] inicialização:', e.message); boot = null; }
  if (boot === false) { engineLog('sem motivo pra subir (app aberto ou pausa); saindo'); app.exit(0); return; }   // motor sem motivo pra subir
  engineLog('pronto; abrindo a tela escondida');
  initMobile();
  createWindow(boot && boot.seed);
  booting = false;
  mobile.startIfEnabled().then(r => { if (!r.success) console.error('[mobile] não iniciou:', r.error); });
  startServiceTimers();

  if (!ENGINE) {
    autoUpdater.checkForUpdates().catch(() => {});
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 4 * 60 * 60 * 1000);

    // Ctrl+Shift+I → DevTools
    globalShortcut.register('CommandOrControl+Shift+I', () => {
      if (mainWindow) mainWindow.webContents.toggleDevTools();
    });

    // Ctrl+R → recarregar
    globalShortcut.register('CommandOrControl+R', () => {
      if (mainWindow) mainWindow.webContents.reload();
    });
  }

  app.on('activate', () => {
    if (!ENGINE && BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => { quitting = true; });

app.on('will-quit', () => {
  if (ENGINE) svc.clearEngine(); else svc.clearGui();
  if (mobile) mobile.close();
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (booting) return;
  if (process.platform !== 'darwin') app.quit();
});
