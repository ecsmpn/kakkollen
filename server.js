// Kåkkollen – backend mot Yggio
// Loggar in mot Yggio med ett tjänstekonto, hämtar IoT-noder med jämna mellanrum,
// sparar en kort historik i minnet och serverar normaliserad data till prototypen.
// Inga beroenden: kräver Node 18+ (inbyggd fetch).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(__dirname, '.env'));

const CFG = {
  url: (process.env.YGGIO_URL || '').replace(/\/$/, ''),
  user: process.env.YGGIO_USERNAME || '',
  pass: process.env.YGGIO_PASSWORD || '',
  authPath: process.env.YGGIO_AUTH_PATH || '/api/auth/local',
  nodesPath: process.env.YGGIO_NODES_PATH || '/api/iotnodes',
  pollMs: Number(process.env.POLL_SECONDS || 30) * 1000,
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || '127.0.0.1',
  mock: process.env.YGGIO_MOCK === '1',
  historyMax: Number(process.env.HISTORY_POINTS || 500),
};

// Vilka fält som räknas som mätvärde, i prioritetsordning, med enhet och gränser.
// Justera efter vilka sensorer ni har i testmiljön.
const METRICS = [
  { key: 'floodAlarm',       unit: 'larm', warn: 50, crit: 100 },
  { key: 'flood',            unit: 'larm', warn: 50, crit: 100 },
  { key: 'moisture',         unit: '%',    warn: 35, crit: 60 },
  { key: 'relativeHumidity', unit: '% RF', warn: 70, crit: 85 },
  { key: 'humidity',         unit: '% RF', warn: 70, crit: 85 },
  { key: 'nightFlow',        unit: 'l/h',  warn: 10, crit: 20 },
  { key: 'fillLevel',        unit: '%',    warn: 70, crit: 90 },
  { key: 'level',            unit: 'cm',   warn: 30, crit: 40 },
  { key: 'temperature',      unit: '°C',   warn: 24, crit: 30 },
];

// Koppling nod → komponent. Läses om vid varje hämtning så att ni kan ändra filen medan servern kör.
function loadMapping() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'mapping.json'), 'utf8')); }
  catch { return {}; }
}

const state = { token: null, nodes: new Map(), lastSync: null, lastError: null, log: [] };

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function logLine(method, p, status) {
  state.log.unshift({ t: new Date().toISOString(), method, path: p, status });
  state.log.length = Math.min(state.log.length, 50);
}

// ───────── Yggio-klient ─────────
async function login() {
  const res = await fetch(CFG.url + CFG.authPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: CFG.user, password: CFG.pass }),
  });
  logLine('POST', CFG.authPath, res.status);
  if (!res.ok) throw new Error(`Inloggning mot Yggio misslyckades (${res.status}). Kontrollera YGGIO_USERNAME, YGGIO_PASSWORD och YGGIO_AUTH_PATH.`);
  const body = await res.json();
  state.token = body.token || body.access_token;
  if (!state.token) throw new Error('Inloggningen gav inget token. Kontrollera svaret från ' + CFG.authPath);
}

async function getNodes(retry = true) {
  if (!state.token) await login();
  const res = await fetch(CFG.url + CFG.nodesPath, { headers: { Authorization: 'Bearer ' + state.token } });
  logLine('GET', CFG.nodesPath, res.status);
  if (res.status === 401 && retry) { state.token = null; return getNodes(false); }
  if (!res.ok) throw new Error(`Hämtning av noder misslyckades (${res.status}).`);
  const body = await res.json();
  return Array.isArray(body) ? body : (body.items || body.data || []);
}

// ───────── Normalisering till Kåkkollens format ─────────
function pick(node, key) {
  const v = node[key] ?? node.value?.[key] ?? node.values?.[key];
  if (typeof v === 'boolean') return v ? 100 : 0;
  return typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' && !isNaN(+v) ? +v : undefined);
}

function normalize(raw, map = {}) {
  const ctx = { ...(raw.contextMap || {}), ...(map[raw._id] || {}) };
  const metric = (ctx.metric && pick(raw, ctx.metric) !== undefined)
    ? (METRICS.find(m => m.key === ctx.metric) || { key: ctx.metric, unit: '', warn: 0, crit: 1 })
    : METRICS.find(m => pick(raw, m.key) !== undefined);
  return {
    _id: raw._id,
    name: ctx.label || raw.name || raw._id,
    deviceModelName: raw.deviceModelName || '',
    devEui: raw.devEui || raw.secret || '',
    komponent: ctx.komponent || null,
    fastighet: ctx.fastighet || null,
    lgh: ctx.lgh || null,
    metric: metric?.key || null,
    unit: metric?.unit || '',
    warn: Number(ctx.warn ?? metric?.warn ?? 0),
    crit: Number(ctx.crit ?? metric?.crit ?? 0),
    value: metric ? pick(raw, metric.key) : null,
    batteryLevel: pick(raw, 'batteryLevel') ?? pick(raw, 'battery') ?? null,
    rssi: pick(raw, 'rssi') ?? null,
    reportedAt: raw.reportedAt || raw.updatedAt || new Date().toISOString(),
  };
}

function store(list) {
  const map = loadMapping();
  for (const raw of list) {
    const n = normalize(raw, map);
    if (!n._id) continue;
    const prev = state.nodes.get(n._id);
    const history = prev ? prev.history : [];
    if (n.value != null && (!history.length || history[history.length - 1].t !== n.reportedAt)) {
      history.push({ t: n.reportedAt, v: n.value });
      if (history.length > CFG.historyMax) history.shift();
    }
    state.nodes.set(n._id, { ...n, history, raw });
  }
}

async function poll() {
  try {
    const list = CFG.mock ? mockNodes() : await getNodes();
    store(list);
    state.lastSync = new Date().toISOString();
    state.lastError = null;
  } catch (e) {
    state.lastError = e.message;
    console.error('[yggio]', e.message);
  }
}

// ───────── Simulerad Yggio (YGGIO_MOCK=1) ─────────
const mockStart = Date.now();
function mockNodes() {
  const t = (Date.now() - mockStart) / 60000; // minuter sedan start
  logLine('GET', CFG.nodesPath + ' (mock)', 200);
  const now = new Date().toISOString();
  return [
    { _id: 'mock-1102', name: 'Fukt – tvättställ 1102', deviceModelName: 'moisture-strip', devEui: '70B3D52C00011102', moisture: +(30 + t * 0.8 + Math.random() * 2).toFixed(1), batteryLevel: 92, rssi: -97, reportedAt: now, contextMap: { fastighet: 'Storgatan 12', lgh: '1102', komponent: 'C1' } },
    { _id: 'mock-0205', name: 'Nivå – avloppsbrunn', deviceModelName: 'level-sensor', devEui: '70B3D52C00010205', value: { level: +(34 + Math.random() * 1.5).toFixed(1) }, batteryLevel: 64, rssi: -106, reportedAt: now, contextMap: { fastighet: 'Ekvägen 4', komponent: 'C2' } },
    { _id: 'mock-0306', name: 'Luftfukt – krypgrund', deviceModelName: 'comfort-sensor', devEui: '70B3D52C00010306', humidity: +(82 + Math.random() * 3).toFixed(1), temperature: 9.4, batteryLevel: 81, rssi: -104, reportedAt: now, contextMap: { fastighet: 'Ringvägen 7', komponent: 'C3' } },
  ];
}

function stripSecrets(o) { return Object.fromEntries(Object.entries(o).filter(([k]) => !/secret|key|password|token|credential/i.test(k))); }

// ───────── HTTP ─────────
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method !== 'GET') return send(res, 405, { error: 'Endast GET' });
  if (u.pathname === '/api/status') {
    return send(res, 200, { mode: CFG.mock ? 'mock' : 'yggio', yggioUrl: CFG.mock ? null : CFG.url, nodes: state.nodes.size, lastSync: state.lastSync, lastError: state.lastError, pollSeconds: CFG.pollMs / 1000, log: state.log.slice(0, 20) });
  }
  if (u.pathname === '/api/nodes') {
    const withRaw = u.searchParams.get('raw') === '1';
    const onlyMapped = u.searchParams.get('all') !== '1';
    const list = [...state.nodes.values()].filter(n => !onlyMapped || n.komponent);
    return send(res, 200, list.map(({ raw, ...n }) => (withRaw ? { ...n, raw: stripSecrets(raw) } : n)));
  }
  const file = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
  const full = path.join(__dirname, 'public', file);
  if (!full.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) return send(res, 404, 'Hittades inte', 'text/plain; charset=utf-8');
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
  send(res, 200, fs.readFileSync(full), types[path.extname(full)] || 'application/octet-stream');
});

if (!CFG.mock && (!CFG.url || !CFG.user || !CFG.pass)) {
  console.error('Saknar YGGIO_URL, YGGIO_USERNAME eller YGGIO_PASSWORD. Fyll i .env (se .env.example) eller starta med YGGIO_MOCK=1.');
  process.exit(1);
}

await poll();
setInterval(poll, CFG.pollMs);
server.listen(CFG.port, CFG.host, () => {
  console.log(`Kåkkollen kör på http://${CFG.host}:${CFG.port} (${CFG.mock ? 'simulerad Yggio' : 'Yggio: ' + CFG.url}), hämtar var ${CFG.pollMs / 1000}:e sekund`);
});
