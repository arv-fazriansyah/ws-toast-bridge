import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import { signClientToken } from '../src/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

function readDevVars() {
  const text = readFileSync(path.join(ROOT, '.dev.vars'), 'utf8');
  const vars = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) vars[match[1]] = match[2];
  }
  return vars;
}

const { WEBHOOK_TOKEN, AGENT_SECRET, ENROLL_CODE } = readDevVars();
assert.ok(WEBHOOK_TOKEN && AGENT_SECRET, '.dev.vars harus berisi WEBHOOK_TOKEN & AGENT_SECRET');
assert.ok(ENROLL_CODE, '.dev.vars harus berisi ENROLL_CODE (untuk test enroll)');

let server;
let serverLogs = '';

async function waitForHealth(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`wrangler dev berhenti (exit ${server.exitCode}):\n${serverLogs}`);
    }
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      // belum siap
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`wrangler dev tidak siap dalam ${timeoutMs}ms:\n${serverLogs}`);
}

function stopServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    server.kill('SIGTERM');
  }
}

test.before(async () => {
  const wranglerBin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  server = spawn(process.execPath, [wranglerBin, 'dev', '--port', String(PORT), '--ip', '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => {
    serverLogs += chunk.toString();
  });
  server.stderr.on('data', (chunk) => {
    serverLogs += chunk.toString();
  });
  await waitForHealth();
});

test.after(() => {
  stopServer();
});

async function postSend(body, token = WEBHOOK_TOKEN) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${BASE}/send`, { method: 'POST', headers, body: raw });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // biarkan null
  }
  return { status: res.status, json, text };
}

async function getStatus(clientId, token = WEBHOOK_TOKEN) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const query = clientId === undefined ? '' : `?client_id=${encodeURIComponent(clientId)}`;
  const res = await fetch(`${BASE}/status${query}`, { headers });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // biarkan null
  }
  return { status: res.status, json, text };
}

function openClient(clientId, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { authorization: `Bearer ${token}` } });
    const messageQueue = [];
    let messageResolver = null;
    
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (messageResolver) {
        messageResolver(msg);
        messageResolver = null;
      } else {
        messageQueue.push(msg);
      }
    });
    
    ws.nextMessage = (timeoutMs = 3000) => {
      return new Promise((resolve, reject) => {
        if (messageQueue.length > 0) {
          resolve(messageQueue.shift());
          return;
        }
        messageResolver = resolve;
        const timer = setTimeout(() => {
          messageResolver = null;
          reject(new Error('timeout menunggu pesan WebSocket'));
        }, timeoutMs);
      });
    };
    
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('timeout membuka WebSocket'));
    }, 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`handshake ditolak HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function expectNoMessage(ws, timeoutMs = 400) {
  return new Promise((resolve, reject) => {
    const onMessage = (data) => {
      cleanup();
      reject(new Error(`tidak boleh ada pesan, tapi menerima: ${data}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };
    ws.on('message', onMessage);
  });
}

async function waitUntil(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

test('Worker + Durable Object: alur WebSocket, multi-client, validasi', async (t) => {
  const tokenPc1 = await signClientToken(AGENT_SECRET, 'pc-001');
  const tokenPc2 = await signClientToken(AGENT_SECRET, 'pc-002');
  const wsClients = [];

  await t.test('health', async () => {
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, service: 'notif-do' });
  });

  await t.test('/send menolak tanpa token / token salah', async () => {
    const noAuth = await postSend({ client_id: 'pc-001', message: 'x' }, null);
    assert.equal(noAuth.status, 401);
    const wrong = await postSend({ client_id: 'pc-001', message: 'x' }, 'salah');
    assert.equal(wrong.status, 401);
  });

  await t.test('/send ke client offline -> 200 queued (antre 1 pesan)', async () => {
    const res = await postSend({ client_id: 'pc-001', message: 'Halo' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, delivered: 0, queued: 1 });
  });

  await t.test('/ws wajib upgrade dan token valid', async () => {
    const plain = await fetch(`${BASE}/ws`);
    assert.equal(plain.status, 426);

    // fetch dengan header Upgrade akan error karena mencoba upgrade WebSocket
    // Kita test via openClient yang menangani error dengan benar
    await assert.rejects(
      () => openClient('pc-001', 'bukan-token'),
      (err) => err.statusCode === 401,
    );

    const tampered = `${tokenPc1.split('.')[0]}.${'A'.repeat(43)}`;
    await assert.rejects(
      () => openClient('pc-001', tampered),
      (err) => err.statusCode === 401,
    );

    const tokenForOtherId = `pc-002.${tokenPc1.split('.')[1]}`;
    await assert.rejects(
      () => openClient('pc-001', tokenForOtherId),
      (err) => err.statusCode === 401,
    );
  });

  await t.test('client connect -> online, pesan pending flush duluan, lalu /send', async () => {
    const ws = await openClient('pc-001', tokenPc1);
    wsClients.push(ws);

    // Small delay to ensure WebSocket is fully ready in test environment
    await new Promise(r => setTimeout(r, 500));

    // Flush: pesan pending 'Halo' dari test offline harus tiba lebih dulu
    assert.deepEqual(await ws.nextMessage(), { title: 'Notifikasi', message: 'Halo', app_id: '' });

    assert.equal((await getStatus('pc-001')).json.online, true);
    assert.equal((await getStatus('pc-001')).json.connections, 1);

    const sent = await postSend({ client_id: 'PC-001', title: '  Judul  ', message: '  Halo dari DO  ' });
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.json, { ok: true, delivered: 1 });

    assert.deepEqual(await ws.nextMessage(), { title: 'Judul', message: 'Halo dari DO', app_id: '' });
  });

  await t.test('/send tanpa title memakai judul default', async () => {
    const ws = wsClients[0];
    const sent = await postSend({ client_id: 'pc-001', message: 'Tanpa judul' });
    assert.equal(sent.status, 200);
    assert.deepEqual(await ws.nextMessage(), { title: 'Notifikasi', message: 'Tanpa judul', app_id: '' });
  });

  await t.test('dua client terisolasi sesuai client_id', async () => {
    const ws2 = await openClient('pc-002', tokenPc2);
    wsClients.push(ws2);
    await new Promise(r => setTimeout(r, 500));

    const sent1 = await postSend({ client_id: 'pc-001', message: 'untuk satu' });
    assert.equal(sent1.status, 200);
    assert.deepEqual(await wsClients[0].nextMessage(), { title: 'Notifikasi', message: 'untuk satu', app_id: '' });
    await expectNoMessage(ws2);

    const sent2 = await postSend({ client_id: 'pc-002', message: 'untuk dua' });
    assert.equal(sent2.status, 200);
    assert.deepEqual(await ws2.nextMessage(), { title: 'Notifikasi', message: 'untuk dua', app_id: '' });
    await expectNoMessage(wsClients[0]);
  });

  await t.test('/send memvalidasi payload', async () => {
    const invalidId = await postSend({ client_id: '../x', message: 'Halo' });
    assert.equal(invalidId.status, 400);
    assert.equal(invalidId.json.error, 'invalid_client_id');

    const emptyMessage = await postSend({ client_id: 'pc-001', message: '   ' });
    assert.equal(emptyMessage.status, 400);
    assert.equal(emptyMessage.json.error, 'invalid_payload');

    const longTitle = await postSend({ client_id: 'pc-001', title: 'a'.repeat(121), message: 'Halo' });
    assert.equal(longTitle.status, 400);
    assert.equal(longTitle.json.error, 'invalid_payload');

    const longMessage = await postSend({ client_id: 'pc-001', message: 'a'.repeat(1001) });
    assert.equal(longMessage.status, 400);
    assert.equal(longMessage.json.error, 'invalid_payload');

    const badJson = await postSend('bukan json');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error, 'invalid_json');

    const tooBig = await postSend({ client_id: 'pc-001', message: 'a'.repeat(20000) });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.error, 'payload_too_large');
  });

  await t.test('/status memerlukan auth dan client_id valid', async () => {
    assert.equal((await getStatus('pc-001', null)).status, 401);
    assert.equal((await getStatus('pc-001', 'salah')).status, 401);
    assert.equal((await getStatus(undefined)).status, 400);
    assert.equal((await getStatus('../x')).status, 400);
  });

  await t.test('client disconnect -> offline -> /send tercatat queued', async () => {
    const ws2 = wsClients[1];
    ws2.close();
    const offline = await waitUntil(async () => (await getStatus('pc-002')).json.online === false);
    assert.equal(offline, true, 'pc-002 harus terdeteksi offline setelah WebSocket ditutup');

    const sent = await postSend({ client_id: 'pc-002', message: 'tidak ada penerima' });
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.json, { ok: true, delivered: 0, queued: 1 });

    assert.equal((await getStatus('pc-001')).json.online, true);
  });

  await t.test('client reconnect menerima pesan pending duluan, tanpa duplikat', async () => {
    const wsRe = await openClient('pc-002', tokenPc2);
    wsClients.push(wsRe);

    // Flush pesan pending dari test offline sebelumnya
    assert.deepEqual(await wsRe.nextMessage(), { title: 'Notifikasi', message: 'tidak ada penerima', app_id: '' });

    const sent = await postSend({ client_id: 'pc-002', message: 'online lagi' });
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.json, { ok: true, delivered: 1 });
    assert.deepEqual(await wsRe.nextMessage(), { title: 'Notifikasi', message: 'online lagi', app_id: '' });
    await expectNoMessage(wsRe);
  });

  await t.test('overwrite: 2 kirim offline, reconnect hanya dapat yang terakhir', async () => {
    const wsRe = wsClients[2]; // ws pc-002 dari test reconnect
    wsRe.close();
    await waitUntil(async () => (await getStatus('pc-002')).json.online === false);

    const q1 = await postSend({ client_id: 'pc-002', message: 'anting' });
    assert.deepEqual(q1.json, { ok: true, delivered: 0, queued: 1 });
    const q2 = await postSend({ client_id: 'pc-002', message: 'terakhir' });
    assert.deepEqual(q2.json, { ok: true, delivered: 0, queued: 1 });

    const wsNew = await openClient('pc-002', tokenPc2);
    wsClients.push(wsNew);
    assert.deepEqual(await wsNew.nextMessage(), { title: 'Notifikasi', message: 'terakhir', app_id: '' });
    await expectNoMessage(wsNew);
  });
  await t.test('client lain tetap bisa connect dengan token sendiri', async () => {
    const ws3 = await openClient('pc-003', await signClientToken(AGENT_SECRET, 'pc-003'));
    wsClients.push(ws3);
    await new Promise(r => setTimeout(r, 500));
    assert.equal((await getStatus('pc-003')).json.online, true);
    const sent = await postSend({ client_id: 'pc-003', message: 'client ketiga' });
    assert.equal(sent.status, 200);
    assert.deepEqual(await ws3.nextMessage(), { title: 'Notifikasi', message: 'client ketiga', app_id: '' });
  });

  await t.test('/enroll: kode salah/kurang ditolak, kode benar mengembalikan token yang valid', async () => {
    const bad = await fetch(`${BASE}/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'pc-new', enroll_code: 'salah' }),
    });
    assert.equal(bad.status, 401);

    const missing = await fetch(`${BASE}/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'pc-new' }),
    });
    assert.equal(missing.status, 400);

    const ok = await fetch(`${BASE}/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'pc-new', enroll_code: ENROLL_CODE }),
    });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.equal(j.ok, true);
    assert.equal(j.client_id, 'pc-new');
    assert.match(j.token, /^pc-new\.[A-Za-z0-9_-]{43}$/);

    // token hasil enroll bisa dipakai connect + terima pesan
    const ws = await openClient('pc-new', j.token);
    wsClients.push(ws);
    await new Promise(r => setTimeout(r, 500));
    const sent = await postSend({ client_id: 'pc-new', message: 'halo enroll' });
    assert.equal(sent.status, 200);
    assert.deepEqual(await ws.nextMessage(), { title: 'Notifikasi', message: 'halo enroll', app_id: '' });
  });

  await t.test('/admin/token: butuh Bearer auth, validasi client_id, balas token valid', async () => {
    const noAuth = await fetch(`${BASE}/admin/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'pc-admin1' }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`${BASE}/admin/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer salah' },
      body: JSON.stringify({ client_id: 'pc-admin1' }),
    });
    assert.equal(badAuth.status, 401);

    const badId = await fetch(`${BASE}/admin/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ client_id: 'BAD ID!' }),
    });
    assert.equal(badId.status, 400);

    const ok = await fetch(`${BASE}/admin/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ client_id: 'pc-admin1' }),
    });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.equal(j.ok, true);
    assert.equal(j.client_id, 'pc-admin1');
    assert.match(j.token, /^pc-admin1\.[A-Za-z0-9_-]{43}$/);

    // token bisa dipakai connect
    const ws = await openClient('pc-admin1', j.token);
    wsClients.push(ws);
    await new Promise(r => setTimeout(r, 500));
    const sent = await postSend({ client_id: 'pc-admin1', message: 'halo admin token' });
    assert.equal(sent.status, 200);
    assert.deepEqual(await ws.nextMessage(), { title: 'Notifikasi', message: 'halo admin token', app_id: '' });
  });

  await t.test('admin revoke: client direvoke ditolak connect dan datanya bisa dibersihkan', async () => {
    const id = `pc-revoke-${Date.now()}`;
    const token = await signClientToken(AGENT_SECRET, id);
    const ws = await openClient(id, token);
    wsClients.push(ws);
    await new Promise(r => setTimeout(r, 500));
    ws.send(JSON.stringify({ type: 'dapodik_sync', data: { getSekolah: { rows: { nama: 'X' } } } }));
    await new Promise(r => setTimeout(r, 800));
    ws.close();
    await new Promise(r => setTimeout(r, 300));

    const revokeRes = await fetch(`${BASE}/admin/client/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ client_id: id, revoke: true, clear: true }),
    });
    assert.equal(revokeRes.status, 200, 'revoke status');
    const rj = await revokeRes.json();
    assert.equal(rj.ok, true);
    assert.equal(rj.revoked, true);

    let rejected = null;
    try {
      await openClient(id, token);
    } catch (err) {
      rejected = err;
    }
    assert.equal(rejected?.statusCode, 403, 'should reject revoked');

    const latest = await fetch(`${BASE}/dapodik/latest?client_id=${id}`, {
      headers: { authorization: `Bearer ${WEBHOOK_TOKEN}` },
    });
    const lj = await latest.json();
    assert.equal(lj.data, null);
  });

  await t.test('single-session: koneksi kedua untuk client_id yang sama ditolak', async () => {
    const token = await signClientToken(AGENT_SECRET, 'pc-single');
    const ws1 = await openClient('pc-single', token);
    wsClients.push(ws1);
    await new Promise(r => setTimeout(r, 500));

    await assert.rejects(() => openClient('pc-single', token), (err) => {
      assert.equal(err.statusCode, 409);
      return true;
    });

    // koneksi pertama tetap hidup
    const sent = await postSend({ client_id: 'pc-single', message: 'masih aktif' });
    assert.equal(sent.status, 200);
    assert.deepEqual(await ws1.nextMessage(), { title: 'Notifikasi', message: 'masih aktif', app_id: '' });
  });

  await t.test('dapodik_sync: agent kirim snapshot via WS, backend simpan dan bisa diambil', async () => {
    const ws = await openClient('pc-dapodik', await signClientToken(AGENT_SECRET, 'pc-dapodik'));
    wsClients.push(ws);
    await new Promise(r => setTimeout(r, 500));

    const snapshot = {
      getSekolah: { rows: { nama: 'SD CONTOH', npsn: '12345678' } },
      getPesertaDidik: { rows: [] },
      getPTK: { rows: [] },
      getRombonganBelajar: { rows: [] },
      getPengguna: { rows: [] },
    };
    ws.send(JSON.stringify({ type: 'dapodik_sync', data: snapshot }));
    await new Promise(r => setTimeout(r, 800));

    // tanpa auth ditolak
    const noAuth = await fetch(`${BASE}/dapodik/latest?client_id=pc-dapodik`);
    assert.equal(noAuth.status, 401);

    const res = await fetch(`${BASE}/dapodik/latest?client_id=pc-dapodik`, {
      headers: { authorization: `Bearer ${WEBHOOK_TOKEN}` },
    });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.client_id, 'pc-dapodik');
    assert.deepEqual(j.data.getSekolah.rows.nama, 'SD CONTOH');
    assert.ok(typeof j.updated_at === 'number');
  });

  await t.test('admin registry: mencatat client dari token/enroll dan bisa dilist', async () => {
    const res = await fetch(`${BASE}/admin/api/clients`, { headers: { authorization: `Bearer ${WEBHOOK_TOKEN}` } });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.ok(Array.isArray(j.clients));
    const ids = j.clients.map(c => c.client_id);
    assert.ok(ids.includes('pc-admin1')); // dibuat via /admin/token
    assert.ok(ids.includes('pc-new'));    // dibuat via /enroll
  });

  await t.test('admin gui: GET /admin mengembalikan HTML', async () => {
    const r = await fetch(`${BASE}/admin`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/html/);
    const html = await r.text();
    assert.match(html, /Notif DO Admin/);
    assert.match(html, /client_id/);
  });

  await t.test('admin api: CRUD client + kirim pesan', async () => {
    // create
    const create = await fetch(`${BASE}/admin/api/clients`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ client_id: 'pc-crud1' }),
    });
    assert.equal(create.status, 200);
    const cj = await create.json();
    assert.equal(cj.ok, true);
    assert.equal(cj.client_id, 'pc-crud1');
    assert.match(cj.token, /^pc-crud1\./);

    // detail
    const detail = await fetch(`${BASE}/admin/api/clients/pc-crud1`, {
      headers: { authorization: `Bearer ${WEBHOOK_TOKEN}` },
    });
    assert.equal(detail.status, 200);
    const dj = await detail.json();
    assert.equal(dj.ok, true);
    assert.equal(dj.client.client_id, 'pc-crud1');

    // send message (queue offline)
    const send = await fetch(`${BASE}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ client_id: 'pc-crud1', message: 'halo crud' }),
    });
    assert.equal(send.status, 200);
    const sj = await send.json();
    assert.equal(sj.ok, true);

    // revoke
    const rev = await fetch(`${BASE}/admin/api/clients/pc-crud1/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ revoke: true, clear: false }),
    });
    assert.equal(rev.status, 200);
    const rj = await rev.json();
    assert.equal(rj.ok, true);
    assert.equal(rj.revoked, true);

    // unrevoke
    const unrev = await fetch(`${BASE}/admin/api/clients/pc-crud1/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WEBHOOK_TOKEN}` },
      body: JSON.stringify({ revoke: false }),
    });
    assert.equal(unrev.status, 200);
    const uj = await unrev.json();
    assert.equal(uj.revoked, false);

    // delete
    const del = await fetch(`${BASE}/admin/api/clients/pc-crud1?clear=1`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${WEBHOOK_TOKEN}` },
    });
    assert.equal(del.status, 200);
    const dd = await del.json();
    assert.equal(dd.ok, true);
  });

  for (const ws of wsClients) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  }
});
