// "Up next": the kind of function an AI agent writes for a person, under a time-limited grant from them.
// It reads the plan and may use the haptic capability, nothing else.
import { card, row, subheading, label, big, button, end, getNum, getStr, eventId, cap, key } from "../core/ui";

export function llp_schema(): i32 { return 1; }
export function llp_migrate(from: i32): void {}

export function llp_view(): void {
  const n = <i32>getNum("plan.n");
  let next = -1;
  for (let i = 0; i < n; i++) if (getNum(key("plan.", i, "done")) == 0) { next = i; break; }
  card();
    subheading("Up next");
    if (next < 0) { big("All done"); label("Every block is ticked. Cool down and stretch."); }
    else {
      big(getStr(key("plan.", next, "name")));
      label(getStr(key("plan.", next, "detail")));
      row(); button("buzz", "Buzz me when I start"); end();
    }
  end();
}

export function llp_event(): void { if (eventId() == "buzz") cap("haptic", "start"); }
