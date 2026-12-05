#!/usr/bin/env node
// Serveur MCP Inkscape (stdio, JSON-RPC une ligne par message). Node.js >= 18, aucune dépendance. Licence MIT.
// Règle d'or : stdout ne transporte QUE le protocole MCP ; tous les logs vont sur stderr.
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SERVER_INFO = { name: 'mcp-inkscape', version: '0.1.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TIMEOUT_MS = Math.max(5000, Number(process.env.INKSCAPE_TIMEOUT_MS) || 120000); // 120 s par défaut
const MAX_OUTPUT = 4 * 1024 * 1024; // 4 Mo de stdout/stderr maximum par appel

// Protège stdout : tout console.log accidentel part sur stderr.
console.log = console.info = console.debug = (...a) => console.error(...a);
const log = (...a) => process.stderr.write('[mcp-inkscape] ' + a.join(' ') + '\n');

// ---------------------------------------------------------------- Recherche d'Inkscape (paresseuse, en cache)
let inkscapeCache = null;

const FIRST_TIMEOUT_MS = Math.max(TIMEOUT_MS, Number(process.env.INKSCAPE_FIRST_TIMEOUT_MS) || 180000); // 1er lancement à froid : jusqu'à ~45 s sous Windows lent
let warmedUp = false;

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// Sous Windows, inkscape.com est la variante console (stdout/stderr capturables) : on la préfère à inkscape.exe.
function preferCom(p) {
  if (process.platform === 'win32' && /\.exe$/i.test(p)) {
    const com = p.replace(/\.exe$/i, '.com');
    if (isFile(com)) return com;
  }
  return p;
}

function fromRegistry() {
  if (process.platform !== 'win32') return null;
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\inkscape.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\inkscape.exe',
    'HKLM\\SOFTWARE\\Inkscape\\Inkscape',
    'HKLM\\SOFTWARE\\WOW6432Node\\Inkscape\\Inkscape',
  ];
  for (const key of keys) {
    // Lecture seule du registre (reg query), jamais d'écriture.
    const r = spawnSync('reg', ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.status !== 0 || !r.stdout) continue;
    const m = r.stdout.match(/REG_(?:EXPAND_)?SZ\s+(.+)/);
    if (!m) continue;
    let v = m[1].trim().replace(/^"|"$/g, '');
    v = v.replace(/%([^%]+)%/g, (_, n) => process.env[n] || '');
    const candidates = /\.(exe|com)$/i.test(v) ? [v] : [path.join(v, 'bin', 'inkscape.exe'), path.join(v, 'inkscape.exe')];
    for (const c of candidates) if (isFile(c)) return preferCom(c);
  }
  return null;
}

function fromWhere() {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(cmd, ['inkscape'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (r.status !== 0 || !r.stdout) return null;
  const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const com = lines.find((l) => /\.com$/i.test(l));
  return com || (lines[0] ? preferCom(lines[0]) : null);
}

function findInkscape() {
  if (inkscapeCache) return inkscapeCache;
  const warnings = [];
  let found = null;
  let source = null;

  const env = process.env.INKSCAPE_PATH;
  if (env) {
    const p = env.trim().replace(/^"|"$/g, '');
    if (isFile(p)) { found = preferCom(p); source = 'INKSCAPE_PATH'; }
    else warnings.push(`INKSCAPE_PATH="${p}" ne désigne pas un fichier existant ; recherche ailleurs.`);
  }
  if (!found) {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files'].filter(Boolean);
    for (const root of [...new Set(roots)]) {
      for (const name of ['inkscape.com', 'inkscape.exe']) {
        const p = path.join(root, 'Inkscape', 'bin', name);
        if (isFile(p)) { found = p; source = 'Program Files'; break; }
      }
      if (found) break;
    }
  }
  if (!found) { found = fromRegistry(); if (found) source = 'registre'; }
  if (!found) { found = fromWhere(); if (found) source = 'PATH (where)'; }

  if (found && /\\WindowsApps\\/i.test(found)) {
    warnings.push('Inkscape semble installé depuis le Microsoft Store (dossier WindowsApps) : les lancements externes ' +
      'échouent souvent par « Permission denied ». Installez la version MSI/EXE d\'inkscape.org ou fixez INKSCAPE_PATH.');
  }
  if (found && /[^\x00-\x7F]/.test(found)) {
    warnings.push('Le chemin d\'Inkscape contient des caractères non ASCII : si fontconfig se plaint, déplacez Inkscape.');
  }
  if (!found) return { path: null, source: null, warnings };
  inkscapeCache = { path: found, source, warnings };
  for (const w of warnings) log('AVERTISSEMENT :', w);
  return inkscapeCache;
}

// ---------------------------------------------------------------- Exécution (spawn sans shell, timeout)
// Un seul Inkscape à la fois : deux lancements simultanés (préchauffage + appel) rendent parfois une sortie vide.
let queue = Promise.resolve();
function runInkscape(args, cwd) {
  const job = queue.then(() => runInkscapeNow(args, cwd));
  queue = job.catch(() => {});
  return job;
}

function runInkscapeNow(args, cwd) {
  const ink = findInkscape();
  if (!ink.path) {
    return Promise.reject(new Error('Inkscape introuvable. Fixez INKSCAPE_PATH vers inkscape.com (ou inkscape.exe). ' +
      ink.warnings.join(' ')));
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      // Environnement hérité tel quel : aucune locale forcée (LC_ALL etc. non touchés).
      child = spawn(ink.path, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return reject(e); }
    const out = []; const err = []; let outLen = 0; let errLen = 0; let timedOut = false;
    child.stdout.on('data', (d) => { if (outLen < MAX_OUTPUT) { out.push(d); outLen += d.length; } });
    child.stderr.on('data', (d) => { if (errLen < MAX_OUTPUT) { err.push(d); errLen += d.length; } });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, warmedUp ? TIMEOUT_MS : FIRST_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      const hint = e.code === 'EACCES' || e.code === 'EPERM' ? ' (droits refusés : version Microsoft Store ?)' : '';
      reject(new Error(`Lancement impossible de ${ink.path} : ${e.message}${hint}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!timedOut) warmedUp = true;
      resolve({
        code, timedOut,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

// Arrêt par PID (arbre du processus lancé par nous), jamais par nom d'image.
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* déjà terminé */ }
  }
}

function tail(s, n = 1500) {
  s = (s || '').trim();
  return s.length > n ? '…' + s.slice(-n) : s;
}

// ---------------------------------------------------------------- Validation
class UserError extends Error {}

function checkPath(value, field, exts, { mustExist = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) throw new UserError(`« ${field} » doit être un chemin non vide.`);
  if (value.startsWith('-')) throw new UserError(`« ${field} » ne doit pas commencer par « - ».`);
  if (/[\0\r\n]/.test(value)) throw new UserError(`« ${field} » contient un caractère interdit.`);
  if (/^[\\/]{2}/.test(value)) throw new UserError(`« ${field} » : les chemins réseau (\\\\serveur\\…) sont refusés.`);
  const abs = path.resolve(value);
  const ext = path.extname(abs).toLowerCase();
  if (!exts.includes(ext)) throw new UserError(`« ${field} » doit finir par ${exts.join(' ou ')} (reçu « ${ext || 'aucune'} »).`);
  if (mustExist && !isFile(abs)) throw new UserError(`« ${field} » : fichier introuvable : ${abs}`);
  return abs;
}

function checkOutput(value, field, exts, overwrite) {
  const abs = checkPath(value, field, exts);
  const dir = path.dirname(abs);
  let st; try { st = fs.statSync(dir); } catch { st = null; }
  if (!st || !st.isDirectory()) throw new UserError(`« ${field} » : le dossier ${dir} n'existe pas.`);
  if (fs.existsSync(abs) && !overwrite) {
    throw new UserError(`« ${field} » : ${abs} existe déjà. Passez overwrite: true pour l'écraser.`);
  }
  return abs;
}

function checkPositive(v, field, max) {
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) throw new UserError(`« ${field} » doit être un nombre > 0 et ≤ ${max}.`);
  return n;
}

function fileSize(p) { try { return fs.statSync(p).size; } catch { return -1; } }

// ---------------------------------------------------------------- Outils
const TOOLS = [
  {
    name: 'inkscape_version',
    title: 'Version et diagnostic Inkscape',
    description: 'Renvoie la version d\'Inkscape, le chemin utilisé, comment il a été trouvé (INKSCAPE_PATH, Program Files, ' +
      'registre, PATH) et les avertissements (Microsoft Store, chemin non ASCII). À appeler en premier en cas de doute.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'inkscape_query_all',
    title: 'Lister les objets d\'un SVG',
    description: 'Lance « inkscape --query-all » sur un SVG et renvoie chaque objet : id, x, y, largeur, hauteur ' +
      '(en px utilisateur), en texte et en JSON structuré.',
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string', description: 'Chemin du fichier .svg à analyser.' } },
      required: ['input'], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'inkscape_export',
    title: 'Exporter un SVG en PNG, PDF ou SVG',
    description: 'Exporte un SVG vers le chemin « output » ; le format suit l\'extension (.png, .pdf, .svg). ' +
      'Options : width (px, PNG), dpi (PNG), area (page|drawing), export_id (n\'exporter qu\'un objet), ' +
      'plain_svg (SVG sans données Inkscape), text_to_path. Refuse d\'écraser un fichier existant sauf overwrite: true.',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Fichier .svg source.' },
        output: { type: 'string', description: 'Fichier de sortie .png, .pdf ou .svg (dossier existant).' },
        width: { type: 'number', description: 'Largeur en pixels (PNG). La hauteur suit les proportions.' },
        dpi: { type: 'number', description: 'Résolution en DPI (PNG, et rastérisation des filtres en PDF).' },
        area: { type: 'string', enum: ['page', 'drawing'], description: 'Zone exportée : la page ou le dessin seul.' },
        export_id: { type: 'string', description: 'Id d\'un objet à exporter seul.' },
        plain_svg: { type: 'boolean', description: 'Pour une sortie .svg : SVG simple, sans espaces de noms Inkscape.' },
        text_to_path: { type: 'boolean', description: 'Convertit les textes en chemins (PDF/SVG portables sans polices).' },
        overwrite: { type: 'boolean', description: 'Autorise l\'écrasement de « output » s\'il existe (défaut false).' },
      },
      required: ['input', 'output'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'inkscape_actions',
    title: 'Exécuter des actions Inkscape',
    description: 'Ouvre un SVG et exécute une chaîne « --actions » d\'Inkscape, ex. ' +
      '"select-all;object-to-path;export-filename:out.svg;export-do". Les chemins relatifs sont résolus depuis le ' +
      'dossier du SVG. Chaque export-filename doit finir par .svg, .png ou .pdf. Liste des actions : « inkscape --action-list ».',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Fichier .svg à ouvrir.' },
        actions: { type: 'string', description: 'Actions séparées par « ; » (syntaxe --actions d\'Inkscape 1.x).' },
      },
      required: ['input', 'actions'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
];

const text = (t) => ({ type: 'text', text: t });

async function toolVersion() {
  const ink = findInkscape();
  if (!ink.path) throw new UserError('Inkscape introuvable. ' + ink.warnings.join(' ') + ' Fixez INKSCAPE_PATH.');
  const r = await runInkscape(['--version']);
  const version = (r.stdout.match(/Inkscape\s+[\d.]+[^\r\n]*/) || [r.stdout.trim()])[0];
  const info = { version, path: ink.path, source: ink.source, warnings: ink.warnings, exitCode: r.code };
  const lines = [`${version}`, `Chemin : ${ink.path} (trouvé via ${ink.source})`];
  for (const w of ink.warnings) lines.push('AVERTISSEMENT : ' + w);
  if (r.code !== 0) lines.push('Code de sortie ' + r.code + ' : ' + tail(r.stderr));
  return { content: [text(lines.join('\n'))], structuredContent: info, isError: r.code !== 0 };
}

async function toolQueryAll(a) {
  const input = checkPath(a.input, 'input', ['.svg'], { mustExist: true });
  const r = await runInkscape(['--query-all', input], path.dirname(input));
  if (r.timedOut) throw new UserError(`Inkscape n\'a pas répondu en ${TIMEOUT_MS / 1000} s.`);
  const objects = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(.+),(-?[\d.eE+-]+),(-?[\d.eE+-]+),(-?[\d.eE+-]+),(-?[\d.eE+-]+)$/);
    if (m) objects.push({ id: m[1], x: +m[2], y: +m[3], width: +m[4], height: +m[5] });
  }
  if (r.code !== 0 || objects.length === 0) {
    return { content: [text(`Échec de --query-all (code ${r.code}).\n${tail(r.stderr) || tail(r.stdout)}`)], isError: true };
  }
  const body = objects.map((o) => `${o.id}\tx=${o.x}\ty=${o.y}\tw=${o.width}\th=${o.height}`).join('\n');
  return { content: [text(`${objects.length} objet(s) dans ${input} :\n${body}`)], structuredContent: { objects } };
}

async function toolExport(a) {
  const input = checkPath(a.input, 'input', ['.svg'], { mustExist: true });
  const output = checkOutput(a.output, 'output', ['.png', '.pdf', '.svg'], a.overwrite === true);
  if (output.toLowerCase() === input.toLowerCase()) throw new UserError('« output » doit être différent de « input ».');
  const type = path.extname(output).slice(1).toLowerCase();
  const width = checkPositive(a.width, 'width', 100000);
  const dpi = checkPositive(a.dpi, 'dpi', 10000);
  const args = [`--export-type=${type}`, `--export-filename=${output}`, '--export-overwrite'];
  if (width !== undefined) {
    if (type !== 'png') throw new UserError('« width » ne s\'applique qu\'à un export .png.');
    args.push(`--export-width=${Math.round(width)}`);
  }
  if (dpi !== undefined) args.push(`--export-dpi=${dpi}`);
  if (a.area !== undefined) {
    if (a.area !== 'page' && a.area !== 'drawing') throw new UserError('« area » vaut "page" ou "drawing".');
    args.push(a.area === 'page' ? '--export-area-page' : '--export-area-drawing');
  }
  if (a.export_id !== undefined) {
    if (typeof a.export_id !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,200}$/.test(a.export_id)) {
      throw new UserError('« export_id » invalide (lettres, chiffres, _ . : - ; ne commence pas par « - »).');
    }
    args.push(`--export-id=${a.export_id}`, '--export-id-only');
  }
  if (a.plain_svg === true) {
    if (type !== 'svg') throw new UserError('« plain_svg » ne s\'applique qu\'à un export .svg.');
    args.push('--export-plain-svg');
  }
  if (a.text_to_path === true) args.push('--export-text-to-path');
  args.push(input);

  const before = fs.existsSync(output) ? fs.statSync(output).mtimeMs : null;
  const t0 = Date.now();
  const r = await runInkscape(args, path.dirname(input));
  const size = fileSize(output);
  const fresh = size > 0 && (before === null || fs.statSync(output).mtimeMs !== before);
  if (r.timedOut) throw new UserError(`Inkscape n\'a pas terminé en ${TIMEOUT_MS / 1000} s (processus arrêté).`);
  if (r.code !== 0 || !fresh) {
    return { content: [text(`Échec de l'export (code ${r.code}, fichier ${size > 0 ? 'non mis à jour' : 'absent'}).\n${tail(r.stderr)}`)], isError: true };
  }
  const info = { output, type, bytes: size, ms: Date.now() - t0 };
  return { content: [text(`Exporté : ${output} (${type.toUpperCase()}, ${size} octets, ${info.ms} ms)`)], structuredContent: info };
}

async function toolActions(a) {
  const input = checkPath(a.input, 'input', ['.svg'], { mustExist: true });
  const actions = a.actions;
  if (typeof actions !== 'string' || !actions.trim()) throw new UserError('« actions » doit être une chaîne non vide.');
  if (actions.length > 10000) throw new UserError('« actions » est trop long (10 000 caractères max).');
  if (/[\0\r\n]/.test(actions)) throw new UserError('« actions » ne doit pas contenir de retour à la ligne.');
  const cwd = path.dirname(input);
  const outputs = [];
  for (const part of actions.split(';')) {
    const m = part.trim().match(/^export-filename\s*:\s*(.*)$/);
    if (!m) continue;
    const target = m[1].trim();
    if (target.startsWith('-')) throw new UserError('export-filename ne doit pas commencer par « - ».');
    if (/^[\\/]{2}/.test(target)) throw new UserError('export-filename : les chemins réseau sont refusés.');
    const abs = path.resolve(cwd, target);
    const ext = path.extname(abs).toLowerCase();
    if (!['.svg', '.png', '.pdf'].includes(ext)) throw new UserError(`export-filename « ${target} » : extension .svg, .png ou .pdf requise.`);
    if (fs.existsSync(abs)) throw new UserError(`export-filename « ${target} » existe déjà : refus d'écraser (supprimez-le ou choisissez un autre nom).`);
    outputs.push(abs);
  }
  // L'action est passée en UN seul argument « --actions=… » : rien ne peut être interprété comme une option.
  const r = await runInkscape([`--actions=${actions}`, input], cwd);
  if (r.timedOut) throw new UserError(`Inkscape n\'a pas terminé en ${TIMEOUT_MS / 1000} s (processus arrêté). Une action attend peut-être une interface graphique.`);
  const files = outputs.map((p) => ({ path: p, bytes: fileSize(p) }));
  const missing = files.filter((f) => f.bytes <= 0);
  const lines = [`Actions exécutées (code ${r.code}).`];
  for (const f of files) lines.push(f.bytes > 0 ? `Fichier : ${f.path} (${f.bytes} octets)` : `Fichier ABSENT : ${f.path}`);
  if (!outputs.length) lines.push('Note : aucun export-filename/export-do, le document n\'est pas enregistré.');
  if (r.stdout.trim()) lines.push('stdout :\n' + tail(r.stdout));
  if (r.stderr.trim()) lines.push('stderr :\n' + tail(r.stderr));
  return { content: [text(lines.join('\n'))], structuredContent: { exitCode: r.code, files }, isError: r.code !== 0 || missing.length > 0 };
}

const HANDLERS = {
  inkscape_version: toolVersion,
  inkscape_query_all: toolQueryAll,
  inkscape_export: toolExport,
  inkscape_actions: toolActions,
};

// ---------------------------------------------------------------- Protocole JSON-RPC
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && msg.id !== undefined && msg.method === undefined) return; // réponse du client : ignorée
    return fail(msg && msg.id !== undefined ? msg.id : null, -32600, 'Requête JSON-RPC invalide');
  }
  const { id, method } = msg;
  const params = msg.params || {};
  const isNotification = id === undefined;

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
      return reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'Outils Inkscape en ligne de commande. En cas d\'échec, appelez inkscape_version pour le diagnostic.',
      });
    }
    case 'notifications/initialized':
      // Préchauffage : un premier lancement d'Inkscape remplit le cache disque, les appels suivants vont 2x plus vite.
      if (findInkscape().path && !process.env.INKSCAPE_NO_WARMUP) runInkscape(['--version']).catch(() => {});
      return;
    case 'notifications/cancelled':
      return;
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      const fn = HANDLERS[params.name];
      if (!fn) return fail(id, -32602, `Outil inconnu : ${params.name}`);
      try {
        const result = await fn(params.arguments || {});
        if (result.isError === false) delete result.isError;
        return reply(id, result);
      } catch (e) {
        if (!(e instanceof UserError)) log('Erreur outil', params.name, ':', e.stack || e.message);
        return reply(id, { content: [text('Erreur : ' + e.message)], isError: true });
      }
    }
    default:
      if (isNotification || method.startsWith('notifications/')) return;
      return fail(id, -32601, `Méthode non prise en charge : ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'JSON invalide'); }
  if (Array.isArray(msg)) return fail(null, -32600, 'Les lots JSON-RPC ne sont pas pris en charge');
  const p = Promise.resolve(handle(msg)).catch((e) => log('Erreur interne :', e.stack || e.message));
  pending.add(p);
  p.finally(() => pending.delete(p));
});
const pending = new Set();
// stdin fermé : on termine les appels en cours (leurs réponses sont envoyées), puis on sort.
rl.on('close', () => { Promise.allSettled([...pending]).then(() => process.exit(0)); });
process.on('uncaughtException', (e) => log('Exception non gérée :', e.stack || e.message));
log(`prêt (Node ${process.version}, pid ${process.pid})`);
