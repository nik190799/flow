// A2 soak-test layer (version 2): a field, a slider and a long keyed list, so a person can type, drag
// and scroll while the code behind them is swapped every second. Both versions draw the same elements
// with the same keys; only the words change.
import { el, attr, end, heading, label, input, button, getNum, setNum, getStr, setStr, eventId } from "../../node_modules/live-layer-protocol/sdk/assemblyscript/llp";

export function llp_schema(): i32 { return 1; }

export function llp_view(): void {
  el("col");
    heading("Board · v2");
    el("row"); attr("key", "compose");
      input("draft", "Type a note", "add");
      button("add", "Add");
    end();
    el("slider"); attr("key", "level"); attr("label", "Level"); attr("bind", "level"); attr("min", "0"); attr("max", "100"); end();
    const lv = getStr("level");
    label("Level · v2: " + (lv.length > 0 ? lv : "0"));
    label("Notes: " + (<i32>getNum("notes.n")).toString());
    el("list"); attr("label", "Rows");
    for (let i = 0; i < 300; i++) {
      el("row"); attr("key", "r" + i.toString());
        label("Row " + i.toString() + " · v2");
      end();
    }
    end();
  end();
}

export function llp_event(): void {
  if (eventId() == "add") {
    const n = <i32>getNum("notes.n");
    setStr("notes." + n.toString(), getStr("draft"));
    setNum("notes.n", n + 1);
    setStr("draft", "");
  }
}
