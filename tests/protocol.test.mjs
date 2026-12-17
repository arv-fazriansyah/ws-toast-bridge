import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TITLE,
  MESSAGE_MAX_CHARS,
  TITLE_MAX_CHARS,
  normalizeClientId,
  signClientToken,
  validateNotification,
  verifyClientToken,
} from '../src/protocol.js';

test('normalizeClientId menerima id valid dan menormalkan huruf', () => {
  assert.equal(normalizeClientId('  PC-Kantor_2 '), 'pc-kantor_2');
  assert.equal(normalizeClientId('pc1'), 'pc1');
  assert.equal(normalizeClientId('a'.repeat(32)), 'a'.repeat(32));
});

test('normalizeClientId menolak id tidak valid', () => {
  for (const bad of ['', '   ', '-awal', '_awal', 'ada spasi', 'pc/rumah', 'a'.repeat(33), null, 123]) {
    assert.equal(normalizeClientId(bad), null, `harus menolak ${JSON.stringify(bad)}`);
  }
});

test('validateNotification menerima payload valid dan trim', () => {
  const result = validateNotification({
    client_id: ' PC-001 ',
    title: '  Judul  ',
    message: '  Halo dari DO  ',
  });
  assert.deepEqual(result, {
    ok: true,
    value: { clientId: 'pc-001', title: 'Judul', message: 'Halo dari DO', appId: '' },
  });
});

test('validateNotification menerima app_id string dan trim, tolak bukan string / >256 char', () => {
  const ok = validateNotification({ client_id: 'pc-001', message: 'Halo', app_id: '  MS.X  ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.appId, 'MS.X');

  const wrongType = validateNotification({ client_id: 'pc-001', message: 'Halo', app_id: 123 });
  assert.equal(wrongType.ok, false);

  const tooLong = validateNotification({ client_id: 'pc-001', message: 'Halo', app_id: 'a'.repeat(257) });
  assert.equal(tooLong.ok, false);

  const exactly = validateNotification({ client_id: 'pc-001', message: 'Halo', app_id: 'a'.repeat(256) });
  assert.equal(exactly.ok, true);
});

test('validateNotification memberi judul default jika kosong', () => {
  for (const title of [undefined, null, '', '   ']) {
    const result = validateNotification({ client_id: 'pc-001', title, message: 'Halo' });
    assert.equal(result.ok, true);
    assert.equal(result.value.title, DEFAULT_TITLE);
  }
});

test('validateNotification menolak client_id tidak valid', () => {
  const result = validateNotification({ client_id: '../etc', message: 'Halo' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'invalid_client_id');
});

test('validateNotification menolak message kosong atau bukan string', () => {
  for (const message of [undefined, '', '   ', 123]) {
    const result = validateNotification({ client_id: 'pc-001', message });
    assert.equal(result.ok, false, `harus menolak message ${JSON.stringify(message)}`);
  }
});

test('validateNotification menolak title bukan string', () => {
  const result = validateNotification({ client_id: 'pc-001', title: 123, message: 'Halo' });
  assert.equal(result.ok, false);
});

test('validateNotification membatasi panjang berdasarkan code point', () => {
  const okTitle = '😀'.repeat(TITLE_MAX_CHARS);
  const okMessage = '😀'.repeat(MESSAGE_MAX_CHARS);
  assert.equal(
    validateNotification({ client_id: 'pc-001', title: okTitle, message: okMessage }).ok,
    true,
  );

  const longTitle = validateNotification({
    client_id: 'pc-001',
    title: 'a'.repeat(TITLE_MAX_CHARS + 1),
    message: 'Halo',
  });
  assert.equal(longTitle.ok, false);

  const longMessage = validateNotification({
    client_id: 'pc-001',
    message: 'a'.repeat(MESSAGE_MAX_CHARS + 1),
  });
  assert.equal(longMessage.ok, false);
});

test('validateNotification menolak body bukan objek', () => {
  for (const payload of [null, [], 'teks', 42]) {
    assert.equal(validateNotification(payload).ok, false);
  }
});

test('signClientToken menghasilkan token yang bisa diverifikasi', async () => {
  const secret = 'rahasia-uji';
  const token = await signClientToken(secret, 'pc-001');
  assert.match(token, /^pc-001\.[A-Za-z0-9_-]{43}$/);
  assert.equal(await verifyClientToken(token, secret), 'pc-001');
});

test('verifyClientToken menolak secret salah, token diubah, dan format buruk', async () => {
  const secret = 'rahasia-uji';
  const token = await signClientToken(secret, 'pc-001');
  const [id, sig] = token.split('.');
  const tamperedSig = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);

  assert.equal(await verifyClientToken(token, 'secret-lain'), null);
  assert.equal(await verifyClientToken(`${id}.${tamperedSig}`, secret), null);
  assert.equal(await verifyClientToken(`${id}.${sig}.lagi`, secret), null);
  assert.equal(await verifyClientToken('pc-001', secret), null);
  assert.equal(await verifyClientToken(`PC-001.${sig}`, secret), null);
  assert.equal(await verifyClientToken(`pc-001.${sig}`, ''), null);
  assert.equal(await verifyClientToken(null, secret), null);
});

test('signClientToken menolak client_id tidak valid', async () => {
  await assert.rejects(() => signClientToken('rahasia', 'bad id'));
});
