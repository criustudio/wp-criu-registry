// Adds one site-scoped connection and completes the service's OAuth flow as
// the already authenticated WordPress administrator. No secrets are printed.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const origin = 'https://mcp.criu.com.co';
const name = 'criu_trip_solutions';
const configFile = path.join(os.homedir(), '.codex', 'config.toml');
let config = readFileSync(configFile, 'utf8');
let section = '', authorization;
for (const line of config.split(/\r?\n/)) {
  const heading = line.match(/^\[(.+)\]$/); if (heading) section = heading[1];
  const match = section === 'mcp_servers.criu_hub.http_headers' && line.match(/^authorization\s*=\s*(".*")\s*$/);
  if (match) authorization = JSON.parse(match[1]);
}
assert.ok(authorization?.startsWith('Bearer '));
const admin = new Client({ name: 'criu-trip-codex-setup', version: '0.1.0' });
await admin.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: { authorization } } }));
try {
  const ticketResult = await admin.callTool({ name: 'rest_proxy', arguments: { site: 'tripsolutions', route: '/criu-web-access/v1/connection/ticket', method: 'POST', body_json: '{}' } });
  assert.ok(!ticketResult.isError);
  const ticketEnvelope = JSON.parse(ticketResult.content.find(item => item.type === 'text' && item.text.startsWith('{')).text);
  assert.equal(ticketEnvelope.data.status, 200, 'Trip Solutions access is enabled');
  const ticket = ticketEnvelope.data.data.code; assert.ok(ticket);
  const heading = `[mcp_servers.${name}]`;
  if (!config.includes(heading)) {
    const backupDir = path.join(os.homedir(), '.codex', 'private-backups', 'acceso-criu-20261211');
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(configFile, path.join(backupDir, `config-before-${Date.now()}.toml`));
    config += `\n${heading}\nurl = "${origin}/web-access/mcp"\n`;
    writeFileSync(configFile, config);
  }
  const codex = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-Command codex).Source'], { encoding: 'utf8', windowsHide: true }).trim();
  const child = spawn(codex, ['mcp', 'login', '--no-browser', '--oauth-client-registration', 'dcr', name], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let log = '', handling = false, authError;
  const done = new Promise(resolve => child.once('exit', resolve));
  const timeout = setTimeout(() => { authError = new Error('Codex OAuth exceeded its setup time limit.'); child.kill(); }, 60000);
  async function acceptOutput(data) {
    log += data.toString();
    const match = log.match(/https:\/\/mcp\.criu\.com\.co\/authorize\?[^\s\u001b]+/);
    if (!match || handling) return;
    handling = true;
    try {
      const consent = await fetch(match[0], { redirect: 'manual' }); assert.equal(consent.status, 200);
      const cookie = consent.headers.get('set-cookie').split(';')[0];
      const flow = (await consent.text()).match(/name="flow" value="([^"]+)"/)[1];
      const response = await fetch(origin + '/web-access/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams({ flow, code: ticket }), redirect: 'manual' });
      assert.equal(response.status, 302);
      const callback = new URL(response.headers.get('location'));
      assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname), 'Expected Codex local callback');
      child.stdin.write(callback.href + '\n');
    } catch (error) { authError = new Error('Codex authorization could not complete: ' + error.message); child.kill(); }
  }
  child.stdout.on('data', acceptOutput); child.stderr.on('data', acceptOutput);
  const exit = await done; clearTimeout(timeout);
  if (authError) throw authError;
  assert.equal(exit, 0, 'Codex OAuth login completed');
  assert.ok(handling, 'Codex used the authorization flow');
  const servers = JSON.parse(execFileSync(codex, ['mcp', 'list', '--json'], { encoding: 'utf8', windowsHide: true }));
  const server = servers.find(item => item.name === name); assert.ok(server);
  console.log(JSON.stringify({ name, enabled: server.enabled, auth_status: server.auth_status, oauth_login_completed: true, approval: 'pending', message: 'Criu debe revisar y habilitar esta nueva conexión en su panel.', mcp_url: origin + '/web-access/mcp' }));
} finally { await admin.close().catch(() => {}); }
