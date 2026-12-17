import test from 'node:test';
import assert from 'node:assert/strict';
import { PENDING_TTL_MS, isPendingFresh } from '../src/pending.js';

test('PENDING_TTL_MS = 24 jam', () => {
  assert.equal(PENDING_TTL_MS, 24 * 60 * 60 * 1000);
});

test('isPendingFresh: pesan dalam TTL masih segar', () => {
  const now = 1000000;
  assert.equal(isPendingFresh(now - 60_000, now), true);
});

test('isPendingFresh: pesan tepat di batas TTL sudah basi', () => {
  const now = 1000000;
  assert.equal(isPendingFresh(now - PENDING_TTL_MS, now), false);
});

test('isPendingFresh: ttlMs override dipakai', () => {
  const now = 1000;
  assert.equal(isPendingFresh(0, now, 500), false);
  assert.equal(isPendingFresh(800, now, 500), true);
});
