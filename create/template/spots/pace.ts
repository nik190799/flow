// "My race pace": a function a person writes (or asks an AI agent to write) for the "insights" spot.
// It reads the plan, which the spot offers, and keeps its own data under fn/insights/pace/.
// While `npm run dev` runs, save this file and the device re-signs and swaps it in place.
import { card, row, subheading, label, big, button, input, end, getNum, setNum, getStr, eventId, key } from "../core/ui";

const MINE = "fn/insights/pace/";
export function llp_schema(): i32 { return 1; }
export function llp_migrate(from: i32): void {}

function mmss(secs: i32): string {
  const s = secs % 60;
  return (secs / 60).toString() + ":" + (s < 10 ? "0" : "") + s.toString();
}
function parse(t: string): i32 {
  const at = t.indexOf(":");
  if (at < 1) return 0;
  const m = I32.parseInt(t.substr(0, at)), s = I32.parseInt(t.substr(at + 1));
  if (isNaN(<f64>m) || isNaN(<f64>s) || m < 0 || s < 0 || s > 59) return 0;
  return m * 60 + s;
}

export function llp_view(): void {
  const n = <i32>getNum("plan.n");
  let hard = 0;
  for (let i = 0; i < n; i++) if (getStr(key("plan.", i, "name")).startsWith("Threshold")) hard++;
  const goal = <i32>getNum(MINE + "secs");
  card();
    subheading("My race pace");
    if (goal > 0) {
      big(mmss(goal / 10) + " /km");
      label("10K in " + mmss(goal) + " · hold " + mmss(goal / 10 + 6) + " /km on your " + hard.toString() + " threshold blocks");
    } else {
      label("Set a 10K goal and every threshold block gets its pace.");
    }
    row();
      input(MINE + "goal", "Goal 10K time, like 45:00", "set");
      button("set", "Set goal");
    end();
  end();
}

export function llp_event(): void {
  if (eventId() == "set") {
    const secs = parse(getStr(MINE + "goal"));
    if (secs > 0) setNum(MINE + "secs", <f64>secs);
  }
}
