// Compila o programa do serviço (C#) com o compilador que já vem no Windows
// (.NET Framework 4) -- nada pra instalar. Saída: service/PlayMonitorService.exe
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const dir = __dirname;
const winDir = process.env.WINDIR || 'C:\\Windows';
const csc = ['Framework64', 'Framework'].map(f => path.join(winDir, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find(fs.existsSync);
if (!csc) { console.error('csc.exe (.NET Framework 4) não encontrado.'); process.exit(1); }

const manifest = path.join(dir, 'app.manifest');
const out = path.join(dir, 'PlayMonitorService.exe');
const args = [
  '/nologo', '/target:exe', '/optimize+', '/platform:anycpu', '/out:' + out,
  '/win32manifest:' + manifest,
  '/r:System.ServiceProcess.dll', '/r:System.Web.Extensions.dll',
  path.join(dir, 'PlayMonitorService.cs'),
];
execFileSync(csc, args, { stdio: 'inherit' });
console.log('ok: ' + out + ' (' + fs.statSync(out).size + ' bytes)');
