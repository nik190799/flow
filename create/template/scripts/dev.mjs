// npm run dev: builds, signs and serves the app, then watches your code.
//   Save core/*.ts or flow.config.mjs  -> the next signed release streams into every open device.
//   Save spots/*.ts                    -> the device re-signs that function with the person's key.
//   npm run rollback -- <n>            -> (another terminal) ships release n's code as a new release.
// Nothing reloads. The device checks every signature before any code runs, then swaps in place.
import { createServer } from "node:http";
import { readFileSync, existsSync, watch, statSync } from "node:fs";
import { normalize, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import * as L from "./lib.mjs";

const PORT = Number(process.env.PORT ?? process.argv[2] ?? 5173);
const TYPES = { js: "text/javascript", mjs: "text/javascript", css: "text/css", html: "text/html; charset=utf-8", wasm: "application/wasm", json: "application/json", svg: "image/svg+xml" };
// The device page may load these packages from node_modules, and nothing else from your disk.
const SHARED = ["flow-architecture/src/", "live-layer-protocol/host/", "@noble/"];

export async function startDev({ port = PORT, quiet = false } = {}) {
  const say = quiet ? () => {} : (...a) => console.log(...a);
  if (!L.hasKeys()) throw new Error("no owner keys in keys/. Run: npm run keys");
  let fns = [], lastError = null;
  const clients = new Set();
  const send = (event, data) => { for (const c of clients) c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };

  const rebuild = async (why) => {
    const r = await L.build({ note: why });
    if (!r.ok) { lastError = r.error; send("problem", { error: r.error }); say(`\n  ✗ ${r.error.split("\n").slice(0, 6).join("\n    ")}`); return; }
    lastError = null;
    if (r.shipped) say(`  ↑ release ${r.shipped.version} signed and streaming (${why})`);
  };
  const refreshFns = async () => {
    fns = await L.functions();
    for (const f of fns.filter((x) => x.error)) say(`  ✗ ${f.file}: ${f.error.split("\n")[0]}`);
    send("functions", fns);
  };
  await rebuild("first build");
  await refreshFns();

  const file = (res, path, type) => { res.setHeader("content-type", type ?? TYPES[path.split(".").pop()] ?? "application/octet-stream"); res.setHeader("cache-control", "no-store"); res.end(readFileSync(path)); };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x"), p = decodeURIComponent(url.pathname);
      if (p === "/") return file(res, L.at("web", "index.html"));
      if (p.startsWith("/web/")) { const f = normalize(L.at(p)); if (f.startsWith(L.at("web") + sep) && existsSync(f)) return file(res, f); }
      if (p.startsWith("/node_modules/")) {
        const rel = p.slice("/node_modules/".length), f = normalize(L.at("node_modules", rel));
        if (SHARED.some((s) => rel.startsWith(s)) && !rel.includes("..") && existsSync(f) && statSync(f).isFile()) return file(res, f);
      }
      if (p === "/flow/keyring") return file(res, L.at("keyring", "0001.json"));
      if (p === "/flow/config") { const c = await L.config(); res.setHeader("content-type", TYPES.json); return res.end(JSON.stringify({ app: c.app, name: c.name, directions: c.directions, data: c.data })); }
      if (p === "/flow/data") return file(res, L.at("data", "today.json"));
      if (p === "/flow/releases") { res.setHeader("content-type", TYPES.json); return res.end(JSON.stringify(L.releases())); }
      if (p === "/flow/functions") { res.setHeader("content-type", TYPES.json); return res.end(JSON.stringify(fns)); }
      if (p.startsWith("/flow/blob/")) { const b = L.blob(p.slice(11)); if (b) { res.setHeader("content-type", TYPES.wasm); return res.end(b); } }
      if (p === "/flow/rollback" && req.method === "POST") {
        try { const r = await L.rollback(url.searchParams.get("to")); res.setHeader("content-type", TYPES.json); return res.end(JSON.stringify({ ok: true, version: r.version })); }
        catch (e) { res.statusCode = 400; return res.end(JSON.stringify({ ok: false, error: e.message })); }
      }
      // For the "Try to break it" panel: a genuine, owner-signed release that is never recorded, so the
      // page can serve it with the wrong layer bytes and watch the device refuse them.
      if (p === "/flow/attack/swap" && req.method === "POST") {
        const top = L.latest(), fresh = createHash("sha256").update(randomBytes(32)).digest("hex");
        const env = await L.signOnly((top?.version ?? 0) + 1, { ...top.layers, main: fresh });
        res.setHeader("content-type", TYPES.json); return res.end(JSON.stringify({ envelope: env }));
      }
      if (p === "/flow/live") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(`event: hello\ndata: ${JSON.stringify({ latest: L.latest()?.version ?? 0, problem: lastError })}\n\n`);
        clients.add(res); req.on("close", () => clients.delete(res));
        return;
      }
      res.statusCode = 404; res.end("not found");
    } catch (e) { res.statusCode = 500; res.end(String(e?.message ?? e)); }
  });

  // Watch the code. Saves come in bursts, so wait for a quiet moment before building.
  const timers = new Map();
  const soon = (key, fn) => { clearTimeout(timers.get(key)); timers.set(key, setTimeout(fn, 90)); };
  const watchers = [];
  const w = (dir, fn) => { if (existsSync(L.at(dir))) watchers.push(watch(L.at(dir), (ev, name) => { if (name && !name.startsWith(".")) fn(name); })); };
  w("core", (name) => name.endsWith(".ts") && soon("core", () => rebuild(`saved core/${name}`)));
  w("spots", (name) => name.endsWith(".ts") && soon("spots", refreshFns));
  watchers.push(watch(L.ROOT, (ev, name) => { if (name === "flow.config.mjs") soon("core", () => rebuild("saved flow.config.mjs").then(refreshFns)); }));
  // Releases written by another process (npm run rollback) stream out too.
  let known = L.latest()?.version ?? 0;
  w("releases", () => soon("releases", () => { const top = L.latest(); if (top && top.version !== known) { known = top.version; send("release", { version: top.version, note: top.note }); } }));

  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const addr = `http://127.0.0.1:${server.address().port}/`;
  say(`\n  ${(await L.config()).name} is running on FLOW\n\n  ➜  ${addr}\n\n  Edit core/app.ts and save: it ships as a signed release and swaps in place.\n  Edit spots/*.ts: the device re-signs that function with the person's key.\n`);
  return { url: addr, server, close: () => { watchers.forEach((x) => x.close()); for (const c of clients) c.end(); server.close(); server.closeAllConnections?.(); } };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("dev.mjs")) await startDev();
