// A reference backend for change path C: it stores each person's latest set and the layers, and
// passes them to the person's devices. It holds no signing key and can't make anything a device would
// accept. Node only. Run with `npm run relay`.
//
//   PUT  /v1/blobs/<sha256>                  a layer; refused unless the bytes hash to the name
//   GET  /v1/blobs/<sha256>
//   PUT  /v1/<app>/sets/<person kid>         a set (flow/set); kept only if it is signed by that
//                                            person and its seq is higher than the one held
//   GET  /v1/<app>/sets/<person kid>?after=<seq>&wait=<s>
//                                            the latest set if its seq > after; otherwise waits up
//                                            to `wait` seconds for one (long poll), then 204
//
// The relay checks signatures only to keep strangers from overwriting someone's set. Devices never rely
// on that: they check everything again themselves.
import { createServer } from "node:http";
import { sha256hex } from "./bytes.js";
import { unwrap, validSigners } from "./envelope.js";
import { setPerson } from "./sync.js";
import { blobName } from "./storage.js";

const MAX_BODY = 16 << 20;
const body = (req) => new Promise((ok, no) => {
  const parts = []; let n = 0;
  req.on("data", (c) => { n += c.length; if (n > MAX_BODY) { no(new Error("too large")); req.destroy(); } else parts.push(c); });
  req.on("end", () => ok(new Uint8Array(Buffer.concat(parts))));
  req.on("error", no);
});

// storage: the same interface as a device's (storage.js), so a relay can keep its data on disk too.
export function startRelay({ port = 0, storage = null, onEvent = () => {} } = {}) {
  const sets = new Map();     // `${app}/${kid}` -> { seq, env }
  const blobs = new Map();
  const waiters = new Map();  // `${app}/${kid}` -> [fn]
  const getBlob = async (h) => blobs.get(h) ?? (storage ? await storage.read(blobName(h)) : null);
  const server = createServer(async (req, res) => {
    const send = (code, data, type = "application/json") => { res.statusCode = code; if (data !== undefined) { res.setHeader("content-type", type); res.end(typeof data === "string" || data instanceof Uint8Array ? data : JSON.stringify(data)); } else res.end(); };
    try {
      const url = new URL(req.url, "http://relay");
      let m;
      if ((m = /^\/v1\/blobs\/([0-9a-f]{64})$/.exec(url.pathname))) {
        if (req.method === "PUT") {
          const b = await body(req);
          if (sha256hex(b) !== m[1]) return send(400, { error: "bytes don't match the hash" });
          blobs.set(m[1], b); await storage?.write(blobName(m[1]), b);
          return send(200, { ok: true });
        }
        const b = await getBlob(m[1]);
        return b ? send(200, b, "application/wasm") : send(404);
      }
      if ((m = /^\/v1\/([a-z0-9.-]+)\/sets\/(sha256:[0-9a-f]{64})$/.exec(decodeURIComponent(url.pathname)))) {
        const key = `${m[1]}/${m[2]}`;
        if (req.method === "PUT") {
          const env = JSON.parse(new TextDecoder().decode(await body(req)));
          const p = setPerson(env);
          if (p.kid !== m[2] || p.app !== m[1]) return send(400, { error: "the set is for another person or app" });
          const ok = await validSigners(unwrap(env, "flow/set"), (kid) => (kid === p.kid ? { suite: p.suite, pub: p.pub } : null));
          if (!ok.has(p.kid)) return send(403, { error: "not signed by that person" });
          const cur = sets.get(key);
          if (cur && p.seq <= cur.seq) return send(409, { error: `set ${p.seq} isn't newer than ${cur.seq}` });
          sets.set(key, { seq: p.seq, env });
          await storage?.write(`sets/${m[1]}/${m[2].slice(7)}.json`, new TextEncoder().encode(JSON.stringify(env)));
          onEvent({ kind: "set", key, seq: p.seq });
          for (const w of waiters.get(key) ?? []) w();
          waiters.delete(key);
          return send(200, { ok: true, seq: p.seq });
        }
        const after = Number(url.searchParams.get("after") ?? 0), wait = Math.min(Number(url.searchParams.get("wait") ?? 0), 60);
        let cur = sets.get(key);
        if (!cur && storage) {
          const b = await storage.read(`sets/${m[1]}/${m[2].slice(7)}.json`);
          if (b) { const env = JSON.parse(new TextDecoder().decode(b)); cur = { seq: setPerson(env).seq, env }; sets.set(key, cur); }
        }
        if (cur && cur.seq > after) return send(200, cur.env);
        if (!wait) return send(cur ? 204 : 404);
        const done = () => { clearTimeout(t); const c = sets.get(key); c && c.seq > after ? send(200, c.env) : send(204); };
        const t = setTimeout(() => { waiters.set(key, (waiters.get(key) ?? []).filter((w) => w !== done)); send(204); }, wait * 1000);
        res.on("close", () => { clearTimeout(t); waiters.set(key, (waiters.get(key) ?? []).filter((w) => w !== done)); });
        waiters.set(key, [...(waiters.get(key) ?? []), done]);
        return;
      }
      send(404);
    } catch (e) { send(400, { error: e.message }); }
  }).listen(port, "127.0.0.1");
  return new Promise((ok) => server.on("listening", () => ok({ server, url: `http://127.0.0.1:${server.address().port}`, sets, blobs, close: () => new Promise((c) => { server.closeAllConnections?.(); server.close(c); }) })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { dirStorage } = await import("./storage-node.js");
  const r = await startRelay({ port: Number(process.env.PORT ?? 8790), storage: process.env.RELAY_DIR ? dirStorage(process.env.RELAY_DIR) : null });
  console.log(`FLOW relay at ${r.url}${process.env.RELAY_DIR ? `, keeping data in ${process.env.RELAY_DIR}` : " (in memory)"}`);
}
