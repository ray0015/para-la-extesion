export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ ok: false, error: "method_not_allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    if (!env.RELAY_KEY) {
      return new Response(JSON.stringify({ ok: false, error: "relay_key_not_configured" }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || token !== env.RELAY_KEY) {
      return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    if (!env.ROOMS) {
      return new Response(JSON.stringify({ ok: false, error: "durable_object_not_configured" }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ ok: false, error: "invalid_json" }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    const roomId = String(body.roomId || "sala-1").slice(0, 64);
    const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    const res = await stub.fetch("https://room.internal/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const data = await res.text();
    return new Response(data, {
      status: res.status,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  },
};

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        node_id TEXT PRIMARY KEY,
        instance_id TEXT,
        last_seen INTEGER
      );
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_node TEXT,
        to_node TEXT,
        payload TEXT,
        created_at INTEGER
      );
    `);
  }

  getHost() {
    const row = this.sql.exec("SELECT v FROM meta WHERE k = 'host_node'").toArray()[0];
    return row ? row.v : null;
  }

  setHost(nodeId) {
    this.sql.exec(
      "INSERT INTO meta (k, v) VALUES ('host_node', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      nodeId
    );
  }

  async fetch(request) {
    const body = await request.json();
    const action = String(body.action || "");
    const nodeId = String(body.nodeId || "ext-1");
    const instanceId = String(body.instanceId || "");
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO nodes (node_id, instance_id, last_seen)
       VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET instance_id = excluded.instance_id, last_seen = excluded.last_seen`,
      nodeId,
      instanceId,
      now
    );

    let hostNode = this.getHost();
    if (!hostNode) {
      hostNode = nodeId;
      this.setHost(hostNode);
    }

    if (action === "heartbeat") {
      return Response.json({ ok: true, hostNodeId: hostNode, isHost: hostNode === nodeId });
    }

    if (action === "claim_host") {
      this.setHost(nodeId);
      return Response.json({ ok: true, hostNodeId: nodeId, isHost: true });
    }

    if (action === "send_message") {
      const to = String(body.to || "all");
      const payload = body.payload ?? {};
      const res = this.sql.exec(
        "INSERT INTO messages (from_node, to_node, payload, created_at) VALUES (?, ?, ?, ?) RETURNING id",
        nodeId,
        to,
        JSON.stringify(payload),
        now
      ).toArray()[0];

      return Response.json({ ok: true, messageId: res ? res.id : null });
    }

    if (action === "poll") {
      const afterId = Number(body.afterId || 0);
      const rows = this.sql.exec(
        "SELECT id, from_node, to_node, payload FROM messages WHERE id > ? ORDER BY id ASC LIMIT 50",
        afterId
      ).toArray();

      const messages = rows.map((r) => ({
        id: r.id,
        from: r.from_node,
        to: r.to_node,
        payload: JSON.parse(r.payload || "{}"),
      }));

      const lastId = messages.length ? messages[messages.length - 1].id : afterId;
      return Response.json({ ok: true, hostNodeId: hostNode, isHost: hostNode === nodeId, lastId, messages });
    }

    return Response.json({ ok: false, error: "unknown_action" }, { status: 400 });
  }
}