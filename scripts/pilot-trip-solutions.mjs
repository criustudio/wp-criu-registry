// Explicitly scoped live pilot: only objects created by this run are edited/deleted.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const origin = 'https://mcp.criu.com.co';
const site = 'tripsolutions';
const elementorPage = Number(process.env.CRIU_PILOT_ELEMENTOR_PAGE_ID ?? 0);
const approvalOnly = process.env.CRIU_PILOT_APPROVAL_ONLY === '1';
const rejectOnly = process.env.CRIU_PILOT_REJECT_ONLY === '1';
const configFile = path.join(os.homedir(), '.codex', 'config.toml');
function configSection(name) {
  let section = ''; const values = {};
  for (const line of readFileSync(configFile, 'utf8').split(/\r?\n/)) {
    const heading = line.match(/^\[(.+)\]$/); if (heading) section = heading[1];
    const match = section === name && line.match(/^(\w+)\s*=\s*(".*")\s*$/);
    if (match) values[match[1]] = JSON.parse(match[2]);
  }
  return values;
}
const authorization = configSection('mcp_servers.criu_hub.http_headers').authorization;
assert.ok(authorization?.startsWith('Bearer '), 'Administrative MCP is configured locally');
const adminKey = readFileSync(process.env.CRIU_HUB_ADMIN_KEY_FILE ?? path.join(os.homedir(), '.codex', 'secrets', 'criu-hub-admin-key.txt'), 'utf8').trim();
const admin = new Client({ name: 'criu-trip-pilot-admin', version: '0.1.0' });
const customer = new Client({ name: 'criu-trip-pilot-customer', version: '0.1.0' });
const report = { date: '2026-12-11', site: 'https://tripsolutions.co/', checks: [], temporaryObjects: [], cleaned: [] };
const reportDir = process.env.CRIU_PILOT_REPORT_DIR ?? path.resolve("C:/Users/gioba/OneDrive/Documentos/Auto's/criu-web-access/reports");
mkdirSync(reportDir, { recursive: true });
const reportFile = path.join(reportDir, rejectOnly ? 'trip-solutions-rejection-pilot-2026-12-11.json' : approvalOnly ? 'trip-solutions-approval-pilot-2026-12-11.json' : elementorPage ? 'trip-solutions-elementor-pilot-2026-12-11.json' : 'trip-solutions-pilot-2026-12-11.json');
function saveReport() { writeFileSync(reportFile, JSON.stringify(report, null, 2)); }
function check(message) { report.checks.push(message); console.log('PASS:', message); saveReport(); }
function resultData(result) {
  if (result.isError) throw new Error(result.content?.find(item => item.type === 'text')?.text ?? 'MCP tool failed');
  const block = result.content.find(item => item.type === 'text' && item.text.trim().startsWith('{'));
  assert.ok(block, 'Structured MCP response'); return JSON.parse(block.text);
}
let lastWordPressCall = 0;
async function paceWordPress() {
  const delay = 11000 - (Date.now() - lastWordPressCall);
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  lastWordPressCall = Date.now();
}
async function wp(route, method = 'GET', body, params) {
  await paceWordPress();
  const result = resultData(await admin.callTool({ name: 'rest_proxy', arguments: { site, route, method, ...(body ? { body_json: JSON.stringify(body) } : {}), ...(params ? { params_json: JSON.stringify(params) } : {}) } }));
  const response = result.data;
  if (response.status >= 300) throw new Error(`WordPress ${response.status}: ${response.data?.message ?? 'request rejected'}`);
  return response.data;
}
async function tool(name, args = {}) { if (name !== 'web_access_status') await paceWordPress(); return resultData(await customer.callTool({ name, arguments: args })); }
async function form(route, body, cookie = '') {
  return fetch(origin + route, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body), redirect: 'manual' });
}
async function json(route, body) {
  const response = await fetch(origin + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(response.ok, `Hub endpoint ${route}: ${response.status}`); return response;
}
let oauth, tokens;
try {
  await admin.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: { authorization } } }));
  const identity = resultData(await admin.callTool({ name: 'get_site_info', arguments: { site } }));
  assert.equal(identity.data.site_url, 'https://tripsolutions.co/');
  const connection = await wp('/criu-web-access/v1/connection', 'POST', {});
  assert.equal(connection.site_id, 'web-7dda74acf88cecfc01d99cbe');
  const login = await json('/api/admin/login', { apiKey: adminKey });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const panel = await (await fetch(origin + '/admin/web-access', { headers: { cookie } })).text();
  const csrf = panel.match(/name="csrf" value="([^"]+)"/)[1];
  check('Trip Solutions synchronized before authenticating; no preliminary activation');
  const ticket = await wp('/criu-web-access/v1/connection/ticket', 'POST', {});
  oauth = await (await json('/register', { client_name: 'Acceso Criu · piloto temporal Trip Solutions', redirect_uris: ['http://127.0.0.1:7777/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] })).json();
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ client_id: oauth.client_id, redirect_uri: oauth.redirect_uris[0], response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: origin + '/web-access/mcp', state: 'trip-pilot' });
  const consent = await fetch(origin + '/authorize?' + query, { redirect: 'manual' }); assert.equal(consent.status, 200);
  const consentCookie = consent.headers.get('set-cookie').split(';')[0];
  const flow = (await consent.text()).match(/name="flow" value="([^"]+)"/)[1];
  const authorized = await form('/web-access/login', { flow, code: ticket.code }, consentCookie); assert.equal(authorized.status, 302);
  const callback = new URL(authorized.headers.get('location')); assert.equal(callback.searchParams.get('state'), 'trip-pilot');
  const tokenResponse = await form('/token', { grant_type: 'authorization_code', client_id: oauth.client_id, code: callback.searchParams.get('code'), code_verifier: verifier, redirect_uri: oauth.redirect_uris[0], resource: origin + '/web-access/mcp' });
  assert.equal(tokenResponse.status, 200); tokens = await tokenResponse.json();
  await customer.connect(new StreamableHTTPClientTransport(new URL(origin + '/web-access/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + tokens.access_token } } }));
  const pending = await tool('web_access_status'); assert.equal(pending.status, 'pending'); assert.equal(pending.enabled, false);
  const blocked = await customer.callTool({ name: 'web_get_content', arguments: { id: 75 } });
  assert.equal(blocked.isError, true); assert.match(blocked.content[0].text, /pendiente de aprobación/);
  check('OAuth and MCP completed while pending; a content read was blocked before the final decision');
  const review = new URLSearchParams({ csrf, grant_id: pending.request_id, action: rejectOnly ? 'reject' : 'approve' });
  for (const scope of ['content.read', 'pages.write', 'products.write', 'media.write']) review.append('scopes', scope);
  assert.equal((await form('/admin/web-access/review', review, cookie)).status, 303);
  if (rejectOnly) {
    const denied = await fetch(origin + '/web-access/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.access_token, accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(denied.status, 401);
    check('Final rejection invalidated the authenticated connection immediately');
  } else {
  assert.equal((await tool('web_access_status')).enabled, true);
  const capabilities = await tool('web_capabilities'); assert.equal(capabilities.site, 'https://tripsolutions.co');
  const catalog = await customer.listTools(); assert.equal(catalog.tools.length, 12);
  check('Final approval enabled a real WordPress read with the same OAuth credentials and no reconnection');
  if (approvalOnly) {
    check('Approval-only pilot completed without creating or modifying WordPress content');
  } else if (elementorPage) {
    const current = await tool('web_get_content', { id: elementorPage });
    assert.equal(current.title, 'Prueba temporal Elementor Acceso Criu'); assert.equal(current.status, 'draft');
    report.temporaryObjects.push({ type: 'page', id: elementorPage }); saveReport();
    assert.equal(current.builder, 'elementor');
    const heading = current.elementor_fields.find(field => field.field === 'title'); assert.ok(heading);
    await tool('web_update_elementor', { id: elementorPage, expected_version: current.version, element_id: heading.element_id, field: heading.field, value: 'Encabezado Elementor verificado por Acceso Criu' });
    const saved = await tool('web_get_content', { id: elementorPage });
    assert.equal(saved.elementor_fields.find(field => field.element_id === heading.element_id && field.field === heading.field).value, 'Encabezado Elementor verificado por Acceso Criu');
    const rendered = await wp('/wp/v2/pages/' + elementorPage, 'GET', null, { context: 'edit' });
    assert.equal(rendered.status, 'draft');
    assert.ok(rendered.content.rendered.includes('Encabezado Elementor verificado por Acceso Criu'));
    check('Customer MCP saved Elementor heading; independent WordPress rendered output confirmed it on the temporary draft');
  } else {
  const home = await tool('web_get_content', { id: 75 }); assert.equal(home.builder, 'elementor'); assert.ok(home.elementor_fields.length > 0);
  report.elementorFieldsOnHomepage = home.elementor_fields.length;
  const booking = await tool('web_get_product', { id: 2382 }); assert.equal(booking.type, 'booking');
  assert.ok(booking.editable_fields.includes('description') && !booking.editable_fields.includes('regular_price'));
  report.bookingEditableFields = booking.editable_fields;
  check('Elementor fields discovered and existing Bookings product exposes compatible fields');
  const draft = await wp('/wp/v2/pages', 'POST', { title: 'Prueba temporal Acceso Criu · eliminar', status: 'draft', content: '<p>Texto inicial del piloto.</p>' });
  report.temporaryObjects.push({ type: 'page', id: draft.id }); saveReport();
  const page = await tool('web_get_content', { id: draft.id });
  await tool('web_update_content', { id: draft.id, expected_version: page.version, changes: { title: 'Piloto Acceso Criu verificado', content: '<p>Edición del piloto confirmada mediante MCP.</p>' } });
  const savedPage = await wp('/wp/v2/pages/' + draft.id, 'GET', null, { context: 'edit' });
  assert.equal(savedPage.status, 'draft'); assert.equal(savedPage.title.raw, 'Piloto Acceso Criu verificado'); assert.ok(savedPage.content.raw.includes('Edición del piloto confirmada'));
  check('Customer MCP saved page title and text; independent WordPress read confirmed draft result');
  const product = await wp('/wc/v3/products', 'POST', { name: 'Prueba temporal Acceso Criu · eliminar', status: 'draft', type: 'simple', regular_price: '1000', manage_stock: true, stock_quantity: 5 });
  report.temporaryObjects.push({ type: 'product', id: product.id }); saveReport();
  const before = await tool('web_get_product', { id: product.id });
  await tool('web_update_product', { id: product.id, expected_version: before.version, changes: { description: '<p>Descripción actualizada en el piloto.</p>', regular_price: '1500', stock_quantity: 7 } });
  const savedProduct = await wp('/wc/v3/products/' + product.id);
  assert.equal(savedProduct.status, 'draft'); assert.equal(Number(savedProduct.regular_price), 1500); assert.equal(savedProduct.stock_quantity, 7); assert.ok(savedProduct.description.includes('Descripción actualizada'));
  check('Customer MCP saved draft product description, price and stock through WooCommerce');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZl8AAAAASUVORK5CYII=';
  const image = await tool('web_upload_image', { filename: 'criu-piloto-temporal.png', mime_type: 'image/png', data_base64: png, alt_text: 'Imagen temporal de prueba de Acceso Criu' });
  report.temporaryObjects.push({ type: 'media', id: image.id }); saveReport();
  const current = await tool('web_get_product', { id: product.id });
  await tool('web_update_product', { id: product.id, expected_version: current.version, changes: { images: [{ id: image.id }] } });
  const withImage = await wp('/wc/v3/products/' + product.id); assert.equal(withImage.images[0].id, image.id);
  check('Customer MCP uploaded an image and assigned it to the temporary product');
  }
  }
} catch (error) {
  report.error = error.message; saveReport(); console.error('PILOT ERROR:', error.message); process.exitCode = 1;
} finally {
  for (const object of [...report.temporaryObjects].reverse()) {
    try {
      const route = object.type === 'page' ? '/wp/v2/pages/' : object.type === 'product' ? '/wc/v3/products/' : '/wp/v2/media/';
      await wp(route + object.id, 'DELETE', { force: true }); report.cleaned.push(object); saveReport();
    } catch (error) { console.error('Cleanup pending:', object.type, object.id, error.message); process.exitCode = 1; }
  }
  if (tokens && oauth) {
    const revoked = await form('/revoke', { client_id: oauth.client_id, token: tokens.refresh_token });
    report.temporaryOAuthRevoked = revoked.ok;
  }
  await customer.close().catch(() => {}); await admin.close().catch(() => {});
  report.publishedContentChanged = false;
  saveReport();
  console.log(JSON.stringify({ checks: report.checks.length, temporaryObjects: report.temporaryObjects.length, cleaned: report.cleaned.length, temporaryOAuthRevoked: report.temporaryOAuthRevoked ?? false, error: report.error ?? null }));
}
