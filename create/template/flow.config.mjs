// What the owner (you, the company) declares. Every release signs this, so a device knows exactly
// which parts of the app people may change, with what, and where their data may go.
export default {
  app: "__APP_ID__",
  name: "__APP_NAME__",

  // The company's own code: slot name -> AssemblyScript source. Edit it while `npm run dev` runs.
  core: { main: "core/app.ts" },
  // The state keys each core slot owns. Nothing else may write them.
  owns: { main: ["plan.", "note", "sent."] },
  // The capabilities each core slot may call.
  caps: { main: ["haptic"] },

  // How sensitive each part of the data is: public, personal or secret. Unlabelled data counts as personal.
  data: { "plan.": "personal", "note": "personal", "sent.": "personal", "club.": "public" },
  // Which capabilities carry data off the device.
  capabilities: { haptic: { egress: false }, share: { egress: true } },

  // The spots you open for people's own functions (FLOW calls them directions). A function there may
  // read only these keys and use only these capabilities, and only public data may leave through it.
  directions: {
    insights: { read: ["plan.", "club."], caps: ["haptic", "share"], egress: "public", max: 4, after: "main" },
  },

  // Functions a person (or an AI agent working for them) might write for the spots above. They are
  // compiled here for convenience, but they are signed on the device by the person, never by you.
  functions: {
    pace:   { file: "spots/pace.ts",   direction: "insights", by: "person", reads: ["plan."], caps: [],        title: "My race pace",     intent: "Turn my goal time into the pace for today's blocks" },
    next:   { file: "spots/next.ts",   direction: "insights", by: "agent",  reads: ["plan."], caps: ["haptic"], title: "Up next",          intent: "Show the next block and buzz me when I start it" },
    invite: { file: "spots/invite.ts", direction: "insights", by: "person", reads: ["club."], caps: ["share"],  title: "Invite a friend",  intent: "Share the club's next group run" },
    leak:   { file: "spots/leak.ts",   direction: "insights", by: "person", reads: ["plan."], caps: ["share"],  title: "Post my session",  intent: "Upload today's training to a feed" },
  },
};
