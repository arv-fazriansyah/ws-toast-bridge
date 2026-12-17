# Desain: Antrean 1 Pesan Per Client (Durable Object)

Tanggal: 2026-12-18
Proyek: notif-do

## Intent & Why
Saat ini `/send` ke client offline → 503, pesan hilang. Pengguna ingin
pesannya tetap tercatat: saat agent connect lagi, pesan terakhir sampai.
Pilihan user: antrean maksimal **1 pesan** per client (pesan terbaru menang).

## Goals
- Pesan offline tidak hilang: dikirim saat agent connect berikutnya.
- Behavior online tidak berubah (langsung delivered, respons sama).
- Implementasi tetap di DO (SQLite), tanpa KV.

## Non-goals
- Antrean berbatas banyak (user pilih 1).
- Retry berkala / kirim ulang jika flush gagal di client (flush sekali saat
  connect; jika WS putus di tengah flush, pesan dihapus tetap — trade-off
  sederhana, diterima).
- Konfigurasi TTL per tenant.

## Keputusan Desain
1. **Slot pending per client** di SQLite DO:
   `CREATE TABLE IF NOT EXISTS pending (client_id TEXT PRIMARY KEY, payload TEXT NOT NULL, queued_at INTEGER NOT NULL)`
   (client_id adalah nama DO, jadi cukup 1 baris per DO — PRIMARY KEY tidak
   wajib, tetap disimpan untuk kejelasan).
2. **Semantik overwrite**: `/send` saat offline → `INSERT OR REPLACE` →
   response `200 {"ok":true,"delivered":0,"queued":1}`. Tidak ada lagi 503
   untuk client offline.
3. **TTL 24 jam**: saat flush, payload dengan `queued_at` lebih lama dari
   24 jam dibuang, slot dihapus. Nilai 24 jam konstan di kode
   (`PENDING_TTL_MS`), bisa di-adjust satu baris.
4. **Flush saat WS connect**: setelah `acceptWebSocket`, jika ada pending
   (dan belum basi), kirim dulu pesan pending di urutan pertama, lalu hapus
   slot. Setelah flush, jalur normal.
5. **Response `/send` online**: tetap `{"ok":true,"delivered":N}` (N = jumlah
   koneksi aktif). Field `queued` tidak ada (nol).
6. **Apps Script**: hint 503 jadi tidak relevan untuk offline (tapi tetap
   ditangani kalau masih muncul, mis. DO error). Logika `allowOffline`
   dihapus dari `notif-do.gs` karena 503 tidak terjadi lagi saat offline;
   rekap alert jadi "semua tercatat (online: X, queued: Y)".

## Efek Samping yang Diketahui
- PC yang mati 2 hari → pesan >24 jam basi dibuang, tidak dikirim.
- Multi-koneksi (agent double-start) → pesan pending terkirim ke semua
  koneksi aktif saat connect (konsisten dengan perilaku online).

## Bagian untuk Builder
- Skema SQLite dibuat di `setup()` DO (migrasi wrangler sudah ada
  `new_sqlite_classes=["ClientSession"]`; tambah CREATE TABLE IF NOT EXISTS
  di `setup()` agar aman tanpa migrasi baru).
- Uji TDD: gagal dulu, lalu implementasi.
