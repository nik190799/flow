// The same view as a list of actions an AI agent may call. An agent gets exactly the actions a person
// has on screen, no more: each button and switch is one tool, and a text field that submits to a
// button becomes that tool's input.
import { items } from "./meaning.js";

export function asTools(slot, tree) {
  const all = items(tree), fields = all.filter((m) => m.role === "textbox");
  const acts = all.filter((m) => m.role === "button" || m.role === "switch").map((m) => ({
    slot, action: m.action,
    description: m.role === "button" ? m.name : `Turn "${m.name}" ${m.on ? "off" : "on"}`,
    fields: fields.filter((f) => f.submit === m.action).map((f) => ({ field: f.field, hint: f.name })),
  }));
  // A slider is a tool that sets one number, inside its range, like dragging it by hand.
  const sliders = all.filter((m) => m.role === "slider").map((m) => ({
    slot, action: `set:${m.field}`, description: `Set "${m.name}" to a number from ${m.min} to ${m.max}`,
    fields: [{ field: m.field, hint: m.name, min: m.min, max: m.max, step: m.step }], set: true,
  }));
  return [...acts, ...sliders];
}
