// Optional Cloudflare Worker for IW4L Web:
//   1. WebSocket signaling for 6-character room codes (/room/<CODE>)
//   2. Optional R2 game pack serving with CORS + HTTP Range (/mw2.iw4pk)
//
// Deploy with Wrangler (free tier):
//   wrangler.toml:
//     name = "iw4l-relay"
//     main = "web/signal-worker.js"
//     compatibility_date = "2026-01-01"
//     [[durable_objects.bindings]]
//     name = "ROOMS"
//     class_name = "SignalRoom"
//     [[migrations]]
//     tag = "v1"
//     new_sqlite_classes = ["SignalRoom"]
//     # Optional R2 bucket for mw2.iw4pk:
//     # [[r2_buckets]]
//     # binding = "PACKS"
//     # bucket_name = "iw4l-packs"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);

    // 1. WebRTC signaling room: wss://<worker>/room/<CODE>?role=host|guest
    const roomMatch = url.pathname.match(/^\/room\/([A-Za-z0-9_-]{4,16})$/);
    if (roomMatch && request.headers.get("Upgrade") === "websocket") {
      const code = roomMatch[1].toUpperCase();
      const id = env.ROOMS.idFromName(code);
      return env.ROOMS.get(id).fetch(request);
    }

    // 2. Optional R2 game pack with HTTP Range + CORS: https://<worker>/mw2.iw4pk
    if (env.PACKS && url.pathname.endsWith(".iw4pk")) {
      const key = url.pathname.replace(/^\/+/, "");
      const rangeHeader = request.headers.get("Range");
      const m = rangeHeader && /bytes=(\d+)-(\d*)/.exec(rangeHeader);
      if (m) {
        const start = Number(m[1]);
        const head = await env.PACKS.head(key);
        if (!head) return new Response("Not found", { status: 404, headers: CORS });
        const end = m[2] ? Math.min(Number(m[2]), head.size - 1) : head.size - 1;
        const length = end - start + 1;
        const obj = await env.PACKS.get(key, { range: { offset: start, length } });
        if (!obj) return new Response("Not found", { status: 404, headers: CORS });
        return new Response(obj.body, {
          status: 206,
          headers: {
            ...CORS,
            "Content-Type": "application/octet-stream",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${head.size}`,
            "Content-Length": String(length),
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        });
      }
      const obj = await env.PACKS.get(key);
      if (!obj) return new Response("Not found", { status: 404, headers: CORS });
      return new Response(obj.body, {
        status: 200,
        headers: {
          ...CORS,
          "Content-Type": "application/octet-stream",
          "Accept-Ranges": "bytes",
          "Content-Length": String(obj.size),
        },
      });
    }

    return new Response("IW4L signaling & pack relay", { status: 200, headers: CORS });
  },
};

export class SignalRoom {
  constructor() {
    this.host = null;
    this.guests = new Map();
    this.nextGuest = 1;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get("role") === "host" ? "host" : "guest";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    if (role === "host") {
      try { this.host?.close(1000, "replaced"); } catch {}
      this.host = server;
      server.addEventListener("message", (e) => {
        try {
          const msg = JSON.parse(e.data);
          const g = this.guests.get(msg.guestId);
          if (g && msg.type === "offer") {
            g.send(JSON.stringify({ type: "offer", code: msg.code }));
          }
        } catch {}
      });
      server.addEventListener("close", () => {
        if (this.host === server) this.host = null;
      });
    } else {
      const guestId = this.nextGuest++;
      this.guests.set(guestId, server);
      if (this.host) {
        this.host.send(JSON.stringify({ type: "guest-join", guestId }));
      } else {
        server.send(JSON.stringify({ type: "error", message: "Host is not in this room yet." }));
      }
      server.addEventListener("message", (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (this.host && msg.type === "answer") {
            this.host.send(JSON.stringify({ type: "answer", guestId, code: msg.code }));
          }
        } catch {}
      });
      server.addEventListener("close", () => {
        this.guests.delete(guestId);
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }
}
