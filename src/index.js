import { validateNotification, verifyClientToken, signClientToken, normalizeClientId, DEFAULT_TITLE, MESSAGE_MAX_CHARS, TITLE_MAX_CHARS } from './protocol.js';
import { PENDING_TTL_MS, isPendingFresh } from './pending.js';
import { ADMIN_HTML } from './admin-html.js';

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
    if (request.method === 'GET' && url.pathname === '/internal/dapodik/latest') {
      return this.internalDapodikLatest();
    }
    if (request.method === 'POST' && url.pathname === '/internal/admin/revoke') {
      return this.internalRevoke(request);
    }
    if (url.pathname.startsWith('/internal/registry/')) {
      return this.handleRegistry(request, url);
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
    let revoked = false;
    const sql = this.state.storage.sql;
    if (sql) {
      sql.exec(`CREATE TABLE IF NOT EXISTS client_flags (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`);
      const rows = sql.exec("SELECT value FROM client_flags WHERE key = 'revoked' LIMIT 1").toArray();
      revoked = rows && rows.length > 0 && rows[0].value === '1';
    }
    return new Response(JSON.stringify({ online, connections: websockets.length, revoked }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  async internalDapodikLatest() {
    const sql = this.state.storage.sql;
    if (!sql) {
      return new Response(JSON.stringify({ ok: true, data: null, updated_at: null }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS dapodik_snapshot (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    const rows = sql.exec('SELECT data, updated_at FROM dapodik_snapshot LIMIT 1').toArray();
    if (!rows || rows.length === 0) {
      return new Response(JSON.stringify({ ok: true, data: null, updated_at: null }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    let data = null;
    try { data = JSON.parse(rows[0].data); } catch { data = null; }
    return new Response(JSON.stringify({ ok: true, data, updated_at: rows[0].updated_at }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  async internalRevoke(request) {
    let body;
    try { body = await request.json(); } catch { body = {}; }
    const revoke = body?.revoke !== false;
    const clear = !!body?.clear;
    const sql = this.state.storage.sql;
    if (!sql) return new Response(JSON.stringify({ ok: false, error: 'no_sql' }), { status: 500, headers: { 'content-type': 'application/json' } });

    sql.exec(`CREATE TABLE IF NOT EXISTS client_flags (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
    if (revoke) {
      sql.exec("INSERT OR REPLACE INTO client_flags (key, value) VALUES ('revoked', '1')");
      // close active websockets
      for (const ws of this.state.getWebSockets()) {
        try { ws.close(1008, 'revoked'); } catch {}
      }
    } else {
      sql.exec("DELETE FROM client_flags WHERE key = 'revoked'");
    }

    if (clear) {
      sql.exec(`CREATE TABLE IF NOT EXISTS pending (slot INTEGER PRIMARY KEY CHECK (slot = 1), payload TEXT NOT NULL, queued_at INTEGER NOT NULL)`);
      sql.exec('DELETE FROM pending');
      sql.exec(`CREATE TABLE IF NOT EXISTS dapodik_snapshot (slot INTEGER PRIMARY KEY CHECK (slot = 1), data TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
      sql.exec('DELETE FROM dapodik_snapshot');
    }

    return new Response(JSON.stringify({ ok: true, revoked: revoke, cleared: clear }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  ensureRegistry(sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS clients (
      client_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER,
      note TEXT NOT NULL DEFAULT ''
    )`);
  }

  async handleRegistry(request, url) {
    const sql = this.state.storage.sql;
    if (!sql) return new Response(JSON.stringify({ ok: false, error: 'no_sql' }), { status: 500, headers: { 'content-type': 'application/json' } });
    this.ensureRegistry(sql);

    if (request.method === 'POST' && url.pathname === '/internal/registry/upsert') {
      let body; try { body = await request.json(); } catch { body = {}; }
      const clientId = typeof body.client_id === 'string' ? body.client_id : '';
      if (!clientId) return new Response(JSON.stringify({ error: 'invalid_client_id' }), { status: 400, headers: { 'content-type': 'application/json' } });
      const source = typeof body.source === 'string' ? body.source : 'unknown';
      const now = Date.now();
      const lastSeen = typeof body.last_seen_at === 'number' ? body.last_seen_at : (body.touch_last_seen ? now : null);
      const existing = sql.exec('SELECT client_id, created_at, note FROM clients WHERE client_id = ? LIMIT 1', clientId).toArray();
      if (!existing || existing.length === 0) {
        sql.exec('INSERT INTO clients (client_id, created_at, source, revoked, last_seen_at, note) VALUES (?, ?, ?, 0, ?, ?)', clientId, now, source, lastSeen, '');
      } else {
        if (lastSeen !== null) {
          sql.exec('UPDATE clients SET source = ?, last_seen_at = ? WHERE client_id = ?', source, lastSeen, clientId);
        } else {
          sql.exec('UPDATE clients SET source = ? WHERE client_id = ?', source, clientId);
        }
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    }

    if (request.method === 'GET' && url.pathname === '/internal/registry/list') {
      const rows = sql.exec('SELECT client_id, created_at, source, revoked, last_seen_at, note FROM clients ORDER BY created_at DESC').toArray();
      return new Response(JSON.stringify({ ok: true, clients: rows || [] }), { headers: { 'content-type': 'application/json' } });
    }

    if (request.method === 'GET' && url.pathname === '/internal/registry/get') {
      const clientId = url.searchParams.get('client_id') || '';
      const rows = sql.exec('SELECT client_id, created_at, source, revoked, last_seen_at, note FROM clients WHERE client_id = ? LIMIT 1', clientId).toArray();
      const client = rows && rows[0] ? rows[0] : null;
      return new Response(JSON.stringify({ ok: true, client }), { headers: { 'content-type': 'application/json' } });
    }

    if (request.method === 'POST' && url.pathname === '/internal/registry/delete') {
      let body; try { body = await request.json(); } catch { body = {}; }
      const clientId = typeof body.client_id === 'string' ? body.client_id : '';
      sql.exec('DELETE FROM clients WHERE client_id = ?', clientId);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    }

    if (request.method === 'POST' && url.pathname === '/internal/registry/note') {
      let body; try { body = await request.json(); } catch { body = {}; }
      const clientId = typeof body.client_id === 'string' ? body.client_id : '';
      const note = typeof body.note === 'string' ? body.note.slice(0, 200) : '';
      sql.exec('UPDATE clients SET note = ? WHERE client_id = ?', note, clientId);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    }

    if (request.method === 'POST' && url.pathname === '/internal/registry/set_revoked') {
      let body; try { body = await request.json(); } catch { body = {}; }
      const clientId = typeof body.client_id === 'string' ? body.client_id : '';
      const revoked = body.revoked ? 1 : 0;
      sql.exec('UPDATE clients SET revoked = ? WHERE client_id = ?', revoked, clientId);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    }

    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }

  // WebSocket event handlers (hibernation API)
  async webSocketMessage(ws, message) {
    let data;
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!data || data.type !== 'dapodik_sync') return;

    const snapshot = data.data;
    if (!snapshot || typeof snapshot !== 'object') return;

    const sql = this.state.storage.sql;
    if (!sql) return;
    sql.exec(`CREATE TABLE IF NOT EXISTS dapodik_snapshot (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    sql.exec(
      'INSERT OR REPLACE INTO dapodik_snapshot (slot, data, updated_at) VALUES (1, ?, ?)',
      JSON.stringify(snapshot),
      Date.now(),
    );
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

    const registryStub = () => env.CLIENTS.getByName('__registry__');
    const registryUpsert = async (clientId, source, touchLastSeen=false) => {
      try {
        await registryStub().fetch(new Request(new URL('/internal/registry/upsert', url.origin), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, source, touch_last_seen: touchLastSeen, last_seen_at: touchLastSeen ? Date.now() : undefined }),
        }));
      } catch {}
    };

    // GET /health (publik, tidak butuh auth)
    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, service: 'notif-do' }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // GET /admin (GUI)
    if (request.method === 'GET' && url.pathname === '/admin') {
      return new Response(ADMIN_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    // POST /admin/token: admin (Bearer WEBHOOK_TOKEN) -> mint client_token
    if (request.method === 'POST' && url.pathname === '/admin/token') {
      const auth = request.headers.get('authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!env.WEBHOOK_TOKEN || token !== env.WEBHOOK_TOKEN) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: 'invalid_json' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const clientId = normalizeClientId(body?.client_id);
      if (!clientId) {
        return new Response(JSON.stringify({ error: 'invalid_client_id' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const signed = await signClientToken(env.AGENT_SECRET, clientId);
      await registryUpsert(clientId, 'admin', false);
      return new Response(JSON.stringify({ ok: true, client_id: clientId, token: signed }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // Admin API (Bearer WEBHOOK_TOKEN)
    if (url.pathname.startsWith('/admin/api/')) {
      const auth = request.headers.get('authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!env.WEBHOOK_TOKEN || token !== env.WEBHOOK_TOKEN) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }

      // GET /admin/api/clients
      if (request.method === 'GET' && url.pathname === '/admin/api/clients') {
        const r = await registryStub().fetch(new Request(new URL('/internal/registry/list', url.origin)));
        const j = await r.json();
        const clients = [];
        for (const c of (j.clients || [])) {
          let online = false, revoked = !!c.revoked;
          try {
            const st = await env.CLIENTS.getByName(c.client_id).fetch(new Request(new URL('/internal/status', url.origin)));
            if (st.ok) { const sj = await st.json(); online = !!sj.online; revoked = !!sj.revoked; }
          } catch {}
          clients.push({ ...c, revoked, online });
        }
        return new Response(JSON.stringify({ ok: true, clients }), { headers: { 'content-type': 'application/json' } });
      }

      // POST /admin/api/clients (create/mint)
      if (request.method === 'POST' && url.pathname === '/admin/api/clients') {
        let body; try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: 'invalid_json' }), { status: 400, headers: { 'content-type': 'application/json' } }); }
        const clientId = normalizeClientId(body?.client_id);
        if (!clientId) return new Response(JSON.stringify({ error: 'invalid_client_id' }), { status: 400, headers: { 'content-type': 'application/json' } });
        const signed = await signClientToken(env.AGENT_SECRET, clientId);
        await registryUpsert(clientId, 'admin', false);
        return new Response(JSON.stringify({ ok: true, client_id: clientId, token: signed }), { headers: { 'content-type': 'application/json' } });
      }

      // /admin/api/clients/:id...
      const m = url.pathname.match(/^\/admin\/api\/clients\/([^/]+)(?:\/(revoke|clear))?$/);
      if (m) {
        const clientId = normalizeClientId(decodeURIComponent(m[1]));
        const action = m[2] || '';
        if (!clientId) return new Response(JSON.stringify({ error: 'invalid_client_id' }), { status: 400, headers: { 'content-type': 'application/json' } });

        if (request.method === 'GET' && !action) {
          const gr = await registryStub().fetch(new Request(new URL('/internal/registry/get?client_id='+encodeURIComponent(clientId), url.origin)));
          const gj = await gr.json();
          const st = await env.CLIENTS.getByName(clientId).fetch(new Request(new URL('/internal/status', url.origin)));
          const sj = st.ok ? await st.json() : {};
          const dr = await env.CLIENTS.getByName(clientId).fetch(new Request(new URL('/internal/dapodik/latest', url.origin)));
          const dj = dr.ok ? await dr.json() : {};
          return new Response(JSON.stringify({ ok: true, client: gj.client, status: sj, dapodik: { has_data: !!dj.data, updated_at: dj.updated_at || null } }), { headers: { 'content-type': 'application/json' } });
        }

        if (request.method === 'POST' && action === 'revoke') {
          let body; try { body = await request.json(); } catch { body = {}; }
          const revoke = body?.revoke !== false;
          const res = await env.CLIENTS.getByName(clientId).fetch(new Request(new URL('/internal/admin/revoke', url.origin), {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ revoke, clear: !!body?.clear }),
          }));
          const j = await res.json();
          await registryUpsert(clientId, 'admin', false);
          await registryStub().fetch(new Request(new URL('/internal/registry/set_revoked', url.origin), {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ client_id: clientId, revoked: revoke ? 1 : 0 }),
          }));
          return new Response(JSON.stringify({ ...j, client_id: clientId }), { status: res.status, headers: { 'content-type': 'application/json' } });
        }

        if (request.method === 'POST' && action === 'clear') {
          const res = await env.CLIENTS.getByName(clientId).fetch(new Request(new URL('/internal/admin/revoke', url.origin), {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ revoke: false, clear: true }),
          }));
          const j = await res.json();
          return new Response(JSON.stringify({ ...j, client_id: clientId }), { status: res.status, headers: { 'content-type': 'application/json' } });
        }

        if (request.method === 'DELETE' && !action) {
          const clear = url.searchParams.get('clear') === '1';
          if (clear) {
            await env.CLIENTS.getByName(clientId).fetch(new Request(new URL('/internal/admin/revoke', url.origin), {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ revoke: false, clear: true }),
            }));
          }
          await registryStub().fetch(new Request(new URL('/internal/registry/delete', url.origin), {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ client_id: clientId }),
          }));
          return new Response(JSON.stringify({ ok: true, client_id: clientId, deleted: true }), { headers: { 'content-type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }

    // POST /admin/client/revoke: revoke/clear client (Bearer WEBHOOK_TOKEN)
    if (request.method === 'POST' && url.pathname === '/admin/client/revoke') {
      const auth = request.headers.get('authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!env.WEBHOOK_TOKEN || token !== env.WEBHOOK_TOKEN) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      let body;
      try { body = await request.json(); } catch {
        return new Response(JSON.stringify({ error: 'invalid_json' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      const clientId = normalizeClientId(body?.client_id);
      if (!clientId) {
        return new Response(JSON.stringify({ error: 'invalid_client_id' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      const stub = env.CLIENTS.getByName(clientId);
      const revoke = body?.revoke !== false;
      const res = await stub.fetch(new Request(new URL('/internal/admin/revoke', url.origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revoke, clear: !!body?.clear }),
      }));
      const j = await res.json();
      try {
        await registryStub().fetch(new Request(new URL('/internal/registry/upsert', url.origin), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, source: 'admin', touch_last_seen: false }),
        }));
        await registryStub().fetch(new Request(new URL('/internal/registry/set_revoked', url.origin), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, revoked: revoke ? 1 : 0 }),
        }));
      } catch {}
      return new Response(JSON.stringify({ ...j, client_id: clientId }), { status: res.status, headers: { 'content-type': 'application/json' } });
    }

    // POST /enroll: tukar enroll_code -> client_token (untuk provisioning agent)
    if (request.method === 'POST' && url.pathname === '/enroll') {
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response(JSON.stringify({ error: 'invalid_json' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const enrollCode = typeof body?.enroll_code === 'string' ? body.enroll_code.trim() : '';
      if (!enrollCode) {
        return new Response(JSON.stringify({ error: 'invalid_payload', detail: 'enroll_code wajib' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (!env.ENROLL_CODE) {
        return new Response(JSON.stringify({ error: 'enroll_disabled' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (enrollCode !== env.ENROLL_CODE) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      const clientId = normalizeClientId(body?.client_id);
      if (!clientId) {
        return new Response(JSON.stringify({ error: 'invalid_client_id' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const token = await signClientToken(env.AGENT_SECRET, clientId);
      await registryUpsert(clientId, 'enroll', false);
      return new Response(JSON.stringify({ ok: true, client_id: clientId, token }), {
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

      await registryUpsert(clientId, 'ws', true);

      // Dapatkan stub DO untuk client_id ini
      const stub = env.CLIENTS.getByName(clientId);

      // Single-session / revoked check
      const st = await stub.fetch(new Request(new URL('/internal/status', url.origin)));
      if (st.ok) {
        const sj = await st.json();
        if (sj.revoked) {
          return new Response('Forbidden', { status: 403 });
        }
        if ((sj.connections || 0) > 0) {
          return new Response('Already connected', { status: 409 });
        }
      }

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

    // GET /dapodik/latest?client_id=...
    if (request.method === 'GET' && url.pathname === '/dapodik/latest') {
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
      const result = await stub.fetch(new Request(new URL('/internal/dapodik/latest', url.origin)));
      const j = await result.json();
      return new Response(JSON.stringify({ ...j, client_id: normalized }), {
        status: result.status,
        headers: { 'content-type': 'application/json' },
      });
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
