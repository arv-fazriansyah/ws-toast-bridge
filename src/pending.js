/** Batas usia pesan pending sebelum dibuang saat flush: 24 jam. */
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Pesan pending masih segar jika usianya < ttlMs.
 * @param {number} queuedAtMs timestamp penyimpanan
 * @param {number} nowMs timestamp saat flush
 * @param {number} [ttlMs] default PENDING_TTL_MS
 * @returns {boolean}
 */
export function isPendingFresh(queuedAtMs, nowMs, ttlMs = PENDING_TTL_MS) {
  return nowMs - queuedAtMs < ttlMs;
}
