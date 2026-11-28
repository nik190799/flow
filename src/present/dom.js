// The same view as a web page. present(host, root) keeps `root` showing what the host renders.
//
// The page is patched in place, never rebuilt: an element that is still wanted is kept as the same
// DOM node. So a swap of the running code doesn't disturb the field the person is typing in: its
// text, focus, caret, selection and any half-composed character stay exactly as they were.
// What the person typed is read from host.bound(), which is ahead of stored state while a swap is in flight.
import { meaning } from "./meaning.js";

const TAG = { heading: (m) => "h" + m.level, text: () => "p", textbox: () => "input", button: () => "button", switch: () => "button", group: () => "div", list: () => "div", item: () => "div", slider: () => "input" };

// An element's identity among its siblings: its kind plus its "key" attribute when it has one,
// otherwise its kind plus what it is bound to or does. Same identity across renders = same DOM node.
function want(slot, n) {
  if (n.k === "text") return { key: "#text", text: n.t };
  const m = meaning(n);
  const base = m.role === "textbox" || m.role === "slider" ? `${m.role}:${m.field}` : m.role === "button" || m.role === "switch" ? `${m.role}:${m.action}` : m.role === "group" ? `group:${m.layout}` : m.role;
  const key = m.key ? `${base}#${m.key}` : base;
  let kids = null;
  if (m.role === "group") kids = (n.c || []).map((c) => want(slot, c));
  // Each child of a list is one item, wrapped so the page and a screen reader both see a list item.
  if (m.role === "list") kids = (n.c || []).filter((c) => c.k !== "text").map((c) => { const w = want(slot, c); return { key: `item#${w.m?.key ?? w.key}`, tag: "div", m: { role: "item" }, slot, kids: [w] }; });
  return { key, tag: TAG[m.role](m), m, slot, kids };
}

function make(doc, host, w) {
  if (w.key === "#text") return doc.createTextNode(w.text);
  const el = doc.createElement(w.tag);
  if (w.m.role === "slider") {
    el.type = "range";
    el.addEventListener("input", () => host.setBound(el.__w.slot, el.__w.m.field, el.value));
  } else if (w.m.role === "textbox") {
    el.type = "text";
    el.addEventListener("input", () => host.setBound(el.__w.slot, el.__w.m.field, el.value));
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing && el.__w.m.submit) host.dispatch(el.__w.slot, el.__w.m.submit); });
  } else if (w.m.role === "button" || w.m.role === "switch") {
    el.type = "button";
    el.addEventListener("click", () => host.dispatch(el.__w.slot, el.__w.m.action));
  }
  return el;
}

function update(doc, host, el, w) {
  if (w.key === "#text") { if (el.data !== w.text) el.data = w.text; return; }
  el.__w = w; el.__key = w.key;
  const m = w.m, set = (k, v) => { if (v === null) el.removeAttribute(k); else if (el.getAttribute(k) !== v) el.setAttribute(k, v); };
  if (m.role === "group") { set("role", "group"); set("data-layout", m.layout); patch(doc, host, el, w.kids); return; }
  if (m.role === "list") { set("role", "list"); set("aria-label", m.name || null); set("data-layout", "list"); set("tabindex", "0"); patch(doc, host, el, w.kids); return; }
  if (m.role === "item") { set("role", "listitem"); patch(doc, host, el, w.kids); return; }
  if (m.role === "slider") {
    set("aria-label", m.name); set("data-bind", m.field); set("min", String(m.min)); set("max", String(m.max)); set("step", String(m.step));
    const v = host.bound(w.slot, m.field) || String(m.min);
    // While the person drags, the control's own value is ahead of state: leave it alone.
    if (el.value !== v && doc.activeElement !== el) el.value = v;
    return;
  }
  if (m.role === "textbox") {
    set("aria-label", m.name); set("placeholder", m.name); set("data-bind", m.field);
    const v = host.bound(w.slot, m.field);
    if (el.value !== v) el.value = v;
    return;
  }
  if (m.role === "switch") { set("role", "switch"); set("aria-checked", m.on ? "true" : "false"); }
  if (m.role === "button" || m.role === "switch") set("data-act", m.action);
  if (m.role === "text") set("data-strong", m.strong ? "1" : null);
  if (el.textContent !== m.name) el.textContent = m.name;
}

const same = (el, w) => !!el && (w.key === "#text" ? el.nodeType === 3 : el.__key === w.key && el.localName === w.tag);

// Makes parent's children match `wants`. Existing nodes are updated where they are and never moved;
// nodes that are no longer wanted are removed, new ones are inserted.
function patch(doc, host, parent, wants) {
  let i = 0;
  for (const w of wants) {
    let cur = parent.childNodes[i];
    if (!same(cur, w)) {
      let j = i + 1;
      while (j < parent.childNodes.length && !same(parent.childNodes[j], w)) j++;
      if (j < parent.childNodes.length) { for (let k = i; k < j; k++) parent.childNodes[i].remove(); cur = parent.childNodes[i]; }
      else { cur = parent.insertBefore(make(doc, host, w), cur ?? null); if (w.key !== "#text") cur.__key = w.key; }
    }
    update(doc, host, cur, w);
    i++;
  }
  // Nodes no longer wanted go; the presenter's own "what is this?" box (kept last) stays where it is.
  while (parent.childNodes.length > i) {
    const n = parent.lastChild;
    if (n.__flowKeep) { if (parent.childNodes.length - 1 > i) { n.previousSibling.remove(); continue; } break; }
    n.remove();
  }
}

// options.inspect: true adds, to each part of the page, a small control that says what that part is
// and under whose name it runs (host.inspectSlot), so a person can always ask "what is this?".
export function present(host, root, { inspect = false } = {}) {
  const doc = root.ownerDocument;
  const open = new Set();
  const render = (slots) => {
    patch(doc, host, root, slots.filter((s) => s.tree).map((s) => ({ key: `slot:${s.slot}`, tag: "section", slot: s.slot, m: { role: "group", layout: "slot" }, kids: [want(s.slot, s.tree)] })));
    for (const sec of root.children) {
      const slot = sec.__w?.slot;
      if (!slot) continue;
      sec.setAttribute("data-slot", slot);
      if (inspect) about(doc, host, sec, slot, open);
    }
  };
  host.onRender = render;
  render(host.tree ?? []);
  return render;
}

// The "what is this?" control and card for one part of the page. It lives outside the patched
// children (the last element of the section), so the app's own elements are never moved by it.
function about(doc, host, sec, slot, open) {
  let box = sec.__about;
  if (!box) {
    box = doc.createElement("div"); box.className = "flow-about"; box.setAttribute("data-flow", "about");
    const b = doc.createElement("button"); b.type = "button"; b.className = "flow-about-button"; b.setAttribute("aria-expanded", "false");
    b.addEventListener("click", () => { open.has(slot) ? open.delete(slot) : open.add(slot); fill(); });
    const card = doc.createElement("div"); card.className = "flow-about-card"; card.setAttribute("role", "note");
    box.append(b, card); sec.__about = box; box.__flowKeep = true;
    var fill = () => {
      const i = host.inspectSlot(slot), on = open.has(slot);
      b.setAttribute("aria-expanded", String(on)); b.setAttribute("aria-label", `About this part: ${i?.title ?? slot}`); b.textContent = on ? "Close" : "About";
      card.hidden = !on;
      if (on && i) {
        card.replaceChildren(...[["", i.title], ["Runs as", i.sentence], ["May read", i.reads], ["May use", i.uses], ["Record", i.history]].map(([k, v]) => {
          const p = doc.createElement("p"); if (k) { const s = doc.createElement("span"); s.textContent = k; p.append(s, " "); } else p.className = "flow-about-title"; p.append(v); return p;
        }));
      }
    };
    box.__fill = fill;
  }
  if (sec.lastElementChild !== box) sec.append(box);
  box.__fill();
}

// "My changes": everything one person has changed on this device, one plain sentence each, with
// undo and remove. Re-drawn after every render. Returns a function that redraws it.
export function presentChanges(host, root, person) {
  const doc = root.ownerDocument;
  const draw = () => {
    const c = host.myChanges(person);
    const head = doc.createElement("p"); head.className = "flow-changes-sync"; head.textContent = c.sync;
    const rows = c.items.map((it) => {
      const li = doc.createElement("li"); li.setAttribute("data-slot", it.slot); li.className = `flow-change flow-${it.state}`;
      const t = doc.createElement("p"); t.className = "flow-change-title"; t.textContent = it.title;
      const s = doc.createElement("p"); s.className = "flow-change-sentence"; s.textContent = it.sentence;
      const acts = doc.createElement("div"); acts.className = "flow-change-actions";
      for (const [label, f] of [[it.versions > 1 ? "Undo last change" : "Undo", () => host.undoFunction(it.slot)], ["Remove", () => host.removeFunction(it.slot)]]) {
        const b = doc.createElement("button"); b.type = "button"; b.textContent = label; b.setAttribute("aria-label", `${label}: ${it.title}`);
        b.addEventListener("click", async () => { await f(); draw(); }); acts.append(b);
      }
      li.append(t, s, acts); return li;
    });
    const ul = doc.createElement("ul"); ul.className = "flow-changes"; ul.setAttribute("aria-label", "My changes"); ul.append(...rows);
    if (!rows.length) { const e = doc.createElement("p"); e.className = "flow-changes-empty"; e.textContent = "You haven't changed anything on this device."; root.replaceChildren(head, e); }
    else root.replaceChildren(head, ul);
  };
  draw();
  return draw;
}
