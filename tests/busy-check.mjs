// Busy-check test through the gateway.
// Usage: node tests/busy-check.mjs <public port> [leaseIdleSeconds]
// Two clients use one profile. The second must be refused until the first closes its tab.
// Pass the idle limit as the second argument to test expiry instead (set it low in profiles.json first).
const port = process.argv[2];
const expiry = Number(process.argv[3] || 0);
const base = `http://localhost:${port}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function rpc(s, method, params, note = false) {
  const body = { jsonrpc: '2.0', method, params };
  if (!note) body.id = ++s.id;
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (s.sid) headers['mcp-session-id'] = s.sid;
  const res = await fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
  const sid = res.headers.get('mcp-session-id'); if (sid) s.sid = sid;
  const text = await res.text();
  if (note) return null;
  if (!res.ok) throw new Error(`${method} HTTP ${res.status} ${text.slice(0, 200)}`);
  const data = (res.headers.get('content-type') || '').includes('event-stream')
    ? text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5))).find(m => m.id === body.id)
    : JSON.parse(text);
  if (data.error) throw new Error(JSON.stringify(data.error));
  return data.result;
}
async function open() {
  const s = { id: 0, sid: null };
  await rpc(s, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'busy-test', version: '0' } });
  await rpc(s, 'notifications/initialized', {}, true);
  return s;
}
const call = async (s, name, args) => {
  const r = await rpc(s, 'tools/call', { name, arguments: args });
  const t = (r.content || []).map(c => c.text || '').join(' ').replace(/\s+/g, ' ');
  return { blocked: !!r.isError && t.includes('is busy'), isError: !!r.isError, text: t };
};
const status = async () => { const s = await (await fetch(base + '/status')).json(); return `busy=${s.busy} holder=${s.holder} lastTool=${s.lastTool}`; };
const show = (label, r) => console.log(label, r.blocked ? 'BLOCKED' : r.isError ? 'TOOL ERROR' : 'ok', '|', r.text.slice(0, 110));
let pass = true;
const expect = (label, got, want) => { const ok = got === want; if (!ok) pass = false; console.log(`   ${ok ? 'PASS' : 'FAIL'}: ${label}`); };

const [a, b] = await Promise.all([open(), open()]);
console.log('start:', await status());
const tools = await rpc(b, 'tools/list', {});
expect('B can list tools while nobody holds the profile', tools.tools.length > 0, true);

let r = await call(a, 'browser_tabs', { action: 'new', url: 'about:blank#busy-A' }); show('A opens a tab:', r);
expect('A is allowed', r.blocked, false);
console.log('      ', await status());

r = await call(b, 'browser_tabs', { action: 'new', url: 'about:blank#busy-B' }); show('B tries to open a tab:', r);
expect('B is blocked while A holds the profile', r.blocked, true);
r = await call(a, 'browser_tabs', { action: 'list' }); show('A lists tabs:', r);
expect('B opened nothing in the browser', r.text.includes('busy-B'), false);

if (expiry) {
  console.log(`waiting ${expiry + 2}s for A's claim to expire...`);
  await sleep((expiry + 2) * 1000);
  console.log('      ', await status());
  r = await call(b, 'browser_tabs', { action: 'list' }); show('B lists tabs after expiry:', r);
  expect('B is allowed after the idle limit', r.blocked, false);
  r = await call(a, 'browser_tabs', { action: 'list' }); show('A tries again:', r);
  expect('A is now the one blocked', r.blocked, true);
  // B hands it back by closing A's leftover test tab (the only pilot tab), which also releases B's claim.
  const l = (await call(b, 'browser_tabs', { action: 'list' })).text;
  const m = l.match(/- (\d+): (?:\(current\) )?\[[^\]]*\]\(about:blank#busy-A\)/);
  if (m) { r = await call(b, 'browser_tabs', { action: 'close', index: Number(m[1]) }); show('B closes the leftover test tab:', r); }
} else {
  const l = r.text;
  const m = l.match(/- (\d+): (?:\(current\) )?\[[^\]]*\]\(about:blank#busy-A\)/);
  r = await call(a, 'browser_tabs', { action: 'close', index: Number(m[1]) }); show('A closes its own tab:', r);
  console.log('      ', await status());
  r = await call(b, 'browser_tabs', { action: 'list' }); show('B lists tabs:', r);
  expect('B is allowed once A closed its tab', r.blocked, false);
  // B only listed; end B's MCP session to release its claim.
  await fetch(base + '/mcp', { method: 'DELETE', headers: { 'mcp-session-id': b.sid } });
}
await sleep(300);
const end = await status();
console.log('end:', end);
expect('profile is free at the end', end.startsWith('busy=false'), true);
const fin = await open();
r = await call(fin, 'browser_tabs', { action: 'list' }); show('tabs left:', r);
expect('no test tabs left behind', /busy-[AB]/.test(r.text), false);
await fetch(base + '/mcp', { method: 'DELETE', headers: { 'mcp-session-id': fin.sid } });
console.log(pass ? 'ALL PASS' : 'SOME FAILED');
