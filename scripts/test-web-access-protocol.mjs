import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { OperationProtocol, OperationBlocked } from '../dist/web-access/protocol.js';
import { WordPressRequestError, parseWordPressResponse, retryAfterMilliseconds } from '../dist/web-access/network.js';
import { validateImage } from '../dist/web-access/image.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'tailorpress-protocol-'));
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZl8AAAAASUVORK5CYII=';
const operation = (overrides = {}) => ({ siteId: 'one', generation: 1, url: 'https://one.example', name: 'update_content', args: { id: 2, changes: { title: 'Title' }, expected_version: 'a'.repeat(64) }, write: true, authorize() {}, send: async () => ({ id: 2, version: 'b'.repeat(64), content: 'private content not retained in receipts' }), ...overrides });
let checks = 0;
try {
  for (const body of ['<html>Too many requests</html>', '{"message":"Too many requests"}']) {
    assert.throws(() => parseWordPressResponse(429, '3600', body), error => error instanceof WordPressRequestError && error.status === 429 && error.retryAfterMs === 3600000);
    checks++;
  }
  const clockStart = Date.parse('2026-12-12T20:00:00Z');
  assert.equal(retryAfterMilliseconds('Sat, 12 Dec 2026 21:00:00 GMT', clockStart), 3600000);
  assert.equal(retryAfterMilliseconds('invalid', clockStart), undefined); checks++;
  const imageHash = validateImage({ mime_type: 'image/png', data_base64: png });
  assert.equal(imageHash.length, 64);
  for (const image of [
    { mime_type: 'image/png', data_base64: 'A'.repeat(200000) },
    { mime_type: 'image/jpeg', data_base64: png },
    { mime_type: 'image/png', data_base64: 'data:image/png;base64,' + png },
    { mime_type: 'image/png', data_base64: Buffer.alloc(1048577).toString('base64') },
    { mime_type: 'image/png', data_base64: png + '===' },
  ]) { assert.throws(() => validateImage(image)); checks++; }
  const giant = Buffer.from(png, 'base64'); giant.writeUInt32BE(40000001, 16);
  assert.throws(() => validateImage({ mime_type: 'image/png', data_base64: giant.toString('base64') })); checks++;

  let clock = clockStart, sends = 0;
  const stateFile = path.join(dir, 'main', 'hub.json');
  const options = { intervalMs: 12000, now: () => clock, sleep: async ms => { clock += ms; } };
  let gate = new OperationProtocol(stateFile, options);
  const send = async () => { sends++; return { id: 2, version: 'b'.repeat(64), content: 'private content not retained in receipts' }; };
  await gate.run(operation({ send }));
  assert.equal(sends, 1);
  const reused = await gate.run(operation({ args: { expected_version: 'a'.repeat(64), changes: { title: 'Title' }, id: 2 }, send }));
  assert.equal(reused._tailorpress.reused, true); assert.equal(sends, 1);
  assert.ok(!readFileSync(gate.file, 'utf8').includes('private content')); checks++;
  gate = new OperationProtocol(stateFile, options);
  await gate.run(operation({ send })); assert.equal(sends, 1, 'completed receipt survives restart'); checks++;
  await gate.run(operation({ siteId: 'two', url: 'https://two.example', send })); assert.equal(sends, 2, 'receipt isolated by site'); checks++;
  await gate.run(operation({ generation: 2, send })); assert.equal(sends, 3, 'receipt isolated by site generation'); checks++;
  assert.ok(clock >= clockStart + 12000, 'request spacing is enforced');
  const before429 = sends;
  await assert.rejects(gate.run(operation({ write: false, name: 'get_content', send: async () => { sends++; throw new WordPressRequestError('rate', 429, 3600000); } })), error => error instanceof OperationBlocked && error.code === 'hosting_cooldown' && error.sent);
  const deadline = gate.status('https://one.example').retry_at;
  gate = new OperationProtocol(stateFile, options);
  assert.equal(gate.status('https://one.example').retry_at, deadline);
  await assert.rejects(gate.run(operation({ name: 'search_media', write: false, send })), error => error.code === 'hosting_cooldown' && !error.sent);
  assert.equal(sends, before429 + 1, 'cooldown persisted, no retry request'); checks++;
  await gate.run(operation({ siteId: 'two', url: 'https://two.example', name: 'get_content', write: false, send })); checks++;
  clock = Date.parse(deadline) + 1;
  await gate.run(operation({ name: 'get_content', write: false, send })); assert.equal(gate.status('https://one.example').state, 'ready'); checks++;

  const uncertainFile = path.join(dir, 'uncertain', 'hub.json');
  let unknown = new OperationProtocol(uncertainFile, { intervalMs: 0 });
  let attempts = 0;
  const uncertain = operation({ send: async () => { attempts++; throw new Error('socket closed after sending'); } });
  await assert.rejects(unknown.run(uncertain), error => error.code === 'outcome_unknown' && error.sent);
  unknown = new OperationProtocol(uncertainFile, { intervalMs: 0 });
  await assert.rejects(unknown.run(uncertain), error => error.code === 'outcome_unknown' && !error.sent);
  assert.equal(attempts, 1, 'uncertain write is not repeated after restart'); checks++;
  const saved = JSON.parse(readFileSync(unknown.file, 'utf8'));
  Object.values(saved.receipts)[0].state = 'in_flight'; writeFileSync(unknown.file, JSON.stringify(saved));
  unknown = new OperationProtocol(uncertainFile, { intervalMs: 0 });
  await assert.rejects(unknown.run(uncertain), error => error.code === 'outcome_unknown'); assert.equal(attempts, 1); checks++;

  let active = 0, peak = 0;
  const concurrent = new OperationProtocol(path.join(dir, 'concurrent', 'hub.json'), { intervalMs: 8 });
  const order = [];
  const queued = index => concurrent.run(operation({ args: { id: index }, send: async () => { active++; peak = Math.max(peak, active); order.push(index); await tick(10); active--; return { id: index }; } }));
  await Promise.all([queued(1), queued(2)]); assert.equal(peak, 1); assert.deepEqual(order, [1, 2]); checks++;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const heldGate = new OperationProtocol(path.join(dir, 'queue', 'hub.json'), { intervalMs: 0, maxWaitMs: 15 });
  const first = heldGate.run(operation({ args: { id: 1 }, send: async () => { await held; return { id: 1 }; } }));
  await tick(2);
  const waiting = heldGate.run(operation({ args: { id: 2 } }));
  const timeoutCheck = assert.rejects(waiting, error => error.code === 'queue_wait' && !error.sent);
  await assert.rejects(heldGate.run(operation({ args: { id: 3 } })), error => error.code === 'queue_full');
  await timeoutCheck;
  await assert.rejects(heldGate.run(operation({ args: { id: 4 } })), error => error.code === 'queue_full', 'timed-out waiter cannot let another request overtake the active one');
  release(); await first; await tick(2);
  await heldGate.run(operation({ args: { id: 5 } })); checks++;

  let allowed = true, secondSent = false, releaseRevoked;
  const heldRevoked = new Promise(resolve => { releaseRevoked = resolve; });
  const revocationGate = new OperationProtocol(path.join(dir, 'revocation', 'hub.json'), { intervalMs: 0 });
  const pendingFirst = revocationGate.run(operation({ args: { id: 1 }, send: async () => { await heldRevoked; return { id: 1 }; } }));
  const pendingSecond = revocationGate.run(operation({ args: { id: 2 }, authorize: () => { if (!allowed) throw new Error('revoked'); }, send: async () => { secondSent = true; } }));
  const denied = assert.rejects(pendingSecond, /revoked/); allowed = false; releaseRevoked(); await pendingFirst; await denied;
  assert.equal(secondSent, false, 'approval is rechecked after queue wait'); checks++;
  console.log(`PASS: ${checks} protocol scenarios: image preflight, 429 headers, pacing, queue bounds, revocation, persistence, isolated deduplication and uncertain writes.`);
} finally { rmSync(dir, { recursive: true, force: true }); }
