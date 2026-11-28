// Proof 4: one swap a second for SOAK_S seconds (600 for the full proof) while a person types,
// scrolls and drags in real Chromium. Run alone with `npm run proof:a2`; the bar runs a short version.
import { createRequire } from "node:module";
import { serve } from "../tools/serve.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

export async function runSoak({ seconds = Number(process.env.SOAK_S ?? 30) } = {}) {
  const server = serve("bar/a2-page.html");
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage({ viewport: { width: 900, height: 900 } });
    const errors = []; p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(`http://127.0.0.1:${server.address().port}/`);
    await p.waitForFunction(() => window.__ready, null, { timeout: 60000 });
    const aria = await p.evaluate(() => window.flow.aria());
    // The company ships once a second, from inside the page, whatever the person is doing.
    await p.evaluate(() => { window.__timer = setInterval(() => window.flow.swap(), 1000); });
    const input = p.locator('input[data-bind="draft"]'), list = p.locator("[role=list]"), slider = p.locator('input[data-bind="level"]');
    const end = Date.now() + seconds * 1000;
    let typed = "", round = 0, lostText = 0, scrollJumps = 0, dragMiss = 0, notes = 0;
    const words = "the quick brown fox jumps over the lazy dog while the code changes underneath".split(" ");
    while (Date.now() < end) {
      round++;
      // Type a sentence, one key at a time, then send it with Enter.
      await input.click();
      typed = "";
      for (const w of words.slice(0, 4 + (round % 6))) { const s = (typed ? " " : "") + w; await p.keyboard.type(s, { delay: 25 }); typed += s; }
      const field = await input.inputValue();
      if (field !== typed) lostText++;
      await p.keyboard.press("Enter"); notes++;
      // Scroll the list with the wheel, then watch it through at least one swap.
      const box = await list.boundingBox();
      await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await p.mouse.wheel(0, 120 + (round % 5) * 90);
      await p.waitForTimeout(150);
      const s0 = await list.evaluate((el) => el.scrollTop);
      await p.waitForTimeout(1100);
      if ((await list.evaluate((el) => el.scrollTop)) !== s0) scrollJumps++;
      if (s0 > 6000) await list.evaluate((el) => { el.scrollTop = 0; });
      // Drag the slider's thumb slowly across, through at least one swap, and let go at a known place.
      const sb = await slider.boundingBox();
      const from = 0.1 + (round % 3) * 0.1, to = 0.6 + (round % 4) * 0.1;
      await p.mouse.move(sb.x + sb.width * from, sb.y + sb.height / 2);
      await p.mouse.down();
      for (let i = 1; i <= 30; i++) { await p.mouse.move(sb.x + sb.width * (from + ((to - from) * i) / 30), sb.y + sb.height / 2); await p.waitForTimeout(40); }
      await p.mouse.up();
      const want = Math.round(to * 100), got = Number(await slider.inputValue());
      if (Math.abs(got - want) > 2) dragMiss++;
    }
    await p.evaluate(() => clearInterval(window.__timer));
    await p.waitForTimeout(1200);
    const swaps = await p.evaluate(() => window.flow.swaps());
    const state = await p.evaluate(() => window.flow.state());
    const churn = await p.evaluate(() => window.flow.churn());
    // Misses on swaps the person wasn't touching anything during; those that overlapped their own input are reported apart.
    const count = (k) => swaps.filter((s) => !s.userActive && !s[k]).length;
    const overlapped = swaps.filter((s) => s.userActive).length;
    const overlapMoved = swaps.filter((s) => s.userActive && !(s.focusKept && s.scrollKept && s.sliderKept)).length;
    return { ok: true, seconds, rounds: round, errors, aria, swaps: swaps.length, failed: swaps.filter((s) => !s.ok).length,
      sameNodesMiss: count("sameNodes"), focusMiss: count("focusKept"), textMiss: count("textKept"), scrollMiss: count("scrollKept"), sliderMiss: count("sliderKept"),
      overlapped, overlapMoved, lostText, scrollJumps, dragMiss, churn, notesWanted: notes, notes: state.notes, maxMs: Math.max(...swaps.map((s) => s.ms ?? 0)) };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { await browser.close(); server.close(); }
}
if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await runSoak(), null, 1));
