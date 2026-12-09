#!/usr/bin/env node
// One small gateway in front of every profile's shared Playwright MCP server.
//
// Claude sessions connect to http://localhost:<port + mcpPortOffset>/mcp. The gateway owns the
// MCP session with the client and does three jobs:
//
// 1. On-demand servers. A profile's real Playwright MCP server (on <port + mcpInternalOffset>)
//    is started the first time a session calls a tool on that profile, and stopped after
//    serverIdleMinutes without a call. The handshake a client sends at startup (initialize,
//    tools/list) is answered from a saved copy, so starting a Claude session wakes nothing.
//    When a server was stopped or restarted, the gateway quietly opens a fresh session on it;
//    the client keeps its own session id and never notices.
//
// 2. Busy check. The first session to call a tool on a profile claims it. While the claim is
//    live, a tool call from any other session gets a "profile is busy" tool error instead of
//    reaching the browser. The claim ends when the holder closes a tab (browser_tabs close) or
//    the browser (browser_close), when its MCP session ends, or after leaseIdleSeconds with no
//    tool call.
//
// 3. Status. GET /status on a profile's port says who holds it and whether its server is awake.
//
// No dependencies; plain Node. Usage: node pw-gateway.mjs [path/to/profiles.json]

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mapPath = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), 'profiles.json');
const profiles = new Map();   // name -> profile state
const sessions = new Map();   // gateway session id -> session
const cfg = { leaseIdleMs: 180_000, serverIdleMs: 30 * 60_000, root: '', cli: '', pkg: '' };
let cache = {};               // { [pkg]: { init: { [protocolVersion]: result }, lists: { [method]: result } } }
let lastInit = null;          // initialize params last seen from a real client
const DEFAULT_INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pw-gateway', version: '1' } };
const CACHEABLE = new Set(['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list']);
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

const log = (...a) => console.log(new Date().toISOString(), ...a);
const short = sid => String(sid).slice(0, 8);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- saved handshake ----------

const cachePath = () => path.join(cfg.root, '_mcp', 'gateway-cache.json');
function loadCache() { try { cache = JSON.parse(fs.readFileSync(cachePath(), 'utf8')); } catch { cache = {}; } }
function pkgCache() { return (cache[cfg.pkg] ??= { init: {}, lists: {} }); }
function saveCache() { try { fs.writeFileSync(cachePath(), JSON.stringify(cache)); } catch (e) { log(`cannot save cache: ${e.message}`); } }

// ---------- the real server for one profile ----------

const pidFile = st => path.join(cfg.root, '_mcp', `server-${st.upstreamPort}.pid`);

const portOpen = port => new Promise(resolve => {
  const sock = net.connect({ host: '127.0.0.1', port });
  const finish = ok => { sock.destroy(); resolve(ok); };
  sock.setTimeout(700, () => finish(false));
  sock.once('connect', () => finish(true));
  sock.once('error', () => finish(false));
});

function dropUpstream(st) {
  for (const s of sessions.values()) {
    if (s.profile !== st.name) continue;
    s.upSid = null;
    s.upStream?.destroy();
    s.upStream = null;
  }
}

function ensureServer(st) {
  if (st.starting) return st.starting;
  st.starting = (async () => {
    if (await portOpen(st.upstreamPort)) return;
    if (!fs.existsSync(cfg.cli)) throw new Error(`Playwright MCP is not installed at ${cfg.cli}. Run pw-up.ps1 once to install it.`);
    const out = path.join(cfg.root, `${st.name}-output`);
    fs.mkdirSync(out, { recursive: true });
    const logFile = path.join(out, 'mcp-server.log');
    let fd = 'ignore';
    try { fd = fs.openSync(logFile, 'a'); } catch (e) { log(`[${st.name}] no server log (${e.code}); starting without one`); }
    const child = spawn(process.execPath, [cfg.cli, '--cdp-endpoint', `http://127.0.0.1:${st.cdpPort}`, '--host', '127.0.0.1',
      '--port', String(st.upstreamPort), '--output-dir', out], { stdio: ['ignore', fd, fd], windowsHide: true });
    if (fd !== 'ignore') fs.closeSync(fd);
    st.child = child;
    try { fs.writeFileSync(pidFile(st), String(child.pid)); } catch {}
    child.on('exit', code => {
      if (st.child === child) st.child = null;
      try { fs.unlinkSync(pidFile(st)); } catch {}
      dropUpstream(st);
      log(`[${st.name}] server ${child.pid} exited (${code})`);
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await portOpen(st.upstreamPort)) { st.lastUse = Date.now(); log(`[${st.name}] server ${child.pid} started on ${st.upstreamPort}`); return; }
      if (child.exitCode !== null) break;
      await sleep(150);
    }
    throw new Error(`The Playwright server for '${st.name}' did not start. See ${logFile}`);
  })().finally(() => { st.starting = null; });
  return st.starting;
}

async function stopServer(st, why) {
  if (st.child) { log(`[${st.name}] stopping server ${st.child.pid} (${why})`); st.child.kill(); return; }
  // A server started by an earlier gateway run: known only through its pid file.
  let pid = 0;
  try { pid = Number(fs.readFileSync(pidFile(st), 'utf8')); } catch { return; }
  if (pid && await portOpen(st.upstreamPort)) {
    log(`[${st.name}] stopping adopted server ${pid} (${why})`);
    try { process.kill(pid); } catch {}
  }
  try { fs.unlinkSync(pidFile(st)); } catch {}
  dropUpstream(st);
}

function upReq(st, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const h = { ...headers, host: `localhost:${st.upstreamPort}` }; // the server only answers to localhost:<its port>
    delete h['transfer-encoding'];
    for (const k of Object.keys(h)) if (h[k] == null) delete h[k];
    if (body) h['content-length'] = String(body.length); else delete h['content-length'];
    const r = http.request({ host: '127.0.0.1', port: st.upstreamPort, method, path: '/mcp', headers: h }, resolve);
    r.on('error', reject);
    r.end(body || undefined);
  });
}

const readAll = stream => new Promise((resolve, reject) => {
  const chunks = [];
  stream.on('data', c => chunks.push(c));
  stream.on('end', () => resolve(Buffer.concat(chunks)));
  stream.on('error', reject);
});

function parseRpc(res, buf, id) {
  const text = buf.toString('utf8');
  if ((res.headers['content-type'] || '').includes('event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try { const m = JSON.parse(line.slice(5)); if (m.id === id) return m; } catch {}
    }
    return null;
  }
  try { const m = JSON.parse(text); return Array.isArray(m) ? m.find(x => x.id === id) : m; } catch { return null; }
}

// Opens a session on the real server for this client session, replaying the client's own handshake.
function ensureUpstreamSession(st, s) {
  if (s.upSid) return Promise.resolve();
  if (s.creating) return s.creating;
  s.creating = (async () => {
    await ensureServer(st);
    let init = s.init || lastInit || DEFAULT_INIT;
    // A server asks a roots-capable client for its folders over the standing stream and waits a
    // minute for the answer. Without that stream nobody can answer, so do not offer roots.
    if (!s.clientStream && init.capabilities?.roots) {
      const { roots, ...rest } = init.capabilities;
      init = { ...init, capabilities: rest };
    }
    const r = await upReq(st, { method: 'POST', headers: JSON_HEADERS, body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'gw-init', method: 'initialize', params: init })) });
    const buf = await readAll(r);
    const msg = parseRpc(r, buf, 'gw-init');
    if (r.statusCode !== 200 || !msg?.result) throw new Error(`The Playwright server for '${st.name}' refused the handshake (HTTP ${r.statusCode}): ${buf.toString('utf8').slice(0, 200)}`);
    s.upSid = r.headers['mcp-session-id'] || null;
    if (!pkgCache().init[init.protocolVersion]) { pkgCache().init[init.protocolVersion] = msg.result; saveCache(); }
    const n = await upReq(st, { method: 'POST', headers: { ...JSON_HEADERS, 'mcp-session-id': s.upSid }, body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })) });
    n.resume();
    await attachStream(st, s);   // in place before the first tool call, so server questions reach the client
  })().finally(() => { s.creating = null; });
  return s.creating;
}

// Feeds the real server's server-to-client stream into the stream the client holds open with us.
// Resolves once the server has accepted (or refused) the stream.
function attachStream(st, s) {
  if (!s.clientStream || s.upStream || !s.upSid) return Promise.resolve();
  return new Promise(resolve => {
    const r = http.request({ host: '127.0.0.1', port: st.upstreamPort, method: 'GET', path: '/mcp',
      headers: { host: `localhost:${st.upstreamPort}`, accept: 'text/event-stream', 'mcp-session-id': s.upSid } }, upRes => {
      resolve();
      if (upRes.statusCode !== 200) { upRes.resume(); if (s.upStream === r) s.upStream = null; return; }
      upRes.on('data', c => { try { s.clientStream?.write(c); } catch {} });
      upRes.on('close', () => { if (s.upStream === r) s.upStream = null; });
    });
    r.on('error', () => { if (s.upStream === r) s.upStream = null; resolve(); });
    r.end();
    s.upStream = r;
    setTimeout(resolve, 2000);
  });
}

// ---------- client sessions and the busy check ----------

function newSession(st, sid, init) {
  const s = { sid, profile: st.name, init, upSid: null, creating: null, clientStream: null, upStream: null, lastSeen: Date.now() };
  sessions.set(sid, s);
  return s;
}

// An unknown session id (for example after a gateway restart) is adopted instead of refused.
function getSession(st, sid) {
  let s = sessions.get(sid);
  if (!s || s.profile !== st.name) s = newSession(st, sid, null);
  s.lastSeen = Date.now();
  return s;
}

function leaseOf(st) {
  const l = st.lease;
  if (l && l.inflight === 0 && Date.now() - l.last > cfg.leaseIdleMs) {
    log(`[${st.name}] claim by ${short(l.sid)} expired after ${Math.round((Date.now() - l.last) / 1000)}s idle`);
    st.lease = null;
  }
  return st.lease;
}

function release(st, sid, why) {
  if (st.lease && st.lease.sid === sid) {
    log(`[${st.name}] released by ${short(sid)} (${why}) after ${st.lease.calls} calls`);
    st.lease = null;
  }
}

function busyText(st, l) {
  const idle = Math.round((Date.now() - l.last) / 1000);
  return `The '${st.name}' browser profile is busy. Another Claude session is using it ` +
    `(its last action was ${l.inflight ? 'still running' : idle + 's ago'}: ${l.lastTool}). ` +
    `Nothing was done in the browser. Do not retry in a tight loop. Either wait a minute and try once more, ` +
    `or stop and report that the profile is busy. The claim ends when that session closes its tab ` +
    `or after ${cfg.leaseIdleMs / 1000}s without a tool call.`;
}

async function status(st) {
  const l = leaseOf(st);
  const now = Date.now();
  const awake = await portOpen(st.upstreamPort);
  return {
    profile: st.name,
    busy: !!l,
    holder: l ? short(l.sid) : null,
    heldSeconds: l ? Math.round((now - l.since) / 1000) : null,
    idleSeconds: l ? Math.round((now - l.last) / 1000) : null,
    inFlight: l ? l.inflight : 0,
    lastTool: l ? l.lastTool : null,
    idleLimitSeconds: cfg.leaseIdleMs / 1000,
    server: awake ? 'awake' : 'asleep',
    serverIdleSeconds: awake ? Math.round((now - st.lastUse) / 1000) : null,
    serverIdleLimitSeconds: Math.round(cfg.serverIdleMs / 1000),
    upstreamPort: st.upstreamPort,
    sessions: [...sessions.values()].filter(s => s.profile === st.name).length,
  };
}

// ---------- request handling ----------

const readBody = req => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

const sendJson = (res, code, obj, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify(obj)); };

async function handle(st, req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/status') return sendJson(res, 200, await status(st));
  if (url.pathname !== '/mcp') return sendJson(res, 404, { error: 'Use /mcp (or /status).' });
  const sid = req.headers['mcp-session-id'];

  if (req.method === 'GET') {
    // The client's standing stream for server-to-client messages. We hold it; a server is attached when one is awake.
    const s = getSession(st, sid || 'no-session');
    s.clientStream?.end();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
    res.write(': connected\n\n');
    s.clientStream = res;
    res.on('close', () => {
      if (s.clientStream !== res) return;
      s.clientStream = null; s.upStream?.destroy(); s.upStream = null;
      // A client that drops its stream and does not come back within 10 seconds has gone away
      // (the Claude session ended). Free the profile instead of waiting out the idle limit.
      setTimeout(() => { if (!s.clientStream) release(st, s.sid, 'client disconnected'); }, 10_000);
    });
    log(`[${st.name}] ${short(s.sid)} opened its stream`);
    attachStream(st, s);
    return;
  }

  if (req.method === 'DELETE') {
    const s = sessions.get(sid);
    if (s) {
      if (s.upSid) upReq(st, { method: 'DELETE', headers: { 'mcp-session-id': s.upSid } }).then(r => r.resume(), () => {});
      s.clientStream?.end();
      s.upStream?.destroy();
      sessions.delete(sid);
    }
    release(st, sid, 'session ended');
    res.writeHead(200);
    return res.end();
  }

  if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST, DELETE' }); return res.end(); }

  const body = await readBody(req);
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const batch = Array.isArray(parsed);
  const msgs = batch ? parsed : [parsed];

  // Handshake: answered from the saved copy when there is one, so no server has to wake up.
  const initMsg = msgs.find(m => m?.method === 'initialize');
  if (initMsg) {
    const s = newSession(st, crypto.randomUUID(), initMsg.params);
    lastInit = initMsg.params;
    const version = initMsg.params?.protocolVersion;
    if (!pkgCache().init[version]) await ensureUpstreamSession(st, s);
    return sendJson(res, 200, { jsonrpc: '2.0', id: initMsg.id, result: pkgCache().init[version] }, { 'mcp-session-id': s.sid });
  }

  // A request with no session that is not a handshake (newer clients probe with server/discover
  // first). The real server (0.0.83) refuses these with exactly this answer, and the client then
  // falls back to the handshake. Answering here keeps the probe from waking a server.
  if (!sid) return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Server not initialized' }, id: null });

  const s = getSession(st, sid);

  // Messages we can answer without a server while this session has none.
  if (!s.upSid) {
    const local = m => {
      if (!m || typeof m !== 'object') return { drop: true };
      if (!('method' in m)) return { drop: true };                          // a reply to a server request that no longer exists
      if (m.id === undefined) return { drop: true };                        // notification (initialized, cancelled, ...)
      if (m.method === 'ping') return { reply: {} };
      if (CACHEABLE.has(m.method) && !m.params?.cursor && pkgCache().lists[m.method]) return { reply: pkgCache().lists[m.method] };
      return null;
    };
    const plans = msgs.map(local);
    if (plans.every(Boolean)) {
      const replies = msgs.map((m, i) => plans[i].reply ? { jsonrpc: '2.0', id: m.id, result: plans[i].reply } : null).filter(Boolean);
      if (!replies.length) { res.writeHead(202); return res.end(); }
      return sendJson(res, 200, batch ? replies : replies[0]);
    }
  }

  if (!s.upSid) log(`[${st.name}] ${short(s.sid)} needs the server for: ${msgs.map(m => m?.method || 'reply').join(',')}`);

  // Busy check.
  const calls = msgs.filter(m => m?.method === 'tools/call');
  let mine = null;
  if (calls.length) {
    const l = leaseOf(st);
    if (l && l.sid !== s.sid) {
      log(`[${st.name}] blocked ${short(s.sid)} (${calls.map(c => c.params?.name).join(',')}); held by ${short(l.sid)}`);
      const replies = calls.map(c => ({ jsonrpc: '2.0', id: c.id, result: { content: [{ type: 'text', text: busyText(st, l) }], isError: true } }));
      return sendJson(res, 200, batch ? replies : replies[0]);
    }
    if (!l) {
      st.lease = { sid: s.sid, since: Date.now(), last: Date.now(), inflight: 0, calls: 0, lastTool: '' };
      log(`[${st.name}] claimed by ${short(s.sid)}`);
    }
    mine = st.lease;
    mine.inflight++;
    mine.calls += calls.length;
    mine.last = Date.now();
    mine.lastTool = calls[calls.length - 1].params?.name || '?';
  }
  const closesTab = calls.some(c => c.params?.name === 'browser_close' ||
    (c.params?.name === 'browser_tabs' && c.params?.arguments?.action === 'close'));

  st.inflight++;
  st.lastUse = Date.now();
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    st.inflight = Math.max(0, st.inflight - 1);
    st.lastUse = Date.now();
    if (mine) {
      mine.inflight = Math.max(0, mine.inflight - 1);
      mine.last = Date.now();
      if (closesTab && mine.inflight === 0) release(st, s.sid, 'closed its tab');
    }
  };

  const cacheMethod = !batch && CACHEABLE.has(parsed.method) && !parsed.params?.cursor ? parsed.method : null;
  const firstId = msgs.find(m => m?.id !== undefined)?.id ?? null;

  try {
    let upRes = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      await ensureUpstreamSession(st, s);
      try {
        upRes = await upReq(st, { method: 'POST', headers: { ...req.headers, 'mcp-session-id': s.upSid }, body });
      } catch (e) {
        if (attempt) throw e;
        s.upSid = null;            // the server went away; start it again and retry once
        continue;
      }
      if (upRes.statusCode === 404 && attempt === 0) {   // the server restarted and forgot our session
        upRes.resume();
        s.upSid = null; s.upStream?.destroy(); s.upStream = null;
        upRes = null;
        continue;
      }
      break;
    }
    const headers = { ...upRes.headers };
    delete headers['mcp-session-id'];
    if (cacheMethod) {
      const buf = await readAll(upRes);
      const msg = parseRpc(upRes, buf, parsed.id);
      if (upRes.statusCode === 200 && msg?.result && !msg.result.nextCursor) { pkgCache().lists[cacheMethod] = msg.result; saveCache(); }
      delete headers['transfer-encoding'];
      headers['content-length'] = String(buf.length);
      res.writeHead(upRes.statusCode, headers);
      res.end(buf);
      return done();
    }
    res.writeHead(upRes.statusCode, headers);
    upRes.pipe(res);
    upRes.on('close', done);
    res.on('close', () => { if (!finished) upRes.destroy(); done(); });
  } catch (e) {
    done();
    log(`[${st.name}] ${short(s.sid)} failed: ${e.message}`);
    if (res.headersSent) return res.destroy();
    const message = `The shared Playwright server for '${st.name}' could not be reached: ${e.message}`;
    sendJson(res, 502, { jsonrpc: '2.0', id: firstId, error: { code: -32000, message } });
  }
}

// ---------- housekeeping ----------

function sync() {
  let map;
  try { map = JSON.parse(fs.readFileSync(mapPath, 'utf8')); }
  catch (e) { return log(`cannot read ${mapPath}: ${e.message}`); }
  const pubOff = Number(map.mcpPortOffset ?? 100);
  const intOff = Number(map.mcpInternalOffset ?? 200);
  cfg.leaseIdleMs = Number(map.leaseIdleSeconds ?? 180) * 1000;
  cfg.serverIdleMs = Number(map.serverIdleMinutes ?? 30) * 60_000;
  const root = path.resolve(String(map.profilesRoot || '~/.pw-gateway').replace(/^~/, os.homedir()));
  const pkg = String(map.mcpPackage || '@playwright/mcp');
  if (root !== cfg.root || pkg !== cfg.pkg) {
    cfg.root = root; cfg.pkg = pkg;
    cfg.cli = path.join(root, '_mcp', 'node_modules', ...pkg.replace(/@[^@/]+$/, '').split('/'), 'cli.js');
    fs.mkdirSync(path.join(root, '_mcp'), { recursive: true });
    loadCache();
  }

  const wanted = new Map(map.profiles.map(p => [p.name, { cdpPort: p.port, publicPort: p.port + pubOff, upstreamPort: p.port + intOff }]));
  for (const [name, st] of profiles) {
    const w = wanted.get(name);
    if (!w || w.publicPort !== st.publicPort || w.upstreamPort !== st.upstreamPort) {
      st.listener?.close(); profiles.delete(name); log(`[${name}] stopped listening on ${st.publicPort}`);
    }
  }
  for (const [name, w] of wanted) {
    if (profiles.has(name)) continue;
    const st = { name, ...w, lease: null, listener: null, child: null, starting: null, inflight: 0, lastUse: Date.now() };
    const listener = http.createServer((req, res) => handle(st, req, res).catch(e => {
      log(`[${name}] handler error: ${e.stack || e.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }));
    listener.on('error', e => {
      // Port still held (for example by an old direct server). Forget it; the next sync retries.
      log(`[${name}] cannot listen on ${w.publicPort}: ${e.code || e.message}`);
      if (profiles.get(name) === st) profiles.delete(name);
    });
    listener.listen(w.publicPort, '127.0.0.1', () => log(`[${name}] listening on ${w.publicPort}, server port ${w.upstreamPort}`));
    st.listener = listener;
    profiles.set(name, st);
  }
}

async function sweep() {
  const now = Date.now();
  for (const st of profiles.values()) {
    if (st.inflight || st.starting || leaseOf(st)) continue;
    if (now - st.lastUse < cfg.serverIdleMs) continue;
    if (st.child || fs.existsSync(pidFile(st))) await stopServer(st, `idle ${Math.round((now - st.lastUse) / 1000)}s`);
  }
  for (const [sid, s] of sessions) {
    if (s.clientStream) { try { s.clientStream.write(': ping\n\n'); } catch {} continue; }
    if (now - s.lastSeen > 24 * 3600_000) sessions.delete(sid);
  }
}

log(`pw-gateway starting, map ${mapPath}`);
sync();
setInterval(sync, 10_000);
const sweepEvery = () => Math.max(1000, Math.min(25_000, cfg.serverIdleMs / 2));
(async function loop() { for (;;) { await sleep(sweepEvery()); try { await sweep(); } catch (e) { log(`sweep error: ${e.message}`); } } })();
