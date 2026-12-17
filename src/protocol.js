/**
 * Aturan protokol yang dipakai bersama Worker & test.
 * Tidak memakai KV: token client ditandatangani HMAC, bukan disimpan.
 */

export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const TITLE_MAX_CHARS = 120;
export const MESSAGE_MAX_CHARS = 1000;
export const DEFAULT_TITLE = 'Notifikasi';
export const MAX_BODY_BYTES = 16 * 1024;
export const TOKEN_CONTEXT_PREFIX = 'notif-client:';

const encoder = new TextEncoder();

/** Jumlah code point Unicode (sama dengan `chars().count()` di Rust). */
export function charLength(value) {
  return [...String(value)].length;
}

export function isValidClientId(value) {
  return typeof value === 'string' && CLIENT_ID_RE.test(value);
}

/** Trim + lowercase; null jika tidak valid. */
export function normalizeClientId(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return CLIENT_ID_RE.test(value) ? value : null;
}

/**
 * Validasi body /send.
 * @returns {{ok: true, value: {clientId: string, title: string, message: string}} | {ok: false, error: string, detail?: string}}
 */
export function validateNotification(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload', detail: 'body harus objek JSON' };
  }

  const clientId = normalizeClientId(payload.client_id);
  if (!clientId) {
    return {
      ok: false,
      error: 'invalid_client_id',
      detail: 'client_id: huruf kecil/angka/-/_ maks 32 karakter, diawali huruf/angka',
    };
  }

  const rawTitle = payload.title == null ? '' : payload.title;
  if (typeof rawTitle !== 'string') {
    return { ok: false, error: 'invalid_payload', detail: 'title harus string' };
  }
  if (typeof payload.message !== 'string') {
    return { ok: false, error: 'invalid_payload', detail: 'message wajib string' };
  }

  const title = rawTitle.trim();
  if (charLength(title) > TITLE_MAX_CHARS) {
    return {
      ok: false,
      error: 'invalid_payload',
      detail: `title maksimal ${TITLE_MAX_CHARS} karakter`,
    };
  }

  const message = payload.message.trim();
  if (!message) {
    return { ok: false, error: 'invalid_payload', detail: 'message wajib diisi' };
  }
  if (charLength(message) > MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      error: 'invalid_payload',
      detail: `message maksimal ${MESSAGE_MAX_CHARS} karakter`,
    };
  }

  // app_id opsional: AppUserModelID Microsoft (misal "Microsoft.Office.Excel_8wekyb3d8bbwe!Microsoft.Excel")
  const rawAppId = payload.app_id == null ? '' : payload.app_id;
  if (typeof rawAppId !== 'string') {
    return { ok: false, error: 'invalid_payload', detail: 'app_id harus string' };
  }
  const appId = rawAppId.trim();
  if (charLength(appId) > 256) {
    return { ok: false, error: 'invalid_payload', detail: 'app_id maksimal 256 karakter' };
  }

  return {
    ok: true,
    value: { clientId, title: title || DEFAULT_TITLE, message, appId },
  };
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('base64url tidak valid');
  }
  const padded =
    value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

/** Token client: `<client_id>.<base64url(HMAC-SHA256(secret, "notif-client:" + client_id))>` */
export async function signClientToken(secret, clientId) {
  if (!isValidClientId(clientId)) throw new Error('client_id tidak valid');
  if (typeof secret !== 'string' || secret.length === 0) throw new Error('secret kosong');
  const key = await hmacKey(secret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(TOKEN_CONTEXT_PREFIX + clientId),
  );
  return `${clientId}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

/** @returns {Promise<string|null>} client_id jika token valid, null jika tidak. */
export async function verifyClientToken(token, secret) {
  if (typeof token !== 'string' || typeof secret !== 'string' || secret.length === 0) return null;
  if (token.length > 512) return null;

  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const clientId = token.slice(0, dot);
  const signaturePart = token.slice(dot + 1);
  if (!isValidClientId(clientId) || !/^[A-Za-z0-9_-]{43}$/.test(signaturePart)) return null;

  let signature;
  try {
    signature = base64UrlToBytes(signaturePart);
  } catch {
    return null;
  }
  if (signature.length !== 32) return null;

  try {
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      signature,
      encoder.encode(TOKEN_CONTEXT_PREFIX + clientId),
    );
    return valid ? clientId : null;
  } catch {
    return null;
  }
}
