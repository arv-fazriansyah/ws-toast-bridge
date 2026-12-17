# Pending Queue (1 Pesan Per Client) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/send` ke client offline tidak lagi 503 — pesan disimpan (maks 1 per client, overwrite, TTL 24 jam) dan otomatis terkirim saat agent connect lagi.

**Architecture:** Durable Object `ClientSession` SQLite-backed: tabel `pending` (1 baris) dibuat di `setup()`. `internalSend` saat offline → `INSERT OR REPLACE` + response `200 {ok, delivered:0, queued:1}`. Saat WS upgrade diterima, pesan pending yang masih fresh dikirim duluan lalu dihapus.

**Tech Stack:** Cloudflare Workers (Durable Object + SQLite + WebSocket hibernation), Node `node:test`, Apps Script (V8, ES5-compatible style).

**Spec:** `docs/superpowers/specs/2026-12-18-pending-queue-design.md`

## Global Constraints

- TDD ketat: tulis/ganti test dulu, verifikasi GAGAL, baru implementasi minimal, verifikasi LULUS.
- Tidak ada git repo di `notif-do` → **tidak ada step commit**; ganti dengan `git status` tidak berlaku, verifikasi lewat test suite.
- PowerShell 5.1: pakai `;` bukan `&&`.
- Jalankan test: `node --test tests/<file>.mjs` dari `C:\Users\Fazriansyah\Project-AI\notif-do`.
- Integrasi test butuh port 8791 bebas (test men-start `wrangler dev` sendiri).
- Jangan ubah sistem lama `notif-webhook` (KV) sama sekali.
- Deploy produksi hanya setelah seluruh test lulus; deploy = `wrangler deploy` dari `notif-do`.
- TTL pending: 24 jam (konstan `PENDING_TTL_MS` di `src/pending.js`).
- Semantik overwrite: pesan baru menggantikan pesan pending lama.

## Review Focus

1. **Agent double-connect** (2 WS aktif, ada pending): flush di upgrade kedua boleh menduplikasi pesan ke kedua koneksi — diterima secara desain (sama dengan behavior online), pastikan tidak crash.
2. **Pesan pending basi (>24 jam) saat flush**: harus dibuang, tidak dikirim; slot tetap dihapus agar tidak menumpuk.
3. **Sequencing pesan**: pesan pending harus tiba **sebelum** pesan `/send` baru setelah connect (uji: assert urutan `nextMessage()`).
4. **`/send` saat online dengan pending tersisa** (edge: pending ada tapi client online — tidak mungkin secara alur karena pending hanya dihapus saat flush; pastikan flush selalu menghapus slot).
5. **Response `/send` online** tidak boleh berubah bentuk untuk consumer lama: tetap `{ok:true, delivered:N}` (tanpa field `queued`).

---

### Task 1: Helper kesegaran pending (unit)

**Files:**
- Create: `src/pending.js`
- Test: `tests/pending.test.mjs`

**Interfaces:**
- Consumes: —
- Produces: `PENDING_TTL_MS` (number, ms), `isPendingFresh(queuedAtMs: number, nowMs: number, ttlMs?: number) -> boolean` (segara = `nowMs - queuedAtMs < ttlMs`)

- [ ] **Step 1: Tulis test gagal `tests/pending.test.mjs`**

```js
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
  assert.equal(isPendingFresh(200, now, 500), true);
});
```

- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `node --test tests/pending.test.mjs`
Expected: FAIL — `Cannot find module '../src/pending.js'`

- [ ] **Step 3: Implementasi `src/pending.js`**

```js
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

export function isPendingFresh(queuedAtMs, nowMs, ttlMs = PENDING_TTL_MS) {
  return nowMs - queuedAtMs < ttlMs;
}
```

- [ ] **Step 4: Jalankan, pastikan lulus**

Run: `node --test tests/pending.test.mjs`
Expected: 4 passed

---

### Task 2: Queue + flush di Durable Object

**Files:**
- Modify: `src/index.js` — `ClientSession` (tambah `setup()`, ubah `internalSend`, ubah `handleWebSocketUpgrade`)
- Modify: `tests/integration.test.mjs` (test '503 client_offline' jadi queued; tambah test reconnect + overwrite; sesuaikan urutan pesan di test 'client connect')

**Interfaces:**
- Consumes: `PENDING_TTL_MS`, `isPendingFresh` dari Task 1
- Produces (behavior, untuk Task 4):
  - `POST /send` offline → `200 {"ok":true,"delivered":0,"queued":1}`
  - `POST /send` online → `200 {"ok":true,"delivered":N}` (tanpa `queued`)
  - WS connect → flush pesan pending segar duluan (sebelum pesan baru), lalu hapus slot

Perubahan DO (deskripsi, implementer tulis kodenya):
- `setup(storage, env)`: `this.sql = storage.sql; storage.sql.exec('CREATE TABLE IF NOT EXISTS pending (payload TEXT NOT NULL, queued_at INTEGER NOT NULL)');`
- `internalSend`: bangun `payload` (seperti sekarang, termasuk `app_id`); jika `getWebSockets().length > 0` → kirim semua (response lama). Jika 0 → `this.sql.exec('INSERT OR REPLACE INTO pending VALUES (?, ?)', payload, Date.now())` → response `200 {"ok":true,"delivered":0,"queued":1}`.
- `handleWebSocketUpgrade`: setelah `acceptWebSocket(server)` + `serializeAttachment`, baca baris pending: `const row = this.sql.exec('SELECT payload, queued_at FROM pending LIMIT 1').first();` — jika ada dan `isPendingFresh(row.queued_at, Date.now())` → `server.send(row.payload)`; selalu `this.sql.exec('DELETE FROM pending')` bila ada baris (segar atau basi).

Perubahan test di `tests/integration.test.mjs` (perhatikan urutan test sudah ada):
- Test `/send ke client offline -> 503 client_offline` → ganti nama & expect jadi `200 {"ok":true,"delivered":0,"queued":1}` (pesan 'Halo' sekarang ter-queue untuk pc-001).
- Test `client connect -> online, /send -> pesan WebSocket`: setelah pc-001 connect, pesan pertama `nextMessage()` adalah pending `'Halo'` (flush), barulah `/send` 'Judul' → assert 2 pesan berurutan: `{"title":"Notifikasi","message":"Halo"}` lalu `{"title":"Judul","message":"Halo dari DO"}`. (Pinned Review Focus #3)
- Test `client disconnect -> offline -> /send 503` → expect `200 queued:1` (pc-002 menyimpan 'tidak ada penerima').
- Tambah test baru setelahnya:
  - `reconnect pc-002 -> menerima pesan pending duluan`: `openClient(pc-002)` → `nextMessage()` == `{"title":"Notifikasi","message":"tidak ada penerima"}`; setelahnya `/send` online tetap `delivered:1` dan tidak ada duplikat pending (`expectNoMessage` setelah menerima 1 pesan flush + 1 pesan kirim).
  - `overwrite: 2 kirim offline -> reconnect hanya dapat yang terakhir`: pc-002 disconnect → kirim 'anting' lalu 'terakhir' (keduanya 200 queued) → reconnect → `nextMessage()` == 'terakhir' lalu `expectNoMessage`.

- [ ] **Step 1: Ubah/tambah test di `tests/integration.test.mjs` sesuai daftar di atas**
- [ ] **Step 2: Jalankan, pastikan gagal**

Run: `node --test tests/integration.test.mjs`
Expected: test baru FAIL (offline masih 503, reconnect tidak dapat pending)

- [ ] **Step 3: Implementasi perubahan di `src/index.js` sesuai deskripsi di atas**
- [ ] **Step 4: Jalankan, pastikan lulus**

Run: `node --test tests/integration.test.mjs`
Expected: semua test pass (termasuk 12 lama yang disesuaikan)
- [ ] **Step 5: Jalankan seluruh suite**

Run: `node --test tests/`
Expected: semua file test pass

---

### Task 3: Perbarui Apps Script

**Files:**
- Modify: `appsscript/notif-do.gs`

Perubahan:
- `kirimNotif`: response sukses sekarang bisa `{delivered:0, queued:1}` — kembalikan `'Tercatat (queued, dikirim saat online)'` bila `queued===1 && delivered===0`, `'Terkirim ke <id> (N koneksi)'` bila delivered>0. Hint 503 dihapus (offline tidak lagi 503); `allowOffline` tetap menjaga dari anomali tak terduga (503/5xx lain → throw).
- `kirimNotifMulti`: rekap 2 baris → `Terkirim online: a, b` / `Tercatat (agent offline): c` (yang offline ter-queue, pesan tidak hilang).
- Update komentar header: `C2` = daftar client; client offline tetap tercatat (antrean 1 pesan, TTL 24 jam).
- Apps Script V8: tetap gunakan style ES5-compatible (`var`, fungsi reguler) — konsisten dengan file sekarang.

- [ ] **Step 1: Edit `appsscript/notif-do.gs`**
- [ ] **Step 2: Verifikasi syntax**

Run (PowerShell): copy ke `.js` temp lalu `node --check`:
```powershell
$tmp = "$env:LOCALAPPDATA\Temp\opencode\notif-do-check.js"; Copy-Item "C:\Users\Fazriansyah\Project-AI\notif-do\appsscript\notif-do.gs" $tmp; node --check $tmp; Remove-Item $tmp
```
Expected: exit 0

---

### Task 4: Deploy produksi + verifikasi E2E

**Files:** tidak ada (operasional)

- [ ] **Step 1: Deploy**

Run: `cd C:\Users\Fazriansyah\Project-AI\notif-do; wrangler deploy`
Expected: `Deployed notif-do` + version ID baru. (Sudah di-approve user: "gas")
- [ ] **Step 2: Uji offline→queued**: stop agent (`Stop-Process notif-do-agent`), lalu `POST /send {"client_id":"pc-001","title":"Test Queue","message":"Pesan antre"}` → expect `200 {"ok":true,"delivered":0,"queued":1}`
- [ ] **Step 3: Uji flush**: start agent, tunggu connect, tanpa kirim apa-apa toast "Pesan antre" harus muncul (flush). Lalu `POST /send` biasa → `delivered:1`
- [ ] **Step 4: Opsi pengguna**: ingatkan untuk update `notif-do.gs` di Apps Script (replace isi file)
