import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { registerWebAccessRoutes } from '../dist/web-access/routes.js';
import { loadConfig } from '../dist/config.js';
import { createAdminSessionValue } from '../dist/lib/auth.js';
import { publicAddress, normalizeSiteUrl } from '../dist/web-access/network.js';
import { WebAccessStore } from '../dist/web-access/store.js';
import { OperationProtocol } from '../dist/web-access/protocol.js';
import { WordPressRequestError } from '../dist/web-access/network.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'criu-web-access-test-'));
const config = loadConfig({ HUB_STATE_FILE: path.join(dir, 'hub.json'), ADMIN_SESSION_SECRET: randomBytes(32).toString('hex'), NOTION_CONNECTIONS_JSON: '[]' });
const secrets = new Map();
const calls = [];
let nextError;
const app = express();
app.use(express.json({ limit: '2mb' }));
const listener = app.listen(0, '127.0.0.1');
await new Promise(resolve => listener.once('listening', resolve));
const origin = `http://127.0.0.1:${listener.address().port}`;
const { store } = registerWebAccessRoutes(app, config, {
  origin,
  protocol: new OperationProtocol(config.stateFile, { intervalMs: 0 }),
  request: async (url, method, body, headers) => {
    if (url.pathname.endsWith('/challenge')) return { proof: createHmac('sha256', secrets.get(url.origin)).update(url.searchParams.get('nonce')).digest('hex') };
    const parsed = JSON.parse(body);
    const expected = createHmac('sha256', secrets.get(url.origin)).update(`${headers['X-Criu-Time']}.${headers['X-Criu-Nonce']}.${body}`).digest('hex');
    assert.equal(headers['X-Criu-Signature'], expected);
    calls.push({ url: url.href, parsed });
    if (nextError) { const error = nextError; nextError = undefined; throw error; }
    return { site: url.origin, operation: parsed.operation, result: 'ok' };
  },
});
const adminCookie = `mcp_hub_admin=${createAdminSessionValue(config.adminSessionSecret)}`;
const csrfFrom = html => html.match(/name="csrf" value="([^"]+)"/)[1];
const json = (route, body, headers = {}) => fetch(origin + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const form = (route, body, cookie = adminCookie) => fetch(origin + route, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams(body), redirect: 'manual' });
const hash = value => createHash('sha256').update(value).digest('base64url');
function signed(route, site, body = {}) {
  const time = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
  return { 'X-Criu-Site': site.id, 'X-Criu-Time': time, 'X-Criu-Nonce': nonce, 'X-Criu-Signature': createHmac('sha256', site.secret).update(`${time}.${nonce}.${route}.${JSON.stringify(body)}`).digest('hex') };
}
async function activate(site, scopes = ['content.read', 'pages.write', 'products.write', 'media.write']) {
  const html = await (await fetch(origin + '/admin/web-access', { headers: { cookie: adminCookie } })).text();
  const body = new URLSearchParams({ csrf: csrfFrom(html), site_id: site.id, action: 'activate' });
  scopes.forEach(scope => body.append('scopes', scope));
  assert.equal((await form('/admin/web-access/site', body)).status, 303);
}
async function client(name) {
  const response = await json('/register', { client_name: name, redirect_uris: ['http://127.0.0.1:7777/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  assert.equal(response.status, 201);
  return response.json();
}
async function authorize(site, clientInfo, code) {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ client_id: clientInfo.client_id, response_type: 'code', redirect_uri: clientInfo.redirect_uris[0], code_challenge: hash(verifier), code_challenge_method: 'S256', resource: origin + '/web-access/mcp', state: 'test-state' });
  const response = await fetch(origin + '/authorize?' + query, { redirect: 'manual' });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get('content-security-policy').includes("form-action 'self' http://127.0.0.1:7777;"), 'browser may return only to the registered client origin after the form POST');
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const flow = (await response.text()).match(/name="flow" value="([^"]+)"/)[1];
  assert.equal((await form('/web-access/login', { flow, code }, '')).status, 400, 'login binds consent to browser cookie');
  const login = await form('/web-access/login', { flow, code }, cookie);
  assert.equal(login.status, 302);
  const result = new URL(login.headers.get('location'));
  assert.equal(result.searchParams.get('state'), 'test-state');
  assert.equal((await form('/web-access/login', { flow, code }, cookie)).status, 400, 'ticket and login flow are single-use');
  return { verifier, code: result.searchParams.get('code'), client: clientInfo };
}
async function exchange(auth, changes = {}) {
  return form('/token', { grant_type: 'authorization_code', code: auth.code, code_verifier: auth.verifier, client_id: auth.client.client_id, redirect_uri: auth.client.redirect_uris[0], resource: origin + '/web-access/mcp', ...changes }, '');
}
async function rpc(token, method, params) {
  const response = await json('/web-access/mcp', { jsonrpc: '2.0', id: randomUUID(), method, ...(params ? { params } : {}) }, { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' });
  if (!response.ok) return { status: response.status, data: await response.text() };
  const text = await response.text();
  const data = text.startsWith('event:') ? JSON.parse(text.split('\n').find(line => line.startsWith('data:')).slice(5)) : JSON.parse(text);
  return { status: response.status, data };
}
async function accessStatus(token) {
  const response = await rpc(token, 'tools/call', { name: 'web_access_status', arguments: {} });
  assert.equal(response.status, 200); return JSON.parse(response.data.result.content[0].text);
}
async function review(grantId, action = 'approve', scopes = ['content.read', 'pages.write', 'products.write', 'media.write']) {
  const html = await (await fetch(origin + '/admin/web-access', { headers: { cookie: adminCookie } })).text();
  const body = new URLSearchParams({ csrf: csrfFrom(html), grant_id: grantId, action });
  scopes.forEach(scope => body.append('scopes', scope));
  return form('/admin/web-access/review', body);
}
try {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.1.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::']) assert.equal(publicAddress(address), false, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(publicAddress(address), true, address);
  assert.throws(() => normalizeSiteUrl('http://example.org'));
  assert.equal(normalizeSiteUrl('https://example.org/wordpress/'), 'https://example.org/wordpress');
  assert.equal((await fetch(origin + '/admin/web-access')).status, 401);
  assert.equal((await json('/web-access/mcp', {})).status, 401);
  const metadata = await (await fetch(origin + '/.well-known/oauth-protected-resource/web-access/mcp')).json();
  assert.equal(metadata.resource, origin + '/web-access/mcp');
  const sites = [];
  for (const label of ['site-a', 'site-b']) {
    const url = `https://${label}.example.org`, secret = randomBytes(32).toString('hex'); secrets.set(url, secret);
    const response = await json('/web-access/v1/register', { site_url: url, label, secret });
    assert.equal(response.status, 200);
    const data = await response.json(); assert.equal(data.status, 'pending');
    assert.ok(!JSON.stringify(data).includes(secret));
    const site = store.data.sites.find(item => item.id === data.site_id); sites.push(site);
    assert.equal((await json('/web-access/v1/ticket', {}, signed('/web-access/v1/ticket', site))).status, 200, 'pending sites can finish linking before the final admin decision');
  }
  const [siteA, siteB] = sites;
  assert.equal((await form('/admin/web-access/site', { site_id: siteA.id, action: 'activate' })).status, 403, 'admin change requires CSRF');
  await activate(siteB, ['content.read']);
  const headers = signed('/web-access/v1/status', siteA);
  assert.equal((await json('/web-access/v1/status', {}, headers)).status, 200);
  assert.equal((await json('/web-access/v1/status', {}, headers)).status, 401, 'plugin signature cannot be replayed');
  assert.equal((await json('/web-access/v1/status', {}, { ...signed('/web-access/v1/status', siteA), 'X-Criu-Site': siteB.id })).status, 401, 'signature is site-bound');
  const c1 = await client('Codex Test'), c2 = await client('ChatGPT Test');
  const ticket = async site => (await (await json('/web-access/v1/ticket', {}, signed('/web-access/v1/ticket', site))).json()).code;
  const expiringQuery = new URLSearchParams({client_id:c2.client_id,response_type:'code',redirect_uri:c2.redirect_uris[0],code_challenge:hash(randomBytes(32).toString('base64url')),code_challenge_method:'S256',resource:origin+'/web-access/mcp'});
  const expiringResponse = await fetch(origin+'/authorize?'+expiringQuery);
  const expiringFlow = (await expiringResponse.text()).match(/name="flow" value="([^"]+)"/)[1];
  const expiringCookie = expiringResponse.headers.get('set-cookie').split(';')[0];
  store.data.flows.find(item=>item.id===expiringFlow).expiresAt=0;
  const stillValidTicket = await ticket(siteA);
  const expiredWindow = await form('/web-access/login',{flow:expiringFlow,code:stillValidTicket},expiringCookie);
  assert.equal(expiredWindow.status,400);
  assert.match(await expiredWindow.text(),/ventana de vinculación venció.*Conectar de nuevo/);
  assert.ok(store.data.tickets.some(item=>item.hash===createHash('sha256').update(stillValidTicket).digest('hex')), 'an expired browser flow does not consume a fresh WordPress ticket');
  const adminPolicy = (await fetch(origin+'/admin/web-access',{headers:{cookie:adminCookie}})).headers.get('content-security-policy');
  assert.ok(adminPolicy.includes("form-action 'self';"), 'admin forms remain self-only');
  const a = await authorize(siteA, c1, await ticket(siteA));
  assert.equal((await exchange(a, { code_verifier: randomBytes(32).toString('base64url') })).status, 400, 'wrong PKCE denied');
  assert.equal((await exchange(a, { client_id: c2.client_id })).status, 400, 'authorization code cannot be exchanged by another client');
  assert.equal((await exchange(a, { resource: origin + '/mcp' })).status, 400, 'token audience cannot be changed to internal hub');
  const tokenResponse = await exchange(a); assert.equal(tokenResponse.status, 200);
  let tokensA = await tokenResponse.json();
  assert.equal((await exchange(a)).status, 400, 'authorization code cannot be reused');
  const initialized = await rpc(tokensA.access_token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(initialized.status, 200); assert.equal(initialized.data.result.serverInfo.name, 'tailorpress');
  const list = await rpc(tokensA.access_token, 'tools/list');
  assert.equal(list.data.result.tools.length, 12);
  assert.ok(list.data.result.tools.every(tool => tool.name.startsWith('web_')));
  assert.ok(!list.data.result.tools.some(tool => /raw|rest_proxy|file|notion|cpanel|delete/.test(tool.name)));
  const pending = await accessStatus(tokensA.access_token);
  assert.equal(pending.status, 'pending'); assert.equal(pending.enabled, false); assert.equal(siteA.status, 'pending');
  assert.equal(store.data.grants.find(item => item.id === pending.request_id).active, false, 'a rollback to the previous server cannot enable a pending connection');
  const callsBeforeApproval = calls.length;
  for (const [name, args] of [['web_get_content', { id: 7 }], ['web_update_content', { id: 7, expected_version: 'a'.repeat(64), changes: { title: 'blocked' } }]]) {
    const blocked = await rpc(tokensA.access_token, 'tools/call', { name, arguments: args });
    assert.equal(blocked.data.result.isError, true); assert.match(blocked.data.result.content[0].text, /pendiente de aprobación/);
  }
  assert.equal(calls.length, callsBeforeApproval, 'no WordPress request before approval, including read requests');
  assert.equal((await form('/admin/web-access/review', { grant_id: pending.request_id, action: 'approve' }, '')).status, 401);
  assert.equal((await form('/admin/web-access/review', { grant_id: pending.request_id, action: 'approve' })).status, 403);
  const pendingRefresh = await form('/token', { grant_type: 'refresh_token', client_id: c1.client_id, refresh_token: tokensA.refresh_token, resource: origin + '/web-access/mcp' }, '');
  assert.equal(pendingRefresh.status, 200); tokensA = await pendingRefresh.json();
  assert.equal((await accessStatus(tokensA.access_token)).status, 'pending', 'refresh never approves a pending connection');
  assert.equal((await review(pending.request_id)).status, 303);
  assert.equal(siteA.status, 'active');
  assert.equal((await accessStatus(tokensA.access_token)).enabled, true, 'the same authenticated connection becomes usable after approval');
  const get = await rpc(tokensA.access_token, 'tools/call', { name: 'web_get_content', arguments: { id: 7, site_id: siteB.id, url: siteB.url } });
  assert.equal(get.data.result.isError, undefined);
  assert.equal(calls.at(-1).url, siteA.url + '/wp-json/criu-web-access/v1/operate', 'client input cannot select another website');
  assert.equal(calls.at(-1).parsed.args.site_id, undefined);
  const png = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZl8AAAAASUVORK5CYII=', 'base64'), Buffer.alloc(150000)]).toString('base64');
  const imageArgs = { filename: 'test.png', mime_type: 'image/png', data_base64: png };
  const image = await rpc(tokensA.access_token, 'tools/call', { name: 'web_upload_image', arguments: imageArgs });
  assert.equal(image.status, 200, 'MCP supports image requests larger than default Express 100 KB');
  assert.equal(image.data.result.isError, undefined);
  const afterImage = calls.length;
  const repeatedImage = await rpc(tokensA.access_token, 'tools/call', { name: 'web_upload_image', arguments: { ...imageArgs, filename: 'renamed.png' } });
  assert.equal(JSON.parse(repeatedImage.data.result.content[0].text)._tailorpress.reused, true);
  assert.equal(calls.length, afterImage, 'same image bytes are not uploaded again under a different name');
  const invalidImage = await rpc(tokensA.access_token, 'tools/call', { name: 'web_upload_image', arguments: { ...imageArgs, data_base64: 'A'.repeat(200000) } });
  assert.equal(invalidImage.data.result.isError, true); assert.equal(calls.length, afterImage, 'invalid image never reaches WordPress');
  const emptyChange = await rpc(tokensA.access_token, 'tools/call', { name: 'web_update_content', arguments: { id: 7, expected_version: 'a'.repeat(64), changes: {} } });
  assert.equal(emptyChange.data.result.isError, true); assert.equal(calls.length, afterImage, 'empty changes never reach WordPress');
  nextError = new WordPressRequestError('rate limited', 429, 3600000);
  const limited = await rpc(tokensA.access_token, 'tools/call', { name: 'web_search_media', arguments: { query: '' } });
  assert.equal(JSON.parse(limited.data.result.content[0].text).code, 'hosting_cooldown');
  const afterLimit = calls.length;
  const statusDuringPause = await accessStatus(tokensA.access_token);
  assert.equal(statusDuringPause.processing.state, 'paused');
  assert.ok(statusDuringPause.processing.retry_after_seconds >= 3590);
  const paused = await rpc(tokensA.access_token, 'tools/call', { name: 'web_get_product', arguments: { id: 7 } });
  assert.equal(JSON.parse(paused.data.result.content[0].text).sent_to_wordpress, false);
  assert.equal(calls.length, afterLimit, 'pause stops other tools from reaching WordPress while status remains available');
  const narrowedAuth = await authorize(siteA, c1, await ticket(siteA));
  const narrowedTokens = await (await exchange(narrowedAuth)).json();
  const narrowedStatus = await accessStatus(narrowedTokens.access_token);
  await review(narrowedStatus.request_id, 'approve', ['content.read']);
  const narrowedRefresh = await form('/token', { grant_type: 'refresh_token', client_id: c1.client_id, refresh_token: narrowedTokens.refresh_token, scope: 'content.read pages.write products.write media.write' }, '');
  assert.equal(narrowedRefresh.status, 200, 'approval with fewer permissions does not force reconnection during renewal');
  const renewedNarrowed = await narrowedRefresh.json();
  assert.equal(renewedNarrowed.scope, 'content.read', 'renewal never restores permissions discarded by the administrator');
  const rejectedAuth = await authorize(siteA, c1, await ticket(siteA));
  const rejectedTokens = await (await exchange(rejectedAuth)).json();
  const toReject = await accessStatus(rejectedTokens.access_token);
  assert.equal(toReject.status, 'pending', 'a new connection on an approved website still needs final approval');
  assert.equal((await review(toReject.request_id, 'reject')).status, 303);
  assert.equal((await rpc(rejectedTokens.access_token, 'tools/list')).status, 401, 'rejection invalidates access tokens');
  assert.equal((await form('/token', { grant_type: 'refresh_token', client_id: c1.client_id, refresh_token: rejectedTokens.refresh_token }, '')).status, 400, 'rejected connections cannot renew');
  assert.equal((await review(toReject.request_id, 'approve')).status, 409, 'a rejected request cannot be resurrected');
  assert.equal((await accessStatus(tokensA.access_token)).enabled, true, 'rejecting a new link leaves the previous approved link intact');
  const b = await authorize(siteB, c2, await ticket(siteB));
  const tokensB = await (await exchange(b)).json();
  const listB = await rpc(tokensB.access_token, 'tools/list');
  assert.equal(listB.data.result.tools.length, 8);
  const pendingB = await accessStatus(tokensB.access_token);
  assert.equal((await review(pendingB.request_id, 'approve', ['content.read', 'pages.write', 'media.write'])).status, 303);
  assert.deepEqual((await accessStatus(tokensB.access_token)).scopes, ['content.read'], 'approval cannot exceed the consent or site policy');
  const before = calls.length;
  const forbidden = await rpc(tokensB.access_token, 'tools/call', { name: 'web_update_content', arguments: { id: 7, expected_version: 'a'.repeat(64), changes: { title: 'blocked' } } });
  assert.ok(forbidden.data.result?.isError || forbidden.data.error); assert.equal(calls.length, before);
  const waitingAuth = await authorize(siteA, c1, await ticket(siteA));
  const waitingTokens = await (await exchange(waitingAuth)).json();
  assert.equal((await accessStatus(waitingTokens.access_token)).status, 'pending');
  const refresh = await form('/token', { grant_type: 'refresh_token', client_id: c1.client_id, refresh_token: tokensA.refresh_token, resource: origin + '/web-access/mcp' }, '');
  assert.equal(refresh.status, 200); const refreshed = await refresh.json();
  assert.equal((await rpc(tokensA.access_token, 'tools/list')).status, 401, 'refresh rotates previous tokens');
  assert.equal((await form('/token', { grant_type: 'refresh_token', client_id: c1.client_id, refresh_token: tokensA.refresh_token }, '')).status, 400);
  const html = await (await fetch(origin + '/admin/web-access', { headers: { cookie: adminCookie } })).text();
  assert.ok(!html.includes(siteA.secret) && !html.includes(refreshed.access_token));
  await form('/admin/web-access/site', { csrf: csrfFrom(html), site_id: siteA.id, action: 'suspend' });
  assert.equal((await rpc(refreshed.access_token, 'tools/list')).status, 401, 'suspension immediately invalidates access');
  assert.equal((await rpc(waitingTokens.access_token, 'tools/list')).status, 401, 'suspension also invalidates pending authenticated connections');
  assert.equal((await rpc(tokensB.access_token, 'tools/list')).status, 200, 'other customer remains connected');
  await activate(siteA);
  assert.equal((await rpc(refreshed.access_token, 'tools/list')).status, 401, 'reactivation does not restore revoked sessions');
  const staleAuth = await authorize(siteA, c1, await ticket(siteA));
  const staleGrant = store.data.grants.find(item => item.clientId === c1.client_id && item.approval === 'pending');
  await review(staleGrant.id, 'reject');
  assert.equal((await exchange(staleAuth)).status, 400, 'rejection also blocks an authorization code not yet exchanged');
  const legacyDir = mkdtempSync(path.join(dir, 'legacy-'));
  const legacy = JSON.parse(JSON.stringify(store.data));
  for (const grant of legacy.grants) delete grant.approval;
  writeFileSync(path.join(legacyDir, 'web-access-state.json'), JSON.stringify(legacy));
  const migrated = new WebAccessStore(path.join(legacyDir, 'hub.json'));
  for (const grant of migrated.data.grants) assert.equal(grant.approval, grant.active ? 'approved' : 'revoked', 'preserve existing approved connections without enabling revoked ones');
  const persisted = readFileSync(store.file, 'utf8');
  for (const secret of [tokensA.access_token, tokensA.refresh_token, refreshed.access_token, refreshed.refresh_token]) assert.ok(!persisted.includes(secret), 'access and refresh secrets are stored as hashes');
  console.log('PASS: complete OAuth while pending, no WordPress access before final approval, approval without reconnection, rejection, scope limits, legacy migration, signatures/PKCE, site isolation, renewal and suspension.');
} finally {
  listener.closeAllConnections();
  await new Promise(resolve => listener.close(resolve));
  assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
  rmSync(dir, { recursive: true, force: true });
}
