// Small helpers on top of the LLP layer SDK. A layer draws with these elements only; every surface
// (screen, terminal, voice, an AI agent) understands them, so you never write a UI twice.
export { col, row, card, heading, label, big, button, input, toggle, end, el, attr, text, getNum, setNum, getStr, setStr, eventId, cap, fmt } from "../node_modules/live-layer-protocol/sdk/assemblyscript/llp";
import { el, attr, text, end } from "../node_modules/live-layer-protocol/sdk/assemblyscript/llp";

export function subheading(s: string): void { el("heading"); attr("level", "2"); text(s); end(); }
export function key(prefix: string, i: i32, field: string): string { return prefix + i.toString() + "." + field; }
