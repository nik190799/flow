// "Post my session": reads the personal training plan AND asks for the share capability, which leaves
// the device. The insights spot lets only public data out, so every device refuses this function
// (would_leak) before any of its code is fetched. It is here so you can watch that happen.
import { card, row, subheading, button, end, getStr, eventId, cap } from "../core/ui";

export function llp_schema(): i32 { return 1; }
export function llp_migrate(from: i32): void {}

export function llp_view(): void {
  card(); subheading("Post my session"); row(); button("post", "Post"); end(); end();
}

export function llp_event(): void { if (eventId() == "post") cap("share", getStr("plan.title")); }
