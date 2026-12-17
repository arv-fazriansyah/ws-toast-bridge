/**
 * notif-do.gs â€” Kirim notifikasi Windows dari Google Sheets (sistem Durable Object).
 *
 * Pasang: Google Sheets > Extensions > Apps Script > file baru > tempel > Save.
 *
 * Sumber data (sheet "KIRIM PESAN"):
 *   A2 = Judul (opsional, maks 120)
 *   B2 = Isi Pesan (wajib, maks 1000)
 *   C2 = Client ID, boleh banyak dipisah koma (opsional, default pc-001)
 *      Contoh: "pc-001,pc-kantor,pc-003"
 *      Client offline tetap tercatat (antrean 1 pesan, TTL 24 jam) dan akan
 *      terkirim otomatis saat agent online lagi.
 *
 * Peringatan: WEBHOOK_TOKEN ditulis langsung di bawah.
 * Jangan bagikan/men-share script atau spreadsheet ini ke orang lain.
 */

const WORKER_URL = 'https://notif-do.arvib-fazriansyah.workers.dev/send';
const WEBHOOK_TOKEN = 'PASTE_WEBHOOK_TOKEN_DI_SINI';
const SHEET_NAME = 'KIRIM PESAN';
const DEFAULT_CLIENT_ID = 'pc-001';
const TITLE_MAX = 120;
const MESSAGE_MAX = 1000;

/** Aksi menu: baca A2 (judul), B2 (pesan), C2 (daftar client) lalu kirim ke semua. */
function kirimPesanDariSheet() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    ui.alert('Gagal', 'Sheet "' + SHEET_NAME + '" tidak ditemukan.', ui.ButtonSet.OK);
    return;
  }

  const judul = String(sheet.getRange('A2').getDisplayValue() || '').trim();
  const pesan = String(sheet.getRange('B2').getDisplayValue() || '').trim();
  const clientRaw = String(sheet.getRange('C2').getDisplayValue() || '').trim();
  const clients = parseClientList(clientRaw);

  try {
    const hasil = kirimNotifMulti(judul, pesan, clients);
    ui.alert('Notif PC', hasil, ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('Gagal mengirim notif', String((err && err.message) || err), ui.ButtonSet.OK);
  }
}

/**
 * Pecah string "a,b, c" jadi daftar client_id unik, valid, huruf kecil.
 * Kosong -> default pc-001.
 * @param {string} raw
 * @return {string[]}
 */
function parseClientList(raw) {
  const items = (raw || '')
    .split(',')
    .map(function (s) { return s.trim().toLowerCase(); })
    .filter(function (s) { return s.length > 0; });
  if (items.length === 0) return [DEFAULT_CLIENT_ID];
  for (var i = 0; i < items.length; i++) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(items[i])) {
      throw new Error('client_id tidak valid: "' + items[i] + '" (huruf kecil/angka/-/_ , maks 32)');
    }
  }
  return Array.from(new Set(items));
}

/**
 * Kirim ke banyak client. Semua tercatat: yang online langsung terkirim,
 * yang offline diantre (1 pesan, TTL 24 jam) dan dikirim saat agent online.
 * Error 401/4xx/5xx sistemik menghentikan proses.
 * @param {string} judul
 * @param {string} pesan
 * @param {string[]} clients
 * @return {string} rekap hasil
 */
function kirimNotifMulti(judul, pesan, clients) {
  var online = [];
  var queued = [];

  for (var i = 0; i < clients.length; i++) {
    var c = clients[i];
    var hasil = kirimNotif(judul, pesan, c);
    if (hasil === 'queued') {
      queued.push(c);
    } else {
      online.push(c);
    }
  }

  var rekap = [];
  rekap.push('Terkirim (online): ' + (online.length ? online.join(', ') : 'tidak ada'));
  if (queued.length > 0) {
    rekap.push('Tercatat antre (offline, dikirim saat online): ' + queued.join(', '));
  }
  return rekap.join('\n');
}

/**
 * Kirim notifikasi ke 1 PC lewat Cloudflare Worker (Durable Object).
 * @param {string} judul     opsional, maks 120 karakter (kosong -> "Notifikasi")
 * @param {string} pesan     wajib, maks 1000 karakter
 * @param {string} clientId  client_id target
 * @return {string} "sent" atau "queued"
 */
function kirimNotif(judul, pesan, clientId) {
  const title = String(judul || '').trim();
  const message = String(pesan || '').trim();
  const client_id = String(clientId || DEFAULT_CLIENT_ID).trim();

  if (!message) throw new Error('Isi pesan (B2) tidak boleh kosong.');
  if (title.length > TITLE_MAX) throw new Error('Judul (A2) maksimal ' + TITLE_MAX + ' karakter.');
  if (message.length > MESSAGE_MAX) throw new Error('Isi pesan (B2) maksimal ' + MESSAGE_MAX + ' karakter.');

  const response = UrlFetchApp.fetch(WORKER_URL, {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    headers: { Authorization: 'Bearer ' + WEBHOOK_TOKEN },
    payload: JSON.stringify({ client_id: client_id, title: title, message: message }),
    muteHttpExceptions: true,
  });

  const code = response.getResponseCode();
  const text = response.getContentText();

  if (code !== 200) {
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      detail = parsed.error || parsed.detail || text;
    } catch (e) {
      // biarkan teks mentah
    }
    let hint = '';
    if (code === 401) hint = ' (WEBHOOK_TOKEN salah)';
    if (code === 503) hint = ' (agent di ' + client_id + ' tidak online)';
    throw new Error('Gagal ' + code + ': ' + detail + hint);
  }

  var parsedOk = {};
  try { parsedOk = JSON.parse(text); } catch (e) { /* abaikan */ }
  if (parsedOk.queued === 1 && (parsedOk.delivered === 0 || !parsedOk.delivered)) {
    return 'queued';
  }
  return 'sent';
}

