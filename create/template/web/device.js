// The device. Everything that decides whether code may run happens here, in the page:
// the FLOW host checks the owner's signature on every release and the person's signature on every
// function, against the keyring the device started with. The dev server only carries files.
import { FlowHost } from "flow-architecture/src/host.js";
import { present } from "flow-architecture/src/present/dom.js";
import { asText } from "flow-architecture/src/present/text.js";
import { asSpeech } from "flow-architecture/src/present/speech.js";
import { generateKey } from "flow-architecture/src/suites.js";
import { sealFunction, sealGrant, sealRelease } from "flow-architecture/src/author.js";

const $ = (id) => document.getElementById(id);
const get = async (p) => (await fetch(p, { cache: "no-store" })).json();
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const short = (h) => (h ?? "").replace(/^sha256:/, "").slice(0, 8);
const ago = (iso) => { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return s < 45 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString(); };

const [keyring, cfg, data] = await Promise.all([get("/flow/keyring"), get("/flow/config"), get("/flow/data")]);
document.title = `${cfg.name} · FLOW dev`;
$("app-name").textContent = cfg.name;

// ---------- the host ----------
const fetchBlob = async (h) => { const r = await fetch(`/flow/blob/${h}`, { cache: "no-store" }); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; };
const host = await FlowHost.create({
  keyring,
  capabilities: {
    haptic: async () => { navigator.vibrate?.(30); pulse("person"); return "ok"; },
    share: async (arg) => { toast("Shared", String(arg), "person"); return "ok"; },
  },
});
for (const [k, v] of Object.entries(data)) if (k !== "_") host.kv.set(k, v);

// The person holding this device. In a real app the key lives in the platform's secure store and
// enrolment is confirmed with a passkey or PIN; here a fresh key is made for each page load.
const person = await generateKey("p256");
const you = host.enrolPerson({ ...person, name: "You" });
const agent = await generateKey("p256");
let grant = null;
const names = new Map([[you, "You"], [agent.kid, "AI agent"]]);
const who = (kid) => names.get(kid) ?? `key ${short(kid)}`;

// ---------- drawing ----------
const draw = present(host, $("app"));
let seen = new Set();
host.onRender = (t) => {
  draw(t);
  const fns = new Map(host.inspect().functions.map((f) => [f.slot, f]));
  const shown = t.filter((s) => s.tree);
  [...$("app").children].forEach((el, i) => {
    const slot = shown[i]?.slot ?? "", f = fns.get(slot);
    el.dataset.slot = slot;
    el.dataset.kind = !f ? "core" : f.grant ? "agent" : "person";
    if (f) el.dataset.chip = f.grant ? "AI agent · under your grant" : "Your function · signed by you"; else delete el.dataset.chip;
    if (!seen.has(slot) && seen.size) el.classList.add("arrive");
  });
  seen = new Set(shown.map((s) => s.slot));
  surfaces();
};

function pulse(kind = "ok") {
  const ph = $("phone"), sw = document.querySelector(".sweep");
  const cls = kind === "bad" ? "flash-bad" : kind === "person" ? "flash-person" : "flash";
  ph.classList.remove("flash", "flash-person", "flash-bad"); void ph.offsetWidth; ph.classList.add(cls);
  setTimeout(() => ph.classList.remove(cls), 900);
  if (kind !== "bad") { sw.className = "sweep"; void sw.offsetWidth; sw.className = `sweep go ${kind === "person" ? "person" : ""}`; }
}
function toast(title, body, kind = "ok") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `<b>${esc(title)}</b>${esc(body)}`;
  $("toasts").append(el);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 320); }, 3600);
}

// ---------- releases from the owner ----------
let history = [];
async function catchUp(quiet = false) {
  history = await get("/flow/releases");
  const top = history.at(-1);
  if (top && top.version > host.version) {
    const r = await host.apply(top.envelope, fetchBlob);
    if (r.ok) {
      if (!quiet) { pulse("ok"); toast(`Release ${top.version} is live · ${Math.round(r.ms ?? 0)} ms`, `${top.note}. Signed by the owner, checked here, swapped in place. Nothing reloaded.`); }
    } else { pulse("bad"); toast(`Release ${top.version} refused`, `${r.code}: ${r.reason}`, "bad"); }
  }
  panels();
}

// ---------- people's functions ----------
let catalog = [];
const seqs = new Map(), states = new Map();
async function install(f, { quiet = false } = {}) {
  if (!f.layer) { states.set(f.id, { code: "build", reason: f.error }); return panels(); }
  const seq = (seqs.get(f.id) ?? 0) + 1;
  const doc = { app: cfg.app, direction: f.direction, id: f.id, seq, layer: f.layer, reads: f.reads, caps: f.caps, intent: f.intent };
  let env;
  if (f.by === "agent") {
    // You hand the agent ten minutes of authority over this one spot. It signs with its own key.
    grant ??= await sealGrant({ app: cfg.app, agent, directions: [f.direction], notAfter: Date.now() + 10 * 60_000 }, person);
    env = await sealFunction(doc, agent, grant);
  } else env = await sealFunction(doc, person);
  const r = await host.installFunction(env, fetchBlob);
  if (r.ok) {
    seqs.set(f.id, seq); states.set(f.id, { ok: true, layer: f.layer });
    pulse("person");
    if (!quiet) toast(seq > 1 ? `${f.title} updated · ${Math.round(r.ms ?? 0)} ms` : `${f.title} is running`, f.by === "agent" ? "Signed by the agent under your 10-minute grant. You answer for it, and you can undo it." : "Signed with your key. The owner signed nothing, and its code didn't restart.", "person");
  } else {
    states.set(f.id, { code: r.code, reason: r.reason });
    pulse("bad"); toast(`${f.title} refused · ${r.code}`, r.reason, "bad");
  }
  panels();
}
async function undo(f) {
  const r = await host.undoFunction(`fn.${f.direction}.${f.id}`);
  if (r.ok) { if (r.seq === null) { seqs.delete(f.id); states.delete(f.id); } toast(r.seq === null ? `${f.title} removed` : `${f.title} is back to version ${r.seq}`, "Old code and its old data, restored on this device. Nobody was asked.", "person"); pulse("person"); }
  panels();
}
async function remove(f) { await host.removeFunction(`fn.${f.direction}.${f.id}`); states.delete(f.id); toast(`${f.title} removed`, "Its code and everything it stored are gone from this device.", "person"); panels(); }
async function onFunctions(list) {
  catalog = list;
  // A function you are running whose source changed: re-sign it with your key and swap it in place.
  for (const f of list) { const s = states.get(f.id); if (s?.ok && f.layer && f.layer !== s.layer) await install(f); }
  panels();
}

// ---------- attacks: all of them must be refused by the device ----------
const verdict = (r, what) => { const v = $("verdict"); v.className = `verdict ${r.ok ? "yes" : "no"}`; v.textContent = r.ok ? `${what} was accepted. That should never happen.` : `${r.code}: ${r.reason}`; if (!r.ok) pulse("bad"); panels(); };
const signedDoc = (env) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(env.payload.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
$("atk-forged").onclick = async () => {
  const stranger = await generateKey("p256"), top = history.at(-1), doc = signedDoc(top.envelope);
  doc.manifest.version = host.version + 1;
  verdict(await host.apply(await sealRelease(doc, [stranger]), fetchBlob), "A stranger's release");
};
$("atk-replay").onclick = async () => verdict(await host.apply(history[0].envelope, fetchBlob), "An old release");
$("atk-swap").onclick = async () => {
  const r = await fetch("/flow/attack/swap", { method: "POST" }).then((x) => x.json());
  const other = catalog.find((f) => f.id === "leak")?.layer;
  verdict(await host.apply(r.envelope, async () => (other ? fetchBlob(other) : new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))), "A swapped code file");
};

// ---------- panels ----------
function panels() {
  const ins = host.inspect(), live = ins.release?.version;
  $("releases").innerHTML = [...history].reverse().map((r) => `
    <li class="${r.version === live ? "live" : ""}"><span class="dot"></span>
      <div><div class="v">Release ${r.version}<small>${ago(r.at)}</small></div>
        <div class="meta">${esc(r.note)} · core <code>${short(r.layers.main ?? Object.values(r.layers)[0])}</code> · owner key <code>${short(r.signer)}</code></div></div>
      ${r.version === live ? `<span class="badge">Live here</span>` : `<button class="ghost" data-rollback="${r.version}">Roll back here</button>`}
    </li>`).join("");
  for (const b of $("releases").querySelectorAll("[data-rollback]")) b.onclick = async () => { b.disabled = true; b.textContent = "Signing…"; await fetch(`/flow/rollback?to=${b.dataset.rollback}`, { method: "POST" }); };

  const running = new Map(ins.functions.map((f) => [f.id, f]));
  $("spots").innerHTML = Object.entries(ins.directions).map(([name, d]) => {
    const used = ins.functions.filter((f) => f.direction === name).length;
    return `<div class="direction"><b>${esc(name)}</b>${used} of ${d.max} in use · only ${d.egress === "none" ? "nothing" : d.egress + " data"} may leave
      <div class="chips">${d.read.map((p) => `<span class="chip">reads ${esc(p)}</span>`).join("")}${d.caps.map((c) => `<span class="chip ${cfg.data && c === "share" ? "out" : ""}">uses ${esc(c)}</span>`).join("")}</div></div>
      ${catalog.filter((f) => f.direction === name).map((f) => {
        const run = running.get(f.id), st = states.get(f.id);
        const state = run ? `<div class="state run">${run.state === "paused" ? "Paused: " + esc(run.paused.reason) : `Running · version ${run.versions} · signed by ${esc(who(run.signer))}${run.grant ? " · you answer for it" : ""}`}</div>`
          : st && !st.ok ? `<div class="state no">Refused · ${esc(st.code)}: ${esc(st.reason)}</div>` : "";
        const acts = run ? `<button class="ghost cyan" data-undo="${f.id}">Undo</button><button class="ghost" data-remove="${f.id}">Remove</button>`
          : `<button class="ghost solid ${f.by === "agent" ? "violet" : ""}" data-install="${f.id}">${f.by === "agent" ? "Let an agent add it" : "Sign &amp; add"}</button>`;
        return `<div class="fn"><div class="t">${esc(f.title)}<small class="${f.by}">${f.by === "agent" ? "AI agent" : "You"}</small></div>
          <div class="i">${esc(f.intent)} · <code>${esc(f.file)}</code></div><div class="acts">${acts}</div>
          <div class="chips">${f.reads.map((p) => `<span class="chip">reads ${esc(p)}</span>`).join("")}${f.caps.map((c) => `<span class="chip">uses ${esc(c)}</span>`).join("")}</div>${state}</div>`;
      }).join("")}`;
  }).join("") || `<p class="hint">This release opens no spots.</p>`;
  const byId = (id) => catalog.find((f) => f.id === id);
  for (const b of $("spots").querySelectorAll("[data-install]")) b.onclick = () => install(byId(b.dataset.install));
  for (const b of $("spots").querySelectorAll("[data-undo]")) b.onclick = () => undo(byId(b.dataset.undo));
  for (const b of $("spots").querySelectorAll("[data-remove]")) b.onclick = () => remove(byId(b.dataset.remove));

  const kinds = { release: (e) => `Release ${e.version} installed`, function: (e) => `${e.slot.split(".").pop()} v${e.seq} installed`, undo: (e) => `${e.slot.split(".").pop()} undone`, remove: (e) => `${e.slot.split(".").pop()} removed`, enrol: (e) => `${e.person.name} enrolled on this device`, paused: (e) => `${e.slot.split(".").pop()} paused`, resumed: (e) => `${e.slot.split(".").pop()} resumed`, revoke: () => "Grant revoked" };
  $("ledger").innerHTML = [...host.ledger].reverse().slice(0, 40).map((e) => `<li><span>${esc(kinds[e.kind]?.(e) ?? e.kind)}</span><time>${new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
    <span class="who">${e.kind === "release" ? `Signed by owner key ${short(e.signers[0])} · the company answers for it` : e.signers ? `Signed by ${esc(who(e.signers[0]))} · ${esc(e.person?.name ?? "")} answers for it${e.grant ? " (10-minute grant)" : ""}` : "Done on the device"}</span></li>`).join("");

  $("under").innerHTML = ins.release ? `Release ${ins.release.version} · keyring ${ins.keyring} · ${ins.functions.length} function${ins.functions.length === 1 ? "" : "s"} on top` : "No release yet";
}

// ---------- surfaces ----------
let surface = "text";
function surfaces() {
  const t = host.tree ?? [], value = (k) => host.kv.get(k) ?? "";
  $("surface").textContent = surface === "tools" ? JSON.stringify(host.tools(), null, 1)
    : t.filter((s) => s.tree).map((s) => surface === "text" ? asText(s.tree, value) : asSpeech(s.tree, value)).join(surface === "text" ? "\n\n" : "\n\n");
}
for (const b of $("seg").children) b.onclick = () => { surface = b.dataset.s; for (const x of $("seg").children) x.setAttribute("aria-selected", String(x === b)); surfaces(); };

// ---------- live link to the dev server ----------
function status(kind, text) { const s = $("status"); s.className = `status ${kind}`; s.querySelector("span").textContent = text; }
const es = new EventSource("/flow/live");
es.addEventListener("hello", (e) => { const d = JSON.parse(e.data); d.problem ? status("bad", d.problem.split("\n")[0]) : status("live", "Live · watching your code"); });
es.addEventListener("release", () => { status("live", "Live · watching your code"); catchUp(); });
es.addEventListener("functions", (e) => onFunctions(JSON.parse(e.data)));
es.addEventListener("problem", (e) => { const d = JSON.parse(e.data); status("bad", d.error.split("\n")[0]); toast("Build failed, nothing shipped", d.error.split("\n").slice(0, 3).join(" "), "bad"); });
es.onerror = () => status("", "Dev server stopped · the app keeps running");

setInterval(() => { $("clock").textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M/i, ""); }, 1000);
setInterval(panels, 30_000);
catalog = await get("/flow/functions");
await catchUp(true);
window.flowDevice = { host, install: (id) => install(catalog.find((f) => f.id === id)), undo: (id) => undo(catalog.find((f) => f.id === id)), catalog: () => catalog, history: () => history };
window.__ready = true;
