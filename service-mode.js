// Modo serviço: o PlayMonitor pode rodar escondido, iniciado pelo Windows antes
// de qualquer login (serviço "PlayMonitorSvc" -> PlayMonitorService.exe, ver
// service/PlayMonitorService.cs). Este arquivo guarda o que o app (tela) e o
// "motor" (o mesmo app, em modo --service-engine) combinam entre si, sempre por
// arquivos numa pasta comum (C:\ProgramData\PlayMonitor):
//
//   service.json  existe = serviço instalado (nome, caminho do app)
//   gui.json      o app aberto pela pessoa está vivo   {pid, ts}   (a cada 5 s)
//   engine.json   o motor do serviço está vivo         {pid, ts}
//   engine.stop   pedido ao motor para encerrar (parada do serviço)
//   pause.json    instalador rodando: o serviço segura o motor por uns minutos
//   state.json    "bastão": configuração e histórico passados de um lado ao outro
//
// Só UM dos dois monitora por vez (senão haveria alerta e e-mail em dobro):
// com o app aberto o motor sai; quando o app fecha (ou a pessoa sai do Windows)
// o serviço sobe o motor de novo.
'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULT_SERVICE_NAME = 'PlayMonitorSvc';
const ALIVE_MS = 30 * 1000;          // sem sinal por mais que isso = morto
const MIRRORED_FILES = ['mobile-settings.json'];   // arquivos do processo principal que também passam no bastão
// Preferências de aparência: cada lado mantém a sua.
const UI_KEYS = new Set(['snMon_layout_v1', 'snMon_density_v1', 'snMon_panels_v1', 'snMon_lastbackup_v1']);
const CFG_KEY = 'snMon_v5';

const sharedDir = () => process.env.PLAYMONITOR_SHARED_DIR || path.join(process.env.ProgramData || 'C:\\ProgramData', 'PlayMonitor');
const P = (name) => path.join(sharedDir(), name);

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function writeJson(file, obj) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}
function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
const fresh = (j) => !!j && typeof j.ts === 'number' && Date.now() - j.ts < ALIVE_MS && pidAlive(j.pid);

const serviceConfig = () => readJson(P('service.json'));
const serviceConfigured = () => !!serviceConfig();
const serviceName = () => (serviceConfig() || {}).serviceName || process.env.PLAYMONITOR_SERVICE_NAME || DEFAULT_SERVICE_NAME;

function mark(file) { try { fs.mkdirSync(sharedDir(), { recursive: true }); writeJson(P(file), { pid: process.pid, ts: Date.now() }); } catch (e) { /* sem acesso à pasta: segue sem sinalizar */ } }
function clear(file, onlyMine = true) {
  try {
    const j = readJson(P(file));
    if (onlyMine && j && j.pid && j.pid !== process.pid) return;   // não apaga o sinal de outro processo
    fs.unlinkSync(P(file));
  } catch (e) {}
}
const markGui = () => mark('gui.json');
const clearGui = () => clear('gui.json');
const markEngine = () => mark('engine.json');
const clearEngine = () => clear('engine.json');
const guiAlive = () => fresh(readJson(P('gui.json')));
const engineAlive = () => fresh(readJson(P('engine.json')));
const exists = (name) => { try { return fs.existsSync(P(name)); } catch (e) { return false; } };
const pauseActive = () => { try { return Date.now() - fs.statSync(P('pause.json')).mtimeMs < 15 * 60 * 1000; } catch (e) { return false; } };
// O motor deve sair quando há um app aberto, quando o serviço está parando ou o instalador pediu pausa.
const engineShouldStop = () => guiAlive() || exists('engine.stop') || pauseActive();

/* ── Bastão (configuração + histórico) ── */
function readBaton() { return readJson(P('state.json')); }
function writeBaton(writer, entries, files) {
  fs.mkdirSync(sharedDir(), { recursive: true });
  writeJson(P('state.json'), { ts: Date.now(), writer, entries: entries || {}, files: files || {} });
}
// O que o app (tela) aproveita do motor: tudo, menos a configuração (só o app a edita) e a aparência.
function entriesForGui(baton) {
  const out = {};
  for (const [k, v] of Object.entries((baton && baton.entries) || {})) {
    if (k === CFG_KEY || UI_KEYS.has(k)) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}
// O que o motor recebe do app: tudo, menos a aparência.
function entriesForEngine(baton) {
  const out = {};
  for (const [k, v] of Object.entries((baton && baton.entries) || {})) {
    if (UI_KEYS.has(k)) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}
function collectFiles(dir) {
  const out = {};
  for (const n of MIRRORED_FILES) { try { out[n] = fs.readFileSync(path.join(dir, n), 'utf8'); } catch (e) {} }
  return out;
}
function restoreFiles(dir, files) {
  for (const n of MIRRORED_FILES) {
    if (files && typeof files[n] === 'string') { try { fs.writeFileSync(path.join(dir, n), files[n]); } catch (e) {} }
  }
}

module.exports = {
  DEFAULT_SERVICE_NAME, CFG_KEY, UI_KEYS, MIRRORED_FILES,
  sharedDir, P, readJson, writeJson, pidAlive,
  serviceConfig, serviceConfigured, serviceName,
  markGui, clearGui, markEngine, clearEngine, guiAlive, engineAlive, pauseActive, engineShouldStop,
  readBaton, writeBaton, entriesForGui, entriesForEngine, collectFiles, restoreFiles,
};
