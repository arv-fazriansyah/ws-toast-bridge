import { validateNotification, verifyClientToken, DEFAULT_TITLE, MESSAGE_MAX_CHARS, TITLE_MAX_CHARS } from './protocol.js';
import { PENDING_TTL_MS, isPendingFresh } from './pending.js';

export class ClientSession {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async setup(storage, env) {
    // Tabel dibuat di sini (sekali per instance). Akses di handler tetap via
    // this.state.storage.sql karena instance di-reinit saat hibernation.
    if (storage?.sql) {
      storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS pending (
           slot INTEGER PRIMARY KEY CHECK (slot = 1),
           payload TEXT NOT NULL,
           queued_at INTEGER NOT NULL
         )`,
      );
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const headers = request.headers;

    // Internal API calls (from Worker entry point)
    if (url.pathname.startsWith('/internal/')) {
      return this.handleInternalRequest(request, url);
    }

    // WebSocket upgrade
    if (headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      return this.handleWebSocketUpgrade(request);
    }

    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }

  handleInternalRequest(request, url) {
    if (request.method === 'POST' && url.pathname === '/internal/send') {
      return this.internalSend(request);
    }
    if (request.method === 'GET' && url.pathname === '/internal/status') {
      return this.internalStatus();
    }
    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }

  handleWebSocketUpgrade(request) {
    const auth = request.headers.get('authorization');
    const token = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : null;

    if (!token) {
      return new Response('Unauthorized', { status: 401 });
    }

    const clientId = this.getClientIdFromToken(token);
    if (!clientId) {
      return new Response('Invalid token', { status: 401 });
    }

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    // Terima WebSocket dengan hibernation
    this.state.acceptWebSocket(server);

    // Hibernation support - simpan clientId di attachment
    server.serializeAttachment({ clientId });

    // Flush pesan pending (jika ada, masih segar) segera setelah accept.
    this.flushPending(server);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  flushPending(server) {
    const sql = this.state.storage.sql;
    if (!sql) return;
    sql.exec(`CREATE TABLE IF NOT EXISTS pending (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      payload TEXT NOT NULL,
      queued_at INTEGER NOT NULL
    )`);
    const rows = sql.exec('SELECT payload, queued_at FROM pending LIMIT 1').toArray();
    if (!rows || rows.length === 0) return;
    const row = rows[0];
    sql.exec('DELETE FROM pending');
    if (isPendingFresh(row.queued_at, Date.now(), PENDING_TTL_MS)) {
      server.send(row.payload);
    }
  }

  getClientIdFromToken(token) {
    const dot = token.indexOf('.');
    return dot > 0 ? token.slice(0, dot) : null;
  }

  async internalSend(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: 'invalid_json' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }

    const { title, message, appId } = body;
    const payload = JSON.stringify({ title, message, app_id: appId || '' });

    // Kirim ke semua WebSocket aktif via getWebSockets() (hibernation-safe)
    const websockets = this.state.getWebSockets();
    
    // Jika tidak ada WebSocket aktif, client offline -> antre 1 pesan (overwrite)
    if (websockets.length === 0) {
      const sql = this.state.storage.sql;
      if (sql) {
        sql.exec(`CREATE TABLE IF NOT EXISTS pending (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          payload TEXT NOT NULL,
          queued_at INTEGER NOT NULL
        )`);
        sql.exec('INSERT OR REPLACE INTO pending (slot, payload, queued_at) VALUES (1, ?, ?)', payload, Date.now());
        return new Response(JSON.stringify({ ok: true, delivered: 0, queued: 1 }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'client_offline' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }

    let delivered = 0;
    for (const ws of websockets) {
      try {
        ws.send(payload);
        delivered += 1;
      } catch {
        // sesi mungkin sudah tidak valid
      }
    }
    return new Response(JSON.stringify({ ok: true, delivered }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  async internalStatus() {
    const websockets = this.state.getWebSockets();
    const online = websockets.length > 0;
    return new Response(JSON.stringify({ online, connections: websockets.length }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  // WebSocket event handlers (hibernation API)
  async webSocketMessage(ws, message) {
    // Client biasanya tidak mengirim pesan, tapi kalau kirim bisa di-log
    console.log('[DO] received message:', message);
  }

  async webSocketClose(ws, code, reason, wasClean) {
    // Tidak perlu cleanup manual - getWebSockets() otomatis mengelola
    const attachment = ws.deserializeAttachment();
    if (attachment?.clientId) {
      console.log(`[DO] client ${attachment.clientId} disconnected`);
    }
  }

  async webSocketError(ws, error) {
    console.error('[DO] WebSocket error:', error);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const headers = request.headers;

    // GET /health (publik, tidak butuh auth)
    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, service: 'notif-do' }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // WebSocket upgrade: /ws
    if (url.pathname === '/ws') {
      if (headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Upgrade Required', {
          status: 426,
          headers: { 'Content-Type': 'text/plain' },
        });
      }

      const auth = headers.get('authorization');
      const token = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : null;

      if (!token) {
        return new Response('Unauthorized', { status: 401 });
      }

      // Verifikasi token client (HMAC)
      const clientId = await verifyClientToken(token, env.AGENT_SECRET);
      if (!clientId) {
        return new Response('Invalid token', { status: 401 });
      }

      // Dapatkan stub DO untuk client_id ini
      const stub = env.CLIENTS.getByName(clientId);

      // Proxy upgrade request ke DO
      return stub.fetch(request);
    }

    // POST /send, GET /status: butuh backend token
    const auth = headers.get('authorization');
    const token = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : null;

    if (!token || !env.WEBHOOK_TOKEN || token !== env.WEBHOOK_TOKEN) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }

    // POST /send
    if (request.method === 'POST' && url.pathname === '/send') {
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: 'invalid_json' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Validasi body (ukuran batas manual)
      const contentLength = headers.get('content-length');
      if (contentLength && parseInt(contentLength, 10) > 16 * 1024) {
        return new Response(JSON.stringify({ error: 'payload_too_large' }), {
          status: 413,
          headers: { 'content-type': 'application/json' },
        });
      }

      const validated = validateNotification(body);
      if (!validated.ok) {
        return new Response(JSON.stringify({ error: validated.error, detail: validated.detail }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }

      const { clientId, title, message, appId } = validated.value;
      const stub = env.CLIENTS.getByName(clientId);

      const result = await stub.fetch(new Request(new URL('/internal/send', url.origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, message, appId }),
      }));

      return result;
    }

    // GET /status
    if (request.method === 'GET' && url.pathname === '/status') {
      const clientId = url.searchParams.get('client_id');
      if (!clientId) {
        return new Response(JSON.stringify({ error: 'client_id wajib' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }

      const normalized = this.normalizeClientId(clientId);
      if (!normalized) {
        return new Response(JSON.stringify({ error: 'invalid_client_id' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }

      const stub = env.CLIENTS.getByName(normalized);
      const result = await stub.fetch(new Request(new URL('/internal/status', url.origin)));
      return result;
    }

    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  },

  normalizeClientId(raw) {
    if (typeof raw !== 'string') return null;
    const value = raw.trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value) ? value : null;
  },
};
