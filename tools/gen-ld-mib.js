// Gera ../ld-mib.js a partir de ../mibs/FMSOCEXCITER-MIB.mib (Linear Denki EC800).
// Uso: node tools/gen-ld-mib.js   (rode de novo se o MIB do fabricante mudar)
const path = require('path');
const MIB_FILE = path.join(__dirname, '..', 'mibs', 'FMSOCEXCITER-MIB.mib');
const OUT_FILE = path.join(__dirname, '..', 'ld-mib.js');
const fs = require('fs');
// Lê todos os OBJECT-TYPE do MIB: { name, oid, parent, syn, units, desc }
function parseMib() {
  const src = fs.readFileSync(MIB_FILE, 'utf8').replace(/--[^\n]*/g, '');
  const nodes = new Map();
  const re = /^[ \t]*([a-z][\w-]*)\s+(OBJECT-TYPE|OBJECT IDENTIFIER|MODULE-IDENTITY|OBJECT-IDENTITY|NOTIFICATION-TYPE)\b([\s\S]*?)::=\s*\{\s*([\w-]+)\s+(\d+)\s*\}/gm;
  let m;
  while ((m = re.exec(src))) {
    const [, name, kind, body, parent, idx] = m;
    const desc = /DESCRIPTION\s+"([^"]*)"/.exec(body), syn = /SYNTAX\s+([^\n]+?(?:\{[\s\S]*?\})?)\s*(?:UNITS|MAX-ACCESS|ACCESS)/.exec(body), units = /UNITS\s+"([^"]*)"/.exec(body);
    nodes.set(name, { kind, parent, idx: +idx, desc: desc ? desc[1].replace(/\s+/g, ' ').trim() : '', syn: syn ? syn[1].replace(/\s+/g, ' ').trim() : '', units: units ? units[1] : '' });
  }
  const oidOf = n => { if (n === 'enterprises') return '1.3.6.1.4.1'; const o = nodes.get(n); if (!o) return '?' + n; return oidOf(o.parent) + '.' + o.idx; };
  const out = [...nodes].filter(([, o]) => o.kind === 'OBJECT-TYPE').map(([name, o]) => ({ name, oid: oidOf(name), ...o }));
  return out;
}
const out = parseMib();
const R = '1.3.6.1.4.1.25026.8.1.';
const src = fs.readFileSync(MIB_FILE, 'utf8').replace(/--[^\n]*/g, '');
const nameByOid = new Map(), tree = new Map(); let m;
const re = /^[ \t]*([a-z][\w-]*)\s+(?:OBJECT IDENTIFIER|OBJECT-IDENTITY|MODULE-IDENTITY)\b[\s\S]*?::=\s*\{\s*([\w-]+)\s+(\d+)\s*\}/gm;
while ((m = re.exec(src))) tree.set(m[1], { p: m[2], i: +m[3] });
const oidOf = n => n === 'enterprises' ? '1.3.6.1.4.1' : tree.has(n) ? oidOf(tree.get(n).p) + '.' + tree.get(n).i : '?';
for (const n of tree.keys()) nameByOid.set(oidOf(n), n);
const human = s => { const t = s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
const strip = (name, prefix) => prefix && name.toLowerCase().startsWith(prefix.toLowerCase()) && name.length > prefix.length ? name.slice(prefix.length) : name;
const rows = out.filter(o => o.oid.startsWith(R)).map(o => {
  const tail = o.oid.slice(R.length), arcs = tail.split('.');
  const parent = o.parent, secName = nameByOid.get(R + arcs[0] + '.' + arcs[1]) || '';
  let label = strip(o.name, parent);
  if (label === o.name) label = strip(o.name, secName);
  label = human(label.replace(/^(Meas(?=[A-Z])|Hpa\d+|hpa\d+|DummyLoad\d+)/, ''));
  const sub = arcs.length > 3 ? human(strip(parent, secName).replace(/^(Hpa|hpa|DummyLoad)\d+/, '')) : '';
  // o número da gaveta/carga já aparece no título; nos alarmes o subgrupo é redundante
  const sub2 = arcs[0] === '3' ? '' : sub.replace(/^\d+\s*/, '');
  const mask = (o.desc.match(/Apply Mask 0,(0+)/i) || [])[1];
  const en = /INTEGER\s*\{(.*)\}/.exec(o.syn);
  const enu = en ? Object.fromEntries([...en[1].matchAll(/([\w\/-]+)\s*\(\s*(-?\d+)\s*\)/g)].map(x => [x[2], x[1]])) : 0;
  const unit = /temp/i.test(o.name) && !en && arcs[0] === '2' ? '°C' : /\bdBu\b/.test(o.desc) ? 'dBu' : /\bdBFS\b/.test(o.desc) && arcs[0] === '2' ? 'dBFS'
    : /^meas(PowerMeas|Hpa\d+General\w*)(Forward|Reflected)Power$/.test(o.name) ? 'W' : '';
  const secret = /password|community/i.test(o.name) ? 1 : 0;
  return [tail, label, sub2 === label ? '' : sub2, mask ? mask.length : 0, unit, enu, secret, o.desc.replace(/\s*\(?Apply Mask [0-9,.]+\)?\.?/gi, '')];
}).sort((a, b) => { const x = a[0].split('.'), y = b[0].split('.'); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (+x[i] || 0) - (+y[i] || 0); if (d) return d; } return 0; });
fs.writeFileSync(OUT_FILE,
  '/* Gerado a partir do FMSOCEXCITER-MIB (Linear Denki, enterprises.25026.8.1).\n   [oid, nome, subgrupo, casas decimais, unidade, enum, secreto, descrição] */\nwindow.LD_MIB = [\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n];\n');
console.log(rows.length, 'objetos,', rows.filter(r => r[6]).length, 'secretos,', Math.round(fs.statSync(OUT_FILE).size / 1024), 'KB');
