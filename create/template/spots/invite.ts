// "Invite a friend": reads only the club's public details and shares them. Public data may leave
// through the insights spot, so the device allows it.
import { card, row, subheading, label, button, end, getStr, eventId, cap } from "../core/ui";

export function llp_schema(): i32 { return 1; }
export function llp_migrate(from: i32): void {}

export function llp_view(): void {
  card();
    subheading(getStr("club.name"));
    label(getStr("club.next"));
    row(); button("invite", "Invite a friend"); end();
  end();
}

export function llp_event(): void { if (eventId() == "invite") cap("share", getStr("club.name") + ": " + getStr("club.next")); }
