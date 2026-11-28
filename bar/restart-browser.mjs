// FLOW in a real browser tab, closed and opened again: state kept in IndexedDB (revision B2).
import { createRequire } from "node:module";
import { serve } from "../tools/serve.mjs";
import { generateKey } from "../src/index.js";
const { chromium } = createRequire(import.meta.url)("playwright");

export async function runRestartBrowser() {
  const server = serve("bar/restart-page.html");
  const browser = await chromium.launch();
  try {
    const K = Object.fromEntries(await Promise.all([["r1", "p256"], ["rel", "p256"], ["ana", "p256"], ["q1", "slh-dsa-sha2-128s"], ["spare", "slh-dsa-sha2-128s"]].map(async ([n, s]) => [n, await generateKey(s)])));
    const ctx = await browser.newContext();
    await ctx.addInitScript((k) => { window.__keys = k; }, K);
    const url = `http://127.0.0.1:${server.address().port}/`;
    let p = await ctx.newPage();
    await p.goto(url); await p.waitForFunction(() => window.__ready, null, { timeout: 60000 });
    const installed = await p.evaluate(() => window.flow.setup());
    await p.fill('input[data-bind="draft"]', "Write spec"); await p.click('button[data-act="add"]');
    await p.click('button[data-act="cheer"]');
    await p.type('input[data-bind="draft"]', "typed, not sent");
    await p.waitForTimeout(100);
    const before = await p.evaluate(() => window.flow.state());
    await p.close();
    // A new tab, and no network for code this time.
    await ctx.addInitScript(() => { window.__offline = true; });
    p = await ctx.newPage();
    await p.goto(url); await p.waitForFunction(() => window.__ready, null, { timeout: 60000 });
    const after = await p.evaluate(() => window.flow.state());
    const restored = await p.evaluate(() => window.flow.restored);
    const draft = await p.inputValue('input[data-bind="draft"]');
    return { ok: true, installed, before, after, restored, draft };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { await browser.close(); server.close(); }
}
if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await runRestartBrowser(), null, 1));
