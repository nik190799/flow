// The company's app. Run `npm run dev`, open the page, then change anything here and save:
// the running app swaps to the new code in place, and what the person was typing stays.
import { col, row, card, heading, subheading, label, big, button, input, toggle, end, getNum, setNum, getStr, setStr, eventId, cap, key } from "./ui";

// Bump this when the shape of the stored data changes, and convert old data in llp_migrate.
export function llp_schema(): i32 { return 1; }
export function llp_migrate(from: i32): void {}

export function llp_view(): void {
  const n = <i32>getNum("plan.n");
  let done = 0, minutes = 0;
  for (let i = 0; i < n; i++) {
    minutes += <i32>getNum(key("plan.", i, "min"));
    if (getNum(key("plan.", i, "done")) > 0) done++;
  }
  col();
    label(getStr("plan.day") + " · " + getStr("plan.week"));
    heading(getStr("plan.title"));
    row();
      card(); big(minutes.toString()); label("minutes"); end();
      card(); big(done.toString() + "/" + n.toString()); label("blocks done"); end();
      card(); big(getStr("plan.effort")); label("target effort"); end();
    end();
    card();
      subheading("Today's blocks");
      for (let i = 0; i < n; i++) {
        toggle("block:" + i.toString(), getNum(key("plan.", i, "done")) > 0, getStr(key("plan.", i, "name")) + " · " + getStr(key("plan.", i, "detail")));
      }
    end();
    card();
      subheading("Note to your coach");
      row();
        input("note", "How did it feel?", "send");
        button("send", "Send");
      end();
      const sent = <i32>getNum("sent.n");
      if (sent > 0) label("Sent: " + getStr("sent." + (sent - 1).toString()));
    end();
  end();
}

export function llp_event(): void {
  const id = eventId();
  if (id == "send") {
    const note = getStr("note");
    if (note.length == 0) return;
    const n = <i32>getNum("sent.n");
    setStr("sent." + n.toString(), note);
    setNum("sent.n", n + 1);
    setStr("note", "");
    cap("haptic");
  } else if (id.startsWith("block:")) {
    const k = "plan." + id.substr(6) + ".done";
    setNum(k, getNum(k) > 0 ? 0 : 1);
  }
}
