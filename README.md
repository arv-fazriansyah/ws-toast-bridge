# notif-do (WS Toast Bridge)

Jembatan notifikasi Windows berbasis **Cloudflare Worker + Durable Object (DO)** dan **agent Rust**. Agent membuka koneksi **WebSocket keluar** ke Worker (tanpa port publik/tunnel), lalu menampilkan toast Windows saat ada notifikasi.

## Arsitektur
- `src/index.js` (Cloudflare Worker + DO `ClientSession`): routing, auth, antrian pesan, penyimpanan snapshot Dapodik.
- `agent/` (Rust, binary `notif-do-agent.exe`): koneksi WS ke Worker, tampilkan toast Windows, sync data Dapodik lokal saat connect/reconnect.
- 1 `client_id` = 1 Durable Object (`env.CLIENTS.getByName(client_id)`).
- State DO disimpan di SQLite DO (`new_sqlite_classes`), diakses via `this.state.storage.sql`.
- Tanpa KV, tanpa tunnel inbound.

## Alur notifikasi
1. Backend kirim `POST /send` (Bearer `WEBHOOK_TOKEN`).
2. Worker validasi payload lalu forward ke DO client.
3. DO kirim JSON ke koneksi WS aktif agent.
4. Agent tampilkan Windows toast.

Payload WS ke agent:
```json
{"title":"Notifikasi","message":"...","app_id":""}
```

Jika client offline: DO menyimpan **maks 1 pesan pending per client** (overwrite), TTL 24 jam (`src/pending.js`). Saat agent connect, pending dikirim lalu dihapus. Respons:
- online: `{"ok":true,"delivered":N}`
- offline (diantrekan): `{"ok":true,"delivered":0,"queued":1}`

## Alur Dapodik (tanpa polling)
- Agent membaca Web Service Lokal Dapodik via HTTP (`dapodik_base_url` + `dapodik_token`).
- Endpoint yang diambil saat WS connect/reconnect: `getSekolah`, `getPesertaDidik`, `getRombonganBelajar`, `getPTK`, `getPengguna`.
- Agent kirim ke Worker lewat WS yang sama: `{"type":"dapodik_sync","data":{...}}`.
- DO simpan snapshot terakhir per client (SQLite tabel `dapodik_snapshot`).
- Ambil snapshot: `GET /dapodik/latest?client_id=...` (Bearer `WEBHOOK_TOKEN`).

## Endpoint Worker
- `GET /health` (publik).
- `GET /admin` (GUI admin web; auth dilakukan di browser via token admin).
- `GET /ws` (upgrade WebSocket, header `Authorization: Bearer <client_token>`).
- `POST /send` (Bearer `WEBHOOK_TOKEN`) body `{"client_id","title?","message","app_id?"}`.
- `GET /status?client_id=...` (Bearer `WEBHOOK_TOKEN`).
- `GET /dapodik/latest?client_id=...` (Bearer `WEBHOOK_TOKEN`).
- `POST /admin/token` (Bearer `WEBHOOK_TOKEN`) body `{"client_id"}` -> mint token client.
- `POST /admin/client/revoke` (Bearer `WEBHOOK_TOKEN`) body `{"client_id","revoke":true|false,"clear"?:boolean}`.
- `POST /enroll` body `{"client_id","enroll_code"}` -> mint token client (butuh secret `ENROLL_CODE`).

Admin API (Bearer `WEBHOOK_TOKEN`):
- `GET /admin/api/clients` -> list registry + status online/revoked.
- `POST /admin/api/clients` body `{"client_id"}` -> buat/mint token.
- `GET /admin/api/clients/:id` -> detail + status + info snapshot Dapodik.
- `POST /admin/api/clients/:id/revoke` body `{"revoke":true|false,"clear"?:boolean}`.
- `POST /admin/api/clients/:id/clear` -> hapus pending+snapshot DO.
- `DELETE /admin/api/clients/:id?clear=1` -> hapus dari registry (opsional clear data DO).

Catatan: `/send`, `/status`, `/dapodik/latest`, dan `/admin/api/*` memerlukan Bearer auth; `/ws` tanpa header Upgrade mengembalikan 426.

## Admin GUI
- Buka `https://<worker>/admin`.
- Masukkan `WEBHOOK_TOKEN` di halaman (disimpan di `sessionStorage` browser, dipakai sebagai Bearer ke API admin).
- Fitur: list client, buat token/lisensi, detail, kirim pesan, revoke/unrevoke, clear data, hapus dari registry.
- Registry client terpusat disimpan di DO singleton `__registry__` (binding DO yang sama). Client dicatat saat mint token admin, enroll, atau koneksi WS berhasil.

## Admin GUI
- Buka `https://<worker>/admin`.
- Masukkan `WEBHOOK_TOKEN` di halaman (disimpan di `sessionStorage` browser, dipakai sebagai Bearer ke API admin).
- Fitur: list client, buat token/lisensi, detail, kirim pesan, revoke/unrevoke, clear data, hapus dari registry.
- Registry client terpusat disimpan di DO singleton `__registry__` (binding DO yang sama). Client dicatat saat mint token admin, enroll, atau koneksi WS berhasil.

## Auth / token
- `WEBHOOK_TOKEN`: secret Worker untuk endpoint backend/admin.
- `AGENT_SECRET`: secret Worker untuk tanda tangan token client (HMAC-SHA256, format `<client_id>.<base64url(signature)>`).
- `ENROLL_CODE`: secret Worker untuk endpoint `/enroll`.
- Generate token manual:
  ```powershell
  cd C:\Users\Fazriansyah\Project-AI\notif-do
  node scripts/make-token.mjs <client_id>
  ```

Jangan commit/print secret. `.dev.vars` hanya lokal (gitignored). Token client bersifat stateless; revoke dilakukan dengan flag `revoked` di DO client (WS connect ditolak 403). Catatan: token client bersifat stateless; "revoke" dilakukan dengan flag revoked di DO client (koneksi WS ditolak 403).

## Konfigurasi agent (`client.json`)
Lokasi dibaca: folder exe → parent exe → `%TEMP%\notif-do\client.json` → `CARGO_MANIFEST_DIR/../client.json`. Env override tersedia.

```json
{
  "worker_url": "https://notif-do.arvib-fazriansyah.workers.dev",
  "client_token": "<TOKEN>",
  "app_id": "Microsoft.Office.EXCEL.EXE.15",
  "dapodik_base_url": "http://localhost:5774/WebService",
  "dapodik_token": "<TOKEN_DAPODIK>"
}
```

Env: `NOTIF_WORKER_URL`, `NOTIF_CLIENT_TOKEN`, `NOTIF_APP_ID`, `DAPODIK_BASE_URL`, `DAPODIK_TOKEN`, `NOTIF_ENROLL_CODE`, `NOTIF_LICENSE`.

`app_id` adalah Windows AppUserModelID untuk icon toast (default Excel 2016+ `.EXE.15`).

## Menjalankan agent
```powershell
# aktivasi interaktif (double-click juga bisa)
.\notif-do-agent.exe

# aktivasi via argumen (token per-PC atau kode enroll)
.\notif-do-agent.exe --license "<TOKEN_ATAU_KODE_ENROLL>"

# enroll eksplisit
.\notif-do-agent.exe --enroll "<KODE_ENROLL>"
```

Perilaku aktivasi:
- Jika config sudah ada: argumen `--license/--enroll` tidak menimpa; agent langsung jalan.
- Jika config belum ada: token/kode dipakai untuk aktivasi, config disimpan ke `%TEMP%\notif-do\client.json`.
- Agent reconnect otomatis saat koneksi putus.

Hidden/autostart Windows: gunakan `dist/jalankan-agent.vbs` (menjalankan exe dari folder yang sama, window tersembunyi) dan taruh shortcut-nya di Startup (`shell:startup`).

## Build & test
Worker (Node):
```powershell
cd C:\Users\Fazriansyah\Project-AI\notif-do
node --test tests/pending.test.mjs tests/protocol.test.mjs
node --test tests/integration.test.mjs
```

Agent (Rust):
```powershell
cd C:\Users\Fazriansyah\Project-AI\notif-do\agent
$env:PATH="$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo test
$env:RUSTFLAGS="-C target-feature=+crt-static"; cargo build --release
```
Binary release: `agent/target/release/notif-do-agent.exe` (copy ke `dist/` bila perlu).

## Deploy / secrets (manual, perlu persetujuan)
```powershell
cd C:\Users\Fazriansyah\Project-AI\notif-do
wrangler secret put WEBHOOK_TOKEN
wrangler secret put AGENT_SECRET
wrangler secret put ENROLL_CODE
wrangler deploy
```

Jangan push/deploy tanpa persetujuan eksplisit. Sebelum push, buat backup lokal di luar repo.

## Catatan penting
- `dist/`, `.dev.vars`, `agent/client.json`, log, dan `secrets.json` di-ignore (`.gitignore`).
- Dapodik lokal adalah HTTP lokal (bukan WebSocket). Asumsi auth saat ini: `Authorization: Bearer <dapodik_token>`; sesuaikan bila instalasi Dapodik berbeda.
- Integrasi Dapodik mengirim snapshot saat connect/reconnect saja (tanpa polling). Perubahan di tengah sesi butuh reconnect/trigger baru.
- Worker produksi: `https://notif-do.arvib-fazriansyah.workers.dev`.
