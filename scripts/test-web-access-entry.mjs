import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const dir = mkdtempSync(path.join(os.tmpdir(), 'criu-hub-entry-'));
const socket = net.createServer();
socket.listen(0, '127.0.0.1');
await new Promise(resolve => socket.once('listening', resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32).toString('hex');
const env = { ...process.env, PORT: String(port), HUB_STATE_FILE: path.join(dir, 'hub.json'), WORDPRESS_BOOTSTRAP_SITES_FILE: '', NOTION_CONNECTIONS_JSON: '[]', MCP_AUTH_MODE: 'bearer', MCP_API_KEY: key, ADMIN_API_KEY: key, ADMIN_SESSION_SECRET: randomBytes(32).toString('hex'), CRIU_WEB_ACCESS_PUBLIC_URL: origin, MCP_ALLOWED_HOSTS: '127.0.0.1,localhost', CRIU_COMMERCIAL_TELEGRAM_TOKEN: '', CRIU_COMMERCIAL_WEBHOOK_SECRET: '', CRIU_COMMERCIAL_OPENAI_KEY: '' };
const child = spawn(process.execPath, ['dist/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let log = ''; child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
try {
  let ready = false;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(origin + '/health')).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready, 'Hub starts with the new module: ' + log);
  assert.equal((await fetch(origin + '/mcp')).status, 401, 'internal MCP retains its bearer auth');
  const smoke = spawn(process.execPath, ['scripts/smoke-http.mjs'], { env: { ...env, MCP_HUB_URL: origin, MCP_HUB_TOKEN: key }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let result = ''; smoke.stdout.on('data', data => { result += data; });
  const exit = await new Promise(resolve => smoke.once('exit', resolve)); assert.equal(exit, 0);
  const summary = JSON.parse(result); assert.ok(summary.health_ok && summary.tool_count > 20);
  assert.equal((await fetch(origin + '/web-access/mcp')).status, 401);
  const metadata = await (await fetch(origin + '/.well-known/oauth-protected-resource/web-access/mcp')).json(); assert.equal(metadata.resource, origin + '/web-access/mcp');
  const login = await fetch(origin + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: key }) });
  assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0];
  const packages = await (await fetch(origin + '/api/admin/plugins', { headers: { cookie } })).json();
  assert.ok(packages.ok && packages.plugins.some(item => item.id === 'web-access'));
  const archive = await fetch(origin + '/api/admin/plugins/web-access/download', { headers: { cookie } });
  assert.equal(archive.status, 200); assert.match(archive.headers.get('content-type'), /zip/);
  const sha = createHash('sha256').update(Buffer.from(await archive.arrayBuffer())).digest('hex').toUpperCase();
  assert.equal(sha, '724BC56C9DDDFB655464B535810DC366930697A1397F9AECC8DFCA2539D725B4');
  const html = await (await fetch(origin + '/admin', { headers: { cookie } })).text(); assert.ok(html.includes('/admin/web-access'));
  assert.equal((await fetch(origin + '/admin/web-access', { headers: { cookie } })).status, 200);
  console.log(`PASS: real entrypoint, ${summary.tool_count} legacy tools, original auth, customer OAuth discovery, admin navigation and checksum-verified WordPress ZIP download.`);
} finally {
  if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
  assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
  rmSync(dir, { recursive: true, force: true });
}
