#!/usr/bin/env node
// Test de bout en bout : lance server.js, parle MCP sur stdio, exporte un PNG, interroge le SVG.
// Usage : node test.js     (code de sortie 0 = OK, 1 = ÉCHEC)
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Dossier temporaire avec accent et espace : vérifie aussi les chemins non ASCII.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-inkscape é '));
const svg = path.join(dir, 'carré.svg');
const png = path.join(dir, 'sortie.png');
fs.writeFileSync(svg, `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80" viewBox="0 0 100 80">
  <rect id="boite" x="10" y="10" width="50" height="40" fill="#e33"/>
  <circle id="rond" cx="75" cy="50" r="15" fill="#36c"/>
</svg>
`);

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'OK    ' : 'ÉCHEC '} ${name}${detail ? ' — ' + detail : ''}`); };

const t0 = Date.now();
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = ''; let badStdout = 0; const waiting = new Map(); let nextId = 1;
srv.stderr.on('data', (d) => { if (process.env.DEBUG) process.stderr.write(d); });
srv.stdout.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { badStdout++; continue; }
    if (msg.jsonrpc !== '2.0') badStdout++;
    const w = waiting.get(msg.id); if (w) { waiting.delete(msg.id); w(msg); }
  }
});
function rpc(method, params, timeout = 200000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`délai dépassé pour ${method}`)), timeout);
    waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const txt = (r) => (r.result && r.result.content && r.result.content[0] ? r.result.content[0].text : JSON.stringify(r.error));

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, 5000);
  const ms = Date.now() - t0;
  check('initialize', init.result && init.result.protocolVersion === '2025-06-18', `réponse en ${ms} ms`);
  check('démarrage < 1 s', ms < 1000, `${ms} ms`);
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  const names = (list.result.tools || []).map((t) => t.name);
  check('tools/list', names.length === 4 && names.every((n) => /^[a-zA-Z0-9_-]{1,64}$/.test(n)), names.join(', '));

  const ver = await call('inkscape_version', {});
  check('inkscape_version', !ver.result.isError && /Inkscape \d/.test(txt(ver)), txt(ver).split('\n').slice(0, 2).join(' | '));

  const exp = await call('inkscape_export', { input: svg, output: png, width: 200 });
  const size = fs.existsSync(png) ? fs.statSync(png).size : 0;
  check('export PNG', !exp.result.isError && size > 0, `${size} octets — ${txt(exp)}`);
  const sig = size > 0 && fs.readFileSync(png).subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  check('PNG valide (signature)', sig);
  if (size > 24) { const b = fs.readFileSync(png); check('PNG largeur 200 px', b.readUInt32BE(16) === 200, `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`); }

  const again = await call('inkscape_export', { input: svg, output: png });
  check('refus d\'écraser sans overwrite', again.result.isError === true && /existe déjà/.test(txt(again)));

  const q = await call('inkscape_query_all', { input: svg });
  const objs = (q.result.structuredContent || {}).objects || [];
  const boite = objs.find((o) => o.id === 'boite');
  check('query_all', !q.result.isError && !!boite && Math.round(boite.width) === 50, objs.length ? objs.map((o) => o.id).join(', ') : txt(q));

  const act = await call('inkscape_actions', { input: svg, actions: 'select-all;object-to-path;export-filename:chemins.svg;export-do' });
  const out = path.join(dir, 'chemins.svg');
  const pathsOk = fs.existsSync(out) && /<path/.test(fs.readFileSync(out, 'utf8'));
  check('actions (object-to-path + export)', !act.result.isError && pathsOk, txt(act).split('\n')[1] || '');

  const bad = await call('inkscape_export', { input: svg, output: '-o.png' });
  check('refus d\'argument « - »', bad.result.isError === true);
  const badExt = await call('inkscape_export', { input: svg, output: path.join(dir, 'x.exe') });
  check('refus d\'extension .exe', badExt.result.isError === true);
  const unc = await call('inkscape_export', { input: svg, output: '\\\\serveur\\partage\\x.png' });
  check('refus chemin réseau (export)', unc.result.isError === true && /réseau/.test(txt(unc)), txt(unc).slice(0, 60));
  const unc2 = await call('inkscape_actions', { input: svg, actions: 'export-filename:\\\\serveur\\partage\\y.png;export-do' });
  check('refus chemin réseau (actions)', unc2.result.isError === true && /réseau/.test(txt(unc2)), txt(unc2).slice(0, 60));

  check('stdout = JSON-RPC uniquement', badStdout === 0, `${badStdout} ligne(s) parasite(s)`);
})().catch((e) => check('exécution du test', false, e.message)).finally(() => {
  srv.stdin.end();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { console.error("nettoyage temporaire impossible (Inkscape encore actif ?) : " + dir); }
  const ok = results.length > 0 && results.every(Boolean);
  console.log(ok ? `\nOK (${results.length} vérifications)` : '\nÉCHEC');
  process.exitCode = ok ? 0 : 1;
});
