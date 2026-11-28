# __APP_NAME__

An app built on [FLOW](https://github.com/nik190799/flow): it changes while it runs. You ship signed
code into the open app, people add their own signed functions in the spots you open, every device
checks every signature before anything runs, and every change can be undone.

```sh
npm run dev        # open the printed address, then edit core/app.ts and save
```

## What you are looking at

The left of the page is a device running your app. The right is what that device knows.

| You do | What happens |
|---|---|
| Save `core/app.ts` | It compiles to WebAssembly 1.0, is signed as the next release, streams to the open device and swaps in place. What the person was typing stays. |
| Press **Sign & add** on a function | The person signs it with their own key. The device checks it against the spot you opened and runs it next to your app. You sign nothing. |
| Save `spots/pace.ts` while it runs | The device re-signs it with the person's key and swaps it. **Undo** brings back the old code and its old data. |
| Press **Let an agent add it** | The person gives an AI agent a 10-minute grant for one spot. The agent signs; the person answers for it. |
| Press **Roll back here** | A new, higher release that runs older code. Devices never go down in number, so nothing old can be replayed at them. |
| Press anything under **Try to break it** | A stranger's release, a replayed release and swapped code bytes are all refused by the device. |

## The files

| Path | What it is | Commit it? |
|---|---|---|
| `core/app.ts` | Your app, in AssemblyScript. It draws with a small set of elements (headings, text, fields, buttons, switches, groups) that a screen, a terminal, a voice or an AI agent can all use. | Yes |
| `flow.config.mjs` | What you declare: which data is personal or public, which capabilities leave the device, and which spots people may fill and with what. Every release signs it. | Yes |
| `spots/*.ts` | Example functions a person (or their AI agent) might write. `leak.ts` is there to be refused. | Yes |
| `data/today.json` | What your backend would send the device. | Yes |
| `keyring/0001.json` | The signed trust list devices start from: two root keys (one quantum-safe) and your release key. | Yes |
| `releases/0001.json`, ... | Every release you ever signed, in order. This is your version history. | Yes |
| `blobs/` | Compiled code, named by its SHA-256, so any release can run again. | Yes |
| `keys/` | Your private owner keys. | **Never.** Back them up offline. |

## Versions

Every save that changes the code or `flow.config.mjs` becomes a numbered, signed release in
`releases/`. Nothing is overwritten. `npm run releases` lists them; `npm run rollback -- 3` ships
release 3's code as the next release. Commit `releases/` and `blobs/` with your source, and git
tags can point at the release numbers you care about.

## Commands

```sh
npm run dev                  # live dev loop
npm run build                # compile and sign the next release if anything changed
npm run releases             # the history
npm run rollback -- <n>      # run release n's code again, as a new release
npm run bundle -- <dir>      # the latest release as files, for a device with no network
npm run bar                  # the seven checks an ordinary app can't pass, run on this app (needs Playwright for line 1)
```

To install a bundle on a device with no network: `npx flow install <dir> --first keyring/0001.json`.

## Going further

- The rules this app runs under: [FLOW's README](https://github.com/nik190799/flow#readme), [SPEC-A1](https://github.com/nik190799/flow/blob/main/SPEC-A1.md) and [SPEC-B1](https://github.com/nik190799/flow/blob/main/SPEC-B1.md).
- The protocol underneath: [Live Layer Protocol](https://github.com/nik190799/live-layer-protocol).
- In this dev page the person's key is made fresh on each load and state lives in memory. A real
  device keeps the person's key in its secure store and confirms enrolment with a passkey or PIN.
