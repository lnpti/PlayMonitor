// Servidor do acesso pelo celular. Roda no processo principal do desktop e:
//  - serve o app de celular (pasta mobile/);
//  - entrega ao celular um retrato do que o desktop está monitorando;
//  - recebe poucos comandos do celular (hoje: modo manutenção).
// O desktop continua sendo quem lê os equipamentos e manda os alertas: o
// celular só consulta e pede. Nada aqui conhece Electron -- tudo que vem de
// fora entra por parâmetro, pra poder ser testado de verdade em Node puro.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I, que se confundem na digitação
const DEFAULT_LIMITS = {
  pairTtlMs: 5 * 60 * 1000,
  maxWrongPerIp: 5,          // erros de código antes de travar aquele IP
  ipLockMs: 5 * 60 * 1000,
  maxWrongPerCode: 10,       // erros no total (qualquer IP) antes de invalidar o código
  commandTimeoutMs: 6000,
};
const MAX_BODY = 4096;
const MAX_SNAPSHOT = 1024 * 1024;
const ALLOWED_HOURS = [1, 4, 8, 24, 168];
const AUTO_OFF_HOURS = [0, 1, 4, 8, 24];   // 0 = não desligar sozinho
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const STATIC = {
  '/':                      { file: 'index.html',         type: 'text/html; charset=utf-8' },
  '/index.html':            { file: 'index.html',         type: 'text/html; charset=utf-8' },
  '/manifest.webmanifest':  { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
  '/icon-192.png':          { file: 'icon-192.png',       type: 'image/png' },
  '/icon-512.png':          { file: 'icon-512.png',       type: 'image/png' },
};

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const safeEqual = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function createMobileServer(deps) {
  const {
    dataDir,
    staticDir,
    getVersion = () => '',
    sendCommand = async () => ({ success: false, error: 'sem tela conectada' }),
    log = () => {},
    now = Date.now,
    onEvent = () => {},     // avisos de segurança pro desktop: { type, deviceName, deviceId, ip }
  } = deps;
  const emit = (ev) => { try { onEvent(ev); } catch (e) { log('mobile: falha ao avisar o desktop: ' + e.message); } };
  const L = { ...DEFAULT_LIMITS, ...(deps.limits || {}) };

  const settingsFile = path.join(dataDir, 'mobile-settings.json');
  let settings = { enabled: false, port: 8787, devices: [], autoOffHours: 0, autoOffAt: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    settings = { ...settings, ...raw, devices: Array.isArray(raw.devices) ? raw.devices : [] };
  } catch (e) { /* primeira execução ou arquivo corrompido: começa do zero */ }

  function save() {
    try {
      const tmp = settingsFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(settings));
      fs.renameSync(tmp, settingsFile);
    } catch (e) { log('mobile: falha ao salvar configurações: ' + e.message); }
  }

  let server = null;
  let snapshot = null, snapshotAt = 0, snapshotJson = '', snapshotEtag = '';
  let pairing = null;                      // { code, expires, wrong }
  const ipAttempts = new Map();            // ip -> { wrong, lockedUntil }

  /* ── pareamento e dispositivos ── */
  function newPairingCode() {
    let c = '';
    for (let i = 0; i < 8; i++) c += PAIR_ALPHABET[crypto.randomInt(PAIR_ALPHABET.length)];
    pairing = { code: c.slice(0, 4) + '-' + c.slice(4), expires: now() + L.pairTtlMs, wrong: 0 };
    return { code: pairing.code, expiresAt: pairing.expires };
  }
  function activePairing() {
    if (pairing && pairing.expires <= now()) pairing = null;
    return pairing;
  }
  function deviceByToken(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const h = sha256(token);
    return settings.devices.find(d => safeEqual(d.tokenHash, h)) || null;
  }
  function revokeDevice(id) {
    const dev = settings.devices.find(d => d.id === id);
    if (!dev) return false;
    settings.devices = settings.devices.filter(d => d.id !== id);
    save();
    emit({ type: 'revoked', deviceName: dev.name, deviceId: dev.id });
    return true;
  }
  const cleanName = (s) => String(s || 'Celular').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) || 'Celular';

  /* ── estado exposto pra tela de Configurações do desktop ── */
  function lanUrls() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) {
      // 169.254.x.x é endereço "sem rede" (não serve pro celular); VPNs e afins ficam por último.
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')) out.push(i.address);
    }
    const homeNet = (a) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) && !a.startsWith('26.');
    out.sort((a, b) => homeNet(b) - homeNet(a));
    return out.map(a => `http://${a}:${settings.port}`);
  }
  function getState() {
    const p = activePairing();
    return {
      enabled: !!settings.enabled,
      autoOffHours: settings.autoOffHours || 0,
      autoOffAt: settings.enabled && settings.autoOffAt ? settings.autoOffAt : null,
      listening: !!server && server.listening,
      port: settings.port,
      urls: lanUrls(),
      pairing: p ? { code: p.code, expiresAt: p.expires } : null,
      devices: settings.devices.map(d => ({ id: d.id, name: d.name, created: d.created, lastSeen: d.lastSeen })),
      snapshotAgeMs: snapshotAt ? now() - snapshotAt : null,
    };
  }

  /* ── HTTP ── */
  const baseHeaders = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  function send(res, status, body, extra = {}) {
    const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
    const payload = isObj ? JSON.stringify(body) : body;
    res.writeHead(status, { ...baseHeaders, ...(isObj ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...extra });
    res.end(payload);
  }
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', c => {
        size += c.length;
        if (size > MAX_BODY) { reject(Object.assign(new Error('corpo grande demais'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
        catch (e) { reject(Object.assign(new Error('JSON inválido'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }
  const clientIp = (req) => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  function serveStatic(res, entry) {
    try {
      const body = fs.readFileSync(path.join(staticDir, entry.file));
      const csp = entry.type.startsWith('text/html')
        ? { 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'" }
        : {};
      send(res, 200, body, { 'Content-Type': entry.type, ...csp });
    } catch (e) { send(res, 404, { error: 'não encontrado' }); }
  }

  async function handlePair(req, res) {
    const ip = clientIp(req);
    const a = ipAttempts.get(ip) || { wrong: 0, lockedUntil: 0 };
    if (a.lockedUntil > now()) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const body = await readJson(req);
    const p = activePairing();
    const given = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const ok = !!p && given.length === 8 && safeEqual(given, p.code.replace('-', ''));
    if (!ok) {
      a.wrong++;
      if (a.wrong >= L.maxWrongPerIp) {
        a.lockedUntil = now() + L.ipLockMs; a.wrong = 0;
        emit({ type: 'pair-locked', ip, reason: 'ip' });
      }
      ipAttempts.set(ip, a);
      if (p && ++p.wrong >= L.maxWrongPerCode) {
        pairing = null; log('mobile: código de pareamento invalidado por excesso de erros');
        emit({ type: 'pair-locked', ip, reason: 'code' });
      }
      return send(res, 401, { error: p ? 'Código incorreto.' : 'Código expirado ou não gerado. Gere um novo no desktop.' });
    }
    ipAttempts.delete(ip);
    pairing = null;                                    // uso único
    const token = crypto.randomBytes(32).toString('base64url');
    const dev = { id: crypto.randomBytes(6).toString('hex'), name: cleanName(body.name), tokenHash: sha256(token), created: now(), lastSeen: now() };
    settings.devices.push(dev);
    save();
    log(`mobile: aparelho pareado: ${dev.name}`);
    emit({ type: 'paired', deviceName: dev.name, deviceId: dev.id, ip });
    send(res, 200, { token, deviceId: dev.id, name: dev.name });
  }

  async function handleCommand(req, res, dev) {
    const b = await readJson(req);
    const type = b.type;
    if (type !== 'maint-start' && type !== 'maint-end') return send(res, 400, { error: 'comando desconhecido' });
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return send(res, 400, { error: 'id inválido' });
    const cmd = { type, id: b.id };
    if (type === 'maint-start') {
      if (!ALLOWED_HOURS.includes(b.hours)) return send(res, 400, { error: 'prazo inválido' });
      cmd.hours = b.hours;
    }
    log(`mobile: comando ${type} ${b.id}${cmd.hours ? ' ' + cmd.hours + 'h' : ''} (${dev.name})`);
    let result;
    try {
      result = await Promise.race([
        sendCommand(cmd, dev),
        new Promise(r => setTimeout(() => r({ success: false, error: 'o desktop não respondeu a tempo' }), L.commandTimeoutMs)),
      ]);
    } catch (e) { result = { success: false, error: e.message || String(e) }; }
    send(res, result && result.success ? 200 : 502, result && result.success ? { ok: true } : { error: (result && result.error) || 'falhou' });
  }

  async function onRequest(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC, p)) return serveStatic(res, STATIC[p]);
      if (p === '/api/pair' && req.method === 'POST') return await handlePair(req, res);
      if (!p.startsWith('/api/')) return send(res, 404, { error: 'não encontrado' });

      const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      const dev = m ? deviceByToken(m[1]) : null;
      if (!dev) return send(res, 401, { error: 'não autorizado' });
      if (now() - (dev.lastSeen || 0) > 30000) { dev.lastSeen = now(); save(); }

      if (p === '/api/me' && req.method === 'GET') return send(res, 200, { name: dev.name, version: getVersion() });
      if (p === '/api/logout' && req.method === 'POST') { revokeDevice(dev.id); return send(res, 200, { ok: true }); }
      if (p === '/api/snapshot' && req.method === 'GET') {
        if (!snapshot) return send(res, 200, { serverTime: now(), snapshotAt: 0, snapshot: null });
        if (req.headers['if-none-match'] === snapshotEtag) { res.writeHead(304, { ...baseHeaders, ETag: snapshotEtag }); return res.end(); }
        const body = `{"serverTime":${now()},"snapshotAt":${snapshotAt},"snapshot":${snapshotJson}}`;
        return send(res, 200, body, { 'Content-Type': 'application/json; charset=utf-8', ETag: snapshotEtag });
      }
      if (p === '/api/command' && req.method === 'POST') return await handleCommand(req, res, dev);
      return send(res, 404, { error: 'não encontrado' });
    } catch (e) {
      send(res, e.status || 500, { error: e.status ? e.message : 'erro interno' });
    }
  }

  /* ── ciclo de vida ── */
  // O Windows deixa dois programas escutarem a mesma porta em '0.0.0.0' e em
  // '::', então só tentar escutar não acusa o conflito. Sonda os dois antes.
  async function portInUse(port) {
    for (const host of ['0.0.0.0', '::']) {
      const busy = await new Promise(res => {
        const probe = net.createServer();
        probe.once('error', e => res(e.code === 'EADDRINUSE'));
        probe.once('listening', () => probe.close(() => res(false)));
        probe.listen({ port, host, ipv6Only: host === '::' });
      });
      if (busy) return true;
    }
    return false;
  }
  async function listen() {
    if (server && server.listening) return;
    if (await portInUse(settings.port)) throw Object.assign(new Error('porta em uso'), { code: 'EADDRINUSE' });
    return new Promise((resolve, reject) => {
      const s = http.createServer(onRequest);
      s.requestTimeout = 15000; s.headersTimeout = 10000; s.keepAliveTimeout = 5000;
      s.once('error', (e) => { server = null; reject(e); });
      // Sem host: escuta em todas as interfaces no modo padrão do Node (dual-stack).
      // Com '0.0.0.0' explícito, no Windows o servidor "convive" com outro
      // programa já escutando na mesma porta em '::' e o conflito não aparecia.
      s.listen(settings.port, () => { server = s; log(`mobile: ouvindo na porta ${settings.port}`); resolve(); });
    });
  }
  function close() {
    return new Promise(resolve => {
      const s = server; server = null;
      if (!s) return resolve();
      s.close(() => resolve());
      if (s.closeAllConnections) s.closeAllConnections();
    });
  }
  const explain = (e) => e && e.code === 'EADDRINUSE' ? `A porta ${settings.port} já está em uso por outro programa.` : (e && e.message) || String(e);

  async function setEnabled(on) {
    if (on) {
      try { await listen(); } catch (e) { return { success: false, error: explain(e) }; }
      settings.autoOffAt = settings.autoOffHours ? now() + settings.autoOffHours * 3600 * 1000 : 0;
    } else {
      await close(); pairing = null; settings.autoOffAt = 0;
    }
    settings.enabled = !!on; save();
    return { success: true };
  }

  // "Liberar só por um tempo": passado o prazo o acesso se desliga sozinho e
  // precisa ser ligado de novo. Mudar o prazo com o acesso ligado recomeça a contagem.
  async function setAutoOff(hours) {
    hours = Number(hours) || 0;
    if (!AUTO_OFF_HOURS.includes(hours)) return { success: false, error: 'Prazo inválido.' };
    settings.autoOffHours = hours;
    settings.autoOffAt = settings.enabled && hours ? now() + hours * 3600 * 1000 : 0;
    save();
    return { success: true };
  }
  async function checkAutoOff() {
    if (!settings.enabled || !settings.autoOffAt || settings.autoOffAt > now()) return false;
    await setEnabled(false);
    log('mobile: acesso desligado automaticamente (prazo vencido)');
    emit({ type: 'auto-off', hours: settings.autoOffHours });
    return true;
  }
  const autoOffTimer = setInterval(() => { checkAutoOff().catch(() => {}); }, 5000);
  if (autoOffTimer.unref) autoOffTimer.unref();
  async function setPort(n) {
    n = Number(n);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) return { success: false, error: 'Use uma porta entre 1024 e 65535.' };
    const wasOn = !!server;
    const prev = settings.port;
    if (wasOn) await close();
    settings.port = n;
    if (wasOn) {
      try { await listen(); } catch (e) {
        settings.port = prev;
        try { await listen(); } catch (e2) { /* volta a tentar a anterior; se falhar, fica parado */ }
        return { success: false, error: explain(e) };
      }
    }
    save();
    return { success: true };
  }
  async function startIfEnabled() {
    if (!settings.enabled) return { success: true, skipped: true };
    // Prazo que venceu com o app fechado: não religa o acesso sozinho.
    if (settings.autoOffAt && settings.autoOffAt <= now()) { await checkAutoOff(); return { success: true, skipped: true }; }
    try { await listen(); return { success: true }; }
    catch (e) { return { success: false, error: explain(e) }; }
  }

  function publish(snap) {
    const json = JSON.stringify(snap);
    if (json.length > MAX_SNAPSHOT) { log('mobile: retrato grande demais, ignorado'); return false; }
    snapshot = snap; snapshotJson = json; snapshotAt = now();
    snapshotEtag = '"' + sha256(json).slice(0, 16) + '"';
    return true;
  }

  function closeAll() { clearInterval(autoOffTimer); return close(); }

  return { startIfEnabled, setEnabled, setPort, setAutoOff, checkAutoOff, close: closeAll, getState, newPairingCode, revokeDevice, publish };
}

// Celular -> processo principal -> tela do desktop -> resposta. É a tela quem
// executa o comando (é ela que guarda o estado de manutenção e dos alertas).
function makeCommandBridge(ipcMain, getWindow) {
  let seq = 0;
  return (cmd, dev) => new Promise((resolve) => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return resolve({ success: false, error: 'a tela do desktop não está aberta' });
    const reqId = ++seq;
    const onResult = (event, id, result) => {
      if (id !== reqId) return;
      ipcMain.removeListener('mobile-command-result', onResult);
      resolve(result);
    };
    ipcMain.on('mobile-command-result', onResult);
    setTimeout(() => ipcMain.removeListener('mobile-command-result', onResult), 15000); // não deixa ouvinte preso se a tela nunca responder
    win.webContents.send('mobile-command', { reqId, ...cmd, from: dev && dev.name });
  });
}

// Handlers que a tela de Configurações (e a publicação do retrato) usam.
function registerMobileIpc(ipcMain, controller) {
  ipcMain.handle('mobile-get-state', () => controller.getState());
  ipcMain.handle('mobile-set-enabled', (e, on) => controller.setEnabled(!!on));
  ipcMain.handle('mobile-set-port', (e, n) => controller.setPort(n));
  ipcMain.handle('mobile-set-autooff', (e, h) => controller.setAutoOff(h));
  ipcMain.handle('mobile-new-code', () => controller.newPairingCode());
  ipcMain.handle('mobile-revoke', (e, id) => controller.revokeDevice(String(id)));
  ipcMain.on('mobile-publish', (e, snap) => { if (snap && typeof snap === 'object') controller.publish(snap); });
}

module.exports = { createMobileServer, makeCommandBridge, registerMobileIpc };
