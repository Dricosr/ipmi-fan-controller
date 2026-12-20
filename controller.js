#!/usr/bin/env node
'use strict';
/*
 * controller.js — IPMI Fan Controller TOTAL (controle + UI web)
 *
 * Lê os sensores via HTTP da web da BMC (Megarac SP: getallsensors.asp) + GPU
 * local (nvidia-smi), controla as 7 fans em MANUAL via IPMICFG raw (0x3a) usando
 * o fanMapping (porta -> sensor + curva), serve a UI em http://127.0.0.1:3041
 * e permite testar cada fan (acelera a 100% por um tempo e volta ao controle normal).
 *
 * Segurança:
 *  - globalMin (nunca 0x00 -> evita o quirk do BMC que trava a fan da GPU)
 *  - se a leitura falhar por 2 ticks consecutivos -> todas as fans a 100%
 *  - encerramento (Ctrl+C/SIGTERM) restaura o modo automático do BMC
 *
 * Uso: node controller.js
 */
const { spawn, execFile, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const APP_DIR = __dirname;
const CONFIG_PATH = path.join(APP_DIR, 'config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const IPMI_DIR = config.ipmi.dir;
const IPMI_EXE = path.join(IPMI_DIR, 'IPMICFG-Win.exe');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const LOG_DIR = path.join(APP_DIR, config.log.dir || 'logs');
const LOG_FILE = path.join(LOG_DIR, config.log.file || 'fan_controller.log');
const SERVER_HOST = (config.server && config.server.host) || '127.0.0.1';
const SERVER_PORT = (config.server && config.server.port) || 3041;
const BMC = config.bmc || {};
// Segredo da BMC pelo ambiente (regra da EP2: nenhuma chave/senha em arquivo). IPMI_BMC_USER e
// IPMI_BMC_PASSWORD vencem o config.json; com a senha no ambiente, ela nunca e gravada no arquivo.
const BMC_PASSWORD_FROM_ENV = !!process.env.IPMI_BMC_PASSWORD;
if (process.env.IPMI_BMC_USER) BMC.user = process.env.IPMI_BMC_USER;
if (BMC_PASSWORD_FROM_ENV) BMC.password = process.env.IPMI_BMC_PASSWORD;

// Nomes físicos (silkscreen da placa) por slot — configuráveis via config.json.
// Obs.: a BMC nomeia os slots de forma diferente; usamos BMC_NAMES (nomes que a
// BMC retorna no getallsensors) só para casar a leitura de RPM e rotulamos com o
// nome físico (FAN_NAMES) no controle/UI.
const BMC_NAMES = ['CPU_FAN1','CPU_FAN2','REAR_FAN1','REAR_FAN2','FRNT_FAN1','FRNT_FAN2','FRNT_FAN3','FRNT_FAN4'];
const FAN_NAMES = (config.fanNames && Array.isArray(config.fanNames) && config.fanNames.length === 8)
  ? config.fanNames
  : ['CPU_FAN1','CPU_FAN2','REAR_FAN1','REAR_FAN2','FRNT_FAN1','FRNT_FAN2','FRNT_FAN3','FRNT_FAN4'];
// O comando 0x3a tem 7 bytes de duty, que controlam os canais SDR 18..24 (slots 2..8).
// O slot 1 (CPU_FAN1 / SDR 17) NÃO é endereçável pelo comando (e NUNCA usamos o modo auto).
const FAN_SLOTS = 7;
const GLOBAL_MIN = (config.behavior && config.behavior.globalMin) || 20;
const TEST_DURATION_MS = ((config.behavior && config.behavior.testDurationSec) || 10) * 1000;
let sensorIntervalSec = (config.sensor && config.sensor.interval) || 2;

let IPMI_PREFIX = [];
let curves = config.curves || { cpu: {}, gpu: {} };
let fanMapping = config.fanMapping || {};

let latestSensors = { ok: false, temps: {}, fans: [], volts: {}, all: [], gpu: null };
let latestDuties = [];
let latestMode = null;
let lastError = null;
let lastTargets = null;
let testOverride = {}; // slot -> timestamp fim (ms)
let stopping = false;

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n'); } catch (_) {}
}

/* ---------------- IPMI helpers ---------------- */

let ipmiChain = Promise.resolve();
function runIpmi(args, timeoutMs = 8000) {
  const task = () => new Promise((resolve) => {
    let child;
    try { child = spawn(IPMI_EXE, args, { cwd: IPMI_DIR, windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out: '', err: String(e) }); }
    let out = '', err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve({ code: -1, out, err: 'timeout' }); // resolve MESMO se o child não fechar (não trava a fila)
    }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code == null ? -1 : code, out, err }); });
  });
  const result = ipmiChain.then(task, task);
  ipmiChain = result.catch(() => {});
  return result;
}

function runCmd(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 8000, windowsHide: true, ...opts },
      (err, stdout, stderr) => resolve({ code: err ? (err.code || 1) : 0, out: String(stdout), err: String(stderr) }));
  });
}

// Lê TODAS as GPUs (index, temperatura, utilização) — suporta múltiplas P100.
async function getGpuTemps() {
  const candidates = ['nvidia-smi', 'C:\\Windows\\System32\\nvidia-smi.exe',
                      'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe'];
  for (const c of candidates) {
    const r = await runCmd(c, ['--query-gpu=index,temperature.gpu,utilization.gpu', '--format=csv,noheader,nounits']);
    if (r.code !== 0 || !r.out.trim()) continue;
    const gpus = [];
    for (const line of r.out.trim().split(/\r?\n/)) {
      const parts = line.split(',').map(s => s.trim());
      const idx = parseInt(parts[0], 10), temp = parseInt(parts[1], 10), util = parseInt(parts[2], 10);
      if (!isNaN(idx) && !isNaN(temp) && temp >= 0 && temp <= 200) gpus.push({ index: idx, temp, util: isNaN(util) ? null : util });
    }
    if (gpus.length) { gpus.sort((a, b) => a.index - b.index); return gpus; }
  }
  return [];
}

async function readFanStatus() {
  const r = await runIpmi([...IPMI_PREFIX, '-raw', '0x3a', '0x02']);
  const txt = (r.out + ' ' + r.err).trim();
  const bytes = txt.match(/[0-9a-fA-F]{2}/g) || [];
  return { valid: bytes.length > 0, mode: bytes[0] ? bytes[0].toUpperCase() : null, duties: bytes.slice(1).map(b => b.toUpperCase()), raw: txt };
}

/* ---------------- Leitura rápida via HTTP da web BMC (Megarac SP) ----------------
 * A interface web da BMC lê todos os sensores em ~100-300ms via:
 *   POST /rpc/WEBSES/create.asp  (WEBVAR_USERNAME/WEBVAR_PASSWORD) -> SESSION_COOKIE
 *   GET  /rpc/getallsensors.asp  (Cookie: SessionCookie=...)        -> dados dos 32 sensores
 * Modo de leitura ÚNICO (sem fallback p/ -sdr in-band, que leva 6-9s).
 * Valor real = SensorReading / 1000. Unidades (SensorUnit2, spec IPMI): 1=C, 4=V, 18=RPM, 24=%.
 */
let bmcSessionCookie = null;
let bmcLoginBusy = null;            // mutex: evita logins concorrentes
let lastLoginAt = 0;                // timestamp da última tentativa de login
let lastLoginOk = false;            // se o último login foi bem-sucedido
let loginCount = 0;                 // nº total de logins HTTP (observar flood de sessões)
let bmcResetBusy = false;           // evita resets concorrentes da BMC
const LOGIN_MIN_INTERVAL_MS = 5000;   // throttle p/ não martelar a BMC quando ela estiver fora
const LOGIN_DOWN_INTERVAL_MS = 30000; // quando a BMC está fora (sem sessão válida), espaçar muito mais

function bmcHttp(method, path, body, timeout = 6000, cookie) {
  return new Promise((resolve) => {
    const headers = { Referer: 'http://' + (BMC.address || '') + '/page/sensor_readings.html' };
    if (body) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; headers['Content-Length'] = Buffer.byteLength(body); }
    const ck = cookie || bmcSessionCookie;
    if (ck) headers['Cookie'] = 'SessionCookie=' + ck;
    const r = http.request({ host: BMC.address || '', port: 80, path, method, headers, timeout }, (res) => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: -1, body: '' }); });
    r.on('error', e => resolve({ status: -1, body: String(e) }));
    if (body) r.write(body);
    r.end();
  });
}

// Logout best-effort de uma sessão antiga (libera slot na BMC — evita acumular sessões e travar a BMC)
const pendingLogouts = new Set(); // cookies com logout em curso (evita duplicar; retenta até 3x)
function bmcLogout(cookie) {
  if (!cookie || pendingLogouts.has(cookie)) return;
  pendingLogouts.add(cookie);
  (async () => {
    const short = cookie.slice(0, 6);
    for (let i = 0; i < 3; i++) {
      const r = await bmcHttp('POST', '/rpc/WEBSES/logout.asp', null, 3000, cookie);
      if (r.status === 200) { pendingLogouts.delete(cookie); log('BMC: logout sessão antiga (' + short + '…) ok'); return; }
      if (i < 2) await new Promise(res => setTimeout(res, 1000));
    }
    pendingLogouts.delete(cookie);
    log('BMC: logout sessão antiga (' + short + '…) falhou (3 tentativas) — sessão ficará na BMC até expirar');
  })().catch(() => { pendingLogouts.delete(cookie); });
}

// Login na web BMC. Com throttle: se o último login FALHOU há pouco, não tenta de novo
// (evita martelar a BMC quando está fora); após sucesso, retenta livremente p/ renovar sessão.
async function bmcLogin(previousCookie) {
  if (bmcLoginBusy) return bmcLoginBusy; // reaproveita login em andamento (chamadas concorrentes)
  const now = Date.now();
  const minInterval = lastLoginOk ? LOGIN_MIN_INTERVAL_MS : LOGIN_DOWN_INTERVAL_MS;
  if (now - lastLoginAt < minInterval) return false; // throttle SEMPRE (nunca >1 login no intervalo)
  lastLoginAt = now;
  bmcLoginBusy = (async () => {
    const oldCookie = previousCookie || bmcSessionCookie; // captura a sessão a descartar ANTES de ser substituída
    try {
      const r = await bmcHttp('POST', '/rpc/WEBSES/create.asp',
        'WEBVAR_USERNAME=' + encodeURIComponent(BMC.user || '') + '&WEBVAR_PASSWORD=' + encodeURIComponent(BMC.password || ''));
      const m = r.body.match(/SESSION_COOKIE'\s*:\s*'([^']+)'/);
      if (m && r.status === 200) {
        bmcSessionCookie = m[1];
        lastLoginOk = true;
        loginCount++;
        bmcLogout(oldCookie); // descarta a sessão antiga (assíncrono, não bloqueia)
        log('BMC: login #' + loginCount + ' — sessão HTTP renovada (' + m[1].slice(0, 6) + '…)');
        return true;
      }
      bmcSessionCookie = null;
      lastLoginOk = false;
      log('BMC: login HTTP falhou (status ' + r.status + ')');
      return false;
    } catch (e) {
      bmcSessionCookie = null;
      lastLoginOk = false;
      return false;
    } finally { bmcLoginBusy = null; }
  })();
  return bmcLoginBusy;
}

// Resposta de getallsensors.asp traz os sensores -> indica sessão válida
function hasSensorData(body) {
  return /WEBVAR_JSONVAR_HL_GETALLSENSORS/i.test(body) && /\{\s*'SensorNumber'/.test(body);
}

function parseGetAllSensors(body) {
  const out = { temps: {}, fans: [], volts: {}, all: [] };
  const tempMap = { 'MB Temperature': 'mb', 'CPU_BSP1 Temp': 'cpu_bsp1', 'CPU_AP1 Temp': 'cpu_ap1' }; // sem TR1 (não temos nesta build)
  const unitStr = { 1: 'C', 2: 'F', 3: 'K', 4: 'V', 5: 'A', 6: 'W', 18: 'RPM', 24: '%' };
  const reBlock = /\{\s*'SensorNumber'\s*:\s*(\d+),'SensorName'\s*:\s*'([^']+)'([\s\S]*?)\}/g;
  let m;
  while ((m = reBlock.exec(body))) {
    const id = parseInt(m[1], 10);
    const name = m[2].trim();
    if (name === 'TR1 Temperature') continue; // TR1 removido (não existe nesta build)
    const rest = m[3];
    const gR = rest.match(/'SensorReading'\s*:\s*(\d+)/);
    const gS = rest.match(/'SensorState'\s*:\s*(\d+)/);
    const gU = rest.match(/'SensorUnit2'\s*:\s*(\d+)/);
    const real = gR ? parseInt(gR[1], 10) / 1000 : null;
    const state = gS ? parseInt(gS[1], 10) : 0;
    const unit = gU ? parseInt(gU[1], 10) : 0;
    const us = unitStr[unit] || '';
    out.all.push({
      id, name,
      status: state === 1 ? 'ok' : (state ? 'ns' : 'NA'),
      value: real == null ? 'N/A' : (unit === 4 || unit === 5 ? real.toFixed(3) : String(Math.round(real))) + (us ? ' ' + us : ''),
      low: '', high: ''
    });
    if (tempMap[name] != null && unit === 1 && real != null) out.temps[tempMap[name]] = Math.round(real);
    const fanIdx = BMC_NAMES.indexOf(name);
    if (fanIdx >= 0 && unit === 18) {
      out.fans[fanIdx] = { position: fanIdx + 1, name: FAN_NAMES[fanIdx], sdrId: 17 + fanIdx, rpm: real != null && real > 0 ? Math.round(real) : null, detected: real != null && real > 0, writable: fanIdx >= 1 };
    }
    if ((unit === 4 || unit === 5) && real != null) out.volts[name] = Math.round(real * 1000) / 1000;
  }
  for (let i = 0; i < FAN_NAMES.length; i++) {
    if (!out.fans[i]) out.fans[i] = { position: i + 1, name: FAN_NAMES[i], sdrId: 17 + i, rpm: null, detected: false, writable: i >= 1 };
  }
  return out;
}

async function readSensorsFast() {
  const t0 = Date.now();
  const out = { ok: true, gpu: null, gpu0: null, gpu1: null, gpus: [], temps: {}, fans: [], volts: {}, all: [], reason: null };
  if (!BMC.address) { out.ok = false; out.reason = 'sem endereço BMC configurado'; return out; }
  // Garante sessão (login inicial ou renovação após expirar/limpar)
  if (!bmcSessionCookie && !(await bmcLogin())) { out.ok = false; out.reason = 'login HTTP da BMC falhou'; return out; }
  let r = await bmcHttp('GET', '/rpc/getallsensors.asp');
  // Renova sessão SÓ com sinal claro de sessão inválida:
  //  - 302/401 = redirect/negação de login (sessão expirada ou rejeitada)
  //  - 200 sem dados de sensores = página de login servida (sessão inválida)
  // Em timeout (-1)/5xx/503 a BMC está lenta ou cheia -> NÃO renova (um login extra pioraria o flood).
  const sessionInvalid = (r.status === 302) || (r.status === 401) || (r.status === 200 && !hasSensorData(r.body));
  if (sessionInvalid) {
    log('BMC: sessão inválida (status ' + r.status + ') — re-login 1x');
    const staleCookie = bmcSessionCookie; // guarda a sessão antiga p/ logout (não perdê-la ao anular)
    bmcSessionCookie = null;
    if (await bmcLogin(staleCookie)) r = await bmcHttp('GET', '/rpc/getallsensors.asp');
  }
  if (r.status !== 200 || !hasSensorData(r.body)) {
    out.ok = false;
    out.reason = 'getallsensors HTTP status ' + r.status + (hasSensorData(r.body) ? '' : ' (resposta sem sensores)');
    lastLoginOk = false; // backoff 30s no próximo login — evita STORM de sessões quando a BMC sofre
    return out;
  }
  const p = parseGetAllSensors(r.body);
  if (!p.all.length) { out.ok = false; out.reason = 'getallsensors sem dados'; return out; }
  lastLoginOk = true; // leitura com sessão válida
  out.temps = p.temps; out.fans = p.fans; out.volts = p.volts; out.all = p.all;
  const gpus = await getGpuTemps();
  out.gpus = gpus;
  out.gpu0 = gpus.length > 0 ? gpus[0].temp : null;
  out.gpu1 = gpus.length > 1 ? gpus[1].temp : null;
  out.gpu = out.gpu0; // compat (legado)
  const dt = Date.now() - t0;
  if (dt > 2000) log('BMC: leitura lenta (' + dt + 'ms)');
  return out;
}

function dutyHex(p) { const v = Math.max(0, Math.min(100, Math.round(p))); return '0x' + v.toString(16).padStart(2, '0'); }

async function setFans(duties7) {
  const args = ['-raw', '0x3a', '0x01', '0x00', ...duties7.map(d => dutyHex(d))];
  return runIpmi(args);
}
async function setAuto() {
  return runIpmi(['-raw', '0x3a', '0x01', '0x01', '0x00', '0x00', '0x00', '0x00', '0x00', '0x00', '0x00']);
}

/* ---------------- Modo de coleta (LAN ou in-band) ---------------- */

async function detectMode() {
  const a = BMC.address ? String(BMC.address).trim() : '';
  if (!a) { log('BMC: coleta in-band (local)'); return []; }
  const u = BMC.user || 'admin', p = BMC.password || 'admin';
  try {
    const r = await runIpmi(['-m', a, '-u', u, '-p', p, '-sdr'], 8000);
    if (r.code === 0 && /FAN|Sensor|RPM/i.test(r.out)) { log('BMC: coleta via LAN (' + a + ')'); return ['-m', a, '-u', u, '-p', p]; }
  } catch (_) {}
  log('BMC: LAN indisponível para ' + a + ' — usando in-band (local)');
  return [];
}

/* ---------------- Controle (mapping + curvas) ---------------- */

function sensorVal(sensor) {
  if (sensor === 'gpu0' || sensor === 'gpu') return latestSensors.gpu0 != null ? latestSensors.gpu0 : latestSensors.gpu;
  if (sensor === 'gpu1') return latestSensors.gpu1;
  return latestSensors.temps[sensor];
}

function curvePct(curve, temp) {
  if (temp == null) return null;
  const pts = Object.entries(curves[curve] || {}).map(([t, p]) => [parseInt(t, 10), p]).sort((a, b) => a[0] - b[0]);
  let pct = GLOBAL_MIN;
  for (const [t, p] of pts) if (temp >= t) pct = p;
  return Math.max(GLOBAL_MIN, pct);
}

function computeDuties() {
  // 7 bytes de duty -> slots 2..8 (o slot 1 / CPU_FAN1 não é endereçável pelo comando 0x3a)
  const duties = new Array(FAN_SLOTS).fill(GLOBAL_MIN);
  for (let k = 0; k < FAN_SLOTS; k++) {
    const slot = k + 2;
    const m = fanMapping[slot] || { sensor: 'mb', curve: 'cpu' };
    const val = sensorVal(m.sensor);
    let pct = curvePct(m.curve, val);
    if (pct == null) pct = 100; // sensor indisponível -> alto (seguro)
    duties[k] = pct;
  }
  const now = Date.now();
  for (const [slot, end] of Object.entries(testOverride)) {
    const k = Number(slot) - 2;
    if (k >= 0 && k < FAN_SLOTS && now < end) duties[k] = 100;
    else delete testOverride[slot];
  }
  return duties;
}

// Converte os 7 bytes de duty (slots 2..8) no array de 8 posições usado pela UI
function dutiesForUI(d7) {
  const arr = new Array(FAN_NAMES.length).fill(null);
  for (let k = 0; k < FAN_SLOTS; k++) arr[k + 1] = (d7 && d7[k] != null) ? d7[k] : null;
  return arr;
}

let controlBusy = false;
let failCount = 0; // falhas consecutivas de leitura (p/ evitar FALLBACK em falha transiente)

async function readSensorsWithRetry() {
  // Modo de leitura único (HTTP ~100-300ms), sem fallback.
  let last = null;
  for (let i = 0; i < 3; i++) {
    last = await readSensorsFast();
    if (last.ok) return last;
    await new Promise(r => setTimeout(r, 200));
  }
  return last;
}

const CONTROL_TICK_TIMEOUT_MS = 25000;
async function controlTick() {
  if (controlBusy || stopping) return;
  controlBusy = true;
  try {
    await Promise.race([
      controlTickInner(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('controlTick timeout (>' + CONTROL_TICK_TIMEOUT_MS + 'ms)')), CONTROL_TICK_TIMEOUT_MS))
    ]);
  } catch (e) {
    lastError = String(e && e.message || e);
    log('erro controlTick: ' + lastError);
  } finally { controlBusy = false; }
}

async function controlTickInner() {
  try {
    const s = await readSensorsWithRetry();
    latestSensors = s;
    if (!s.ok) {
      failCount++;
      if (failCount >= 2) {
        await setFans(new Array(FAN_SLOTS).fill(100)); // fallback: falhas consecutivas -> todas 100%
        latestMode = '00';
        latestDuties = dutiesForUI(new Array(FAN_SLOTS).fill('64'));
        lastError = 'BMC sem comunicação — fans a 100%';
        // loga só na transição e a cada ~10 min (evita encher o log em outages longos)
        if (failCount === 2 || failCount % 200 === 0) log('FALLBACK (falha ' + failCount + 'x): BMC sem comunicação — fans a 100% | ' + (s.reason || ''));
      } else {
        lastError = 'leitura instável (falha ' + failCount + '/2) — mantendo duties atuais';
        log('leitura instável (' + (s.reason || '') + ') — mantendo fans, sem FALLBACK');
      }
      return;
    }
    failCount = 0;
    lastError = null;
    const duties = computeDuties();
    if (!lastTargets || duties.some((d, i) => d !== lastTargets[i])) {
      lastTargets = duties.slice();
      const r = await setFans(duties);
      if (r.code !== 0) { lastError = 'set falhou: ' + (r.err || r.out).trim(); log('set falhou: ' + lastError); return; }
      const st = await readFanStatus();
      latestMode = st.mode; latestDuties = dutiesForUI(st.duties);
      log('fans: ' + duties.map((d, k) => FAN_NAMES[k + 1] + '=' + d + '%').join(' '));
    } else {
      const st = await readFanStatus();
      latestMode = st.mode; latestDuties = dutiesForUI(st.duties);
    }
  } catch (e) {
    lastError = String(e && e.message || e);
    log('erro controlTick: ' + lastError);
  }
}

let controlTimer = null;
function startControl() { controlTick(); controlTimer = setInterval(controlTick, sensorIntervalSec * 1000); }
function restartControl() { if (controlTimer) clearInterval(controlTimer); startControl(); }

async function testFan(slot) {
  const s = parseInt(slot, 10);
  if (s < 2 || s > FAN_SLOTS + 1) return { ok: false, error: 'slot inválido (2-' + (FAN_SLOTS + 1) + ')' };
  testOverride[s] = Date.now() + TEST_DURATION_MS;
  controlTick();
  return { ok: true, slot: s, seconds: TEST_DURATION_MS / 1000 };
}
function testStop() { testOverride = {}; lastTargets = null; controlTick(); return { ok: true }; }

/* ---------------- Servidor HTTP ---------------- */

function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const send = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

    if (u.pathname === '/api/state') {
      send({ ts: Date.now(), sensors: latestSensors, mode: latestMode, duties: latestDuties, error: lastError, curves, fanMapping, fanNames: FAN_NAMES, fanSlots: FAN_NAMES.length, writableSlots: FAN_SLOTS, testOverride });
      return;
    }
    if (u.pathname === '/api/config' && req.method === 'GET') {
      send({ bmc: { address: BMC.address || '', user: BMC.user || '', password: BMC.password ? '***' : '' }, sensor: { interval: sensorIntervalSec }, curves, fanMapping, fanNames: FAN_NAMES, writableSlots: FAN_SLOTS, mode: IPMI_PREFIX.length ? 'lan' : 'inband' });
      return;
    }
    if (u.pathname === '/api/config' && req.method === 'PUT') {
      let body = '';
      req.on('data', d => body += d);
      req.on('end', () => {
        try {
          const nc = JSON.parse(body || '{}');
          if (nc.bmc) {
            if (nc.bmc.address !== undefined) BMC.address = String(nc.bmc.address).trim();
            if (nc.bmc.user !== undefined) BMC.user = String(nc.bmc.user);
            if (nc.bmc.password && nc.bmc.password !== '***') BMC.password = String(nc.bmc.password);
            if (bmcSessionCookie) { bmcLogout(bmcSessionCookie); bmcSessionCookie = null; } // libera sessão antiga (se host mudou, logout é inócuo)
          }
          if (nc.sensor && nc.sensor.interval !== undefined) sensorIntervalSec = Math.max(1, Math.min(60, parseInt(nc.sensor.interval, 10) || 2));
          if (nc.curves) {
            const clean = {};
            for (const name of ['cpu', 'gpu0', 'gpu1', 'gpu', 'mobo']) {
              if (nc.curves[name] && typeof nc.curves[name] === 'object') {
                clean[name] = {};
                for (const [t, p] of Object.entries(nc.curves[name])) {
                  const tt = parseInt(t, 10), pp = Math.max(0, Math.min(100, parseInt(p, 10) || 0));
                  if (!isNaN(tt)) clean[name][tt] = pp;
                }
              }
            }
            curves = clean;
          }
          if (nc.fanMapping && typeof nc.fanMapping === 'object') {
            const validSensors = ['gpu0', 'gpu1', 'gpu', 'cpu_bsp1', 'cpu_ap1', 'mb'];
            const validCurves = ['cpu', 'gpu0', 'gpu1', 'gpu', 'mobo'];
            const cleanMap = {};
            for (let s = 2; s <= FAN_SLOTS + 1; s++) {
              const m = nc.fanMapping[s];
              if (m && validSensors.includes(m.sensor) && validCurves.includes(m.curve)) cleanMap[s] = { sensor: m.sensor, curve: m.curve };
            }
            fanMapping = cleanMap;
          }
          // Senha vinda do ambiente nao vai para o arquivo: grava vazio (a UI que trocar a senha vale so
          // ate reiniciar; atualize IPMI_BMC_PASSWORD).
          config.bmc = { address: BMC.address, user: BMC.user, password: BMC_PASSWORD_FROM_ENV ? '' : BMC.password };
          if (BMC_PASSWORD_FROM_ENV && nc.bmc && nc.bmc.password && nc.bmc.password !== '***') log('BMC: senha trocada pela UI so em memoria; atualize a variavel IPMI_BMC_PASSWORD');
          config.sensor = config.sensor || {}; config.sensor.interval = sensorIntervalSec;
          config.curves = curves; config.fanMapping = fanMapping;
          try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2)); } catch (e) { console.error('config nao salvo:', e.message); }
          detectMode().then(prefix => { IPMI_PREFIX = prefix; });
          restartControl();
          send({ ok: true });
        } catch (e) { send({ ok: false, error: String(e && e.message || e) }, 400); }
      });
      return;
    }
    if (u.pathname === '/api/test') {
      (async () => {
        let s = null;
        for (let i = 0; i < 3; i++) { s = await readSensorsFast(); if (s && s.ok) break; await new Promise(r => setTimeout(r, 400)); }
          send({ ok: !!(s && s.ok), gpu: s && s.gpu, gpu0: s && s.gpu0, gpu1: s && s.gpu1, gpus: (s && s.gpus) || [], cpu: s && s.temps ? Math.max(s.temps.cpu_bsp1 || 0, s.temps.cpu_ap1 || 0) : null, cpu_bsp1: s && s.temps && s.temps.cpu_bsp1, cpu_ap1: s && s.temps && s.temps.cpu_ap1, mb: s && s.temps && s.temps.mb, mode: 'http' });
      })().catch(e => send({ ok: false, error: String(e && e.message || e) }));
      return;
    }
    const mTest = u.pathname.match(/^\/api\/fan\/(\d+)\/test$/);
    if (mTest && req.method === 'POST') { testFan(mTest[1]).then(r => send(r)); return; }
    if (u.pathname === '/api/fan/teststop' && req.method === 'POST') { send(testStop()); return; }
    if (u.pathname === '/api/bmc/reset' && req.method === 'POST') {
      if (bmcResetBusy) { send({ ok: false, error: 'Já existe um reset da BMC em andamento.' }, 409); return; }
      bmcResetBusy = true;
      (async () => {
        try {
          log('BMC: reset (cold) solicitado via UI');
          const r = await runIpmi([...IPMI_PREFIX, '-r'], 20000);
          const out = (((r.out || '') + ' ' + (r.err || '')).trim());
          if (r.code === 0 && /successfully completed/i.test(out)) {
            log('BMC: reset concluído — ' + out);
            send({ ok: true, output: out, note: 'A BMC reiniciará (web/sensores fora por ~2-4 min); o app reconecta sozinho.' });
          } else {
            log('BMC: reset falhou — ' + (out || 'código ' + r.code));
            send({ ok: false, error: out || ('código ' + r.code) }, 500);
          }
        } catch (e) {
          log('BMC: reset erro — ' + String(e && e.message || e));
          send({ ok: false, error: String(e && e.message || e) }, 500);
        } finally {
          bmcResetBusy = false;
        }
      })();
      return;
    }

    // estáticos
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
    const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not Found'); }
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
      res.writeHead(200, { 'Content-Type': types[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
  server.on('error', e => console.error('Web server erro:', e.message));
  server.listen(SERVER_PORT, SERVER_HOST, () => log('Web UI: http://' + SERVER_HOST + ':' + SERVER_PORT));
}

/* ---------------- Shutdown ---------------- */

async function shutdown() {
  if (stopping) return;
  stopping = true;
  log('=== Encerrando — fans a 100% (modo auto NÃO é usado) ===');
  try { await setFans(new Array(FAN_SLOTS).fill(100)); } catch (_) {}
  if (bmcSessionCookie) {
    log('BMC: logout da sessão no encerramento…');
    try { await bmcHttp('POST', '/rpc/WEBSES/logout.asp', null, 3000, bmcSessionCookie); } catch (_) {}
  }
  releaseLock();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/* ---------------- Main ---------------- */

// Bloqueio de instância única (evita dois controllers controlando as fans / conflito de porta)
const LOCK_PATH = path.join(APP_DIR, '.controller.lock');
function isControllerProcess(pid) {
  // PID reuse (common after a hard reboot) makes process.kill(pid, 0) report a
  // dead controller as alive. Verify the PID actually belongs to controller.js.
  try {
    const cmd = '$p = Get-CimInstance Win32_Process -Filter "ProcessId=' + Number(pid) +
      '"; if ($p) { $p.Name + "|" + $p.CommandLine }';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
    }).trim();
    return /node\.exe/i.test(out) && /controller\.js/i.test(out) && /ipmi-fan-controller/i.test(out);
  } catch (_) {
    return null; // unknown: be conservative and treat as running
  }
}
function acquireLock() {
  try {
    if (fs.existsSync(LOCK_PATH)) {
      const oldPid = parseInt(fs.readFileSync(LOCK_PATH, 'utf8'), 10);
      if (oldPid && oldPid !== process.pid) {
        let alive = false;
        try { process.kill(oldPid, 0); alive = true; } catch (_) { /* PID morto → pode assumir o lock */ }
        if (alive) {
          const real = isControllerProcess(oldPid);
          if (real !== false) {
            console.error('Outro controller já está rodando (PID ' + oldPid + ') — abortando.');
            process.exit(1);
          }
          console.error('Lock obsoleto: PID ' + oldPid + ' pertence a outro processo (PID reutilizado) — assumindo o lock.');
        }
      }
    }
    fs.writeFileSync(LOCK_PATH, String(process.pid));
  } catch (_) {}
}
function releaseLock() { try { fs.unlinkSync(LOCK_PATH); } catch (_) {} }

acquireLock();
process.on('exit', releaseLock);
detectMode().then(prefix => { IPMI_PREFIX = prefix; startControl(); startServer(); });
