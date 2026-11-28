# create-flow-live

Start a new app on [FLOW](https://github.com/nik190799/flow) in one command.

```sh
npm create flow-live my-app
cd my-app
npm run dev
```

Until the package is published on npm, the same thing runs straight from GitHub:

```sh
npx github:nik190799/flow create my-app
```

You get a working app (a training-session app called by your folder's name) with:

- **A live dev loop.** Save `core/app.ts` and it compiles to WebAssembly 1.0, is signed as the next
  release and swaps into the open app in about two seconds. Text the person was typing stays.
- **Owner-open spots.** `flow.config.mjs` opens one spot, `insights`, and says what a function there may
  read, which capabilities it may use, and that only public data may leave through it.
- **People's own functions.** Four example functions in `spots/`: one the person signs, one an AI agent
  signs under the person's ten-minute grant, one that shares only public data, and one that every
  device refuses because it would send personal data out.
- **Versions and rollback.** Every release is a numbered, signed file in `releases/`. Roll back from the
  page or with `npm run rollback -- <n>`, which ships older code as a new, higher release.
- **The bar.** `npm run bar` runs the seven checks an ordinary app can't pass against the new app, in
  a scratch copy so your files and keys are never touched.

Options: `--name "Display Name"`, `--flow <npm spec>` (where FLOW comes from; default
`github:nik190799/flow#semver:^0.1.0`, the newest 0.1.x release, pinned to an exact commit in the new
app's lockfile), `--skip-install`.

Needs Node 22 or later. Line 1 of `npm run bar` drives a real browser and needs Playwright.
