#!/usr/bin/env node
// create-flow-live: starts a new app on FLOW in one command.
//
//   npm create flow-live my-app
//   npx github:nik190799/flow create my-app        (the same, straight from GitHub)
//
// Options:
//   --name "Display Name"   the name shown in the app (default: from the folder name)
//   --flow <npm spec>       where to get FLOW from (default: github:nik190799/flow#semver:^0.1.0, the newest 0.1.x release)
//   --skip-install          only copy the files; run npm install, npm run keys and npm run build yourself
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEMPLATE = fileURLToPath(new URL("./template", import.meta.url));
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const [bold, dim, lime, red, cyan] = [c("1"), c("2"), c("38;5;154"), c("31"), c("36")];

export async function create(argv) {
  const args = [...argv];
  const opt = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
  const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  const flowSpec = opt("--flow") ?? "github:nik190799/flow#semver:^0.1.0";
  const display = opt("--name");
  const skip = flag("--skip-install");
  if (flag("--help") || flag("-h")) { console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n")); return 0; }
  const target = args.find((a) => !a.startsWith("-")) ?? "my-flow-app";
  const dir = resolve(target);
  const pkg = basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "flow-app";
  const name = display ?? basename(dir).replace(/[-_]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());

  if (existsSync(dir) && readdirSync(dir).length) { console.error(red(`${target} already exists and isn't empty. Pick another folder.`)); return 1; }
  const [major] = process.versions.node.split(".").map(Number);
  if (major < 22) { console.error(red(`FLOW needs Node 22 or later; this is ${process.version}.`)); return 1; }

  const t0 = Date.now();
  const step = (s) => console.log(`${lime("◆")} ${s}`);
  console.log(`\n${bold("FLOW")} ${dim("· functions as live overlays, without restart")}\n`);

  step(`Creating ${bold(name)} in ${cyan(relative(process.cwd(), dir) || ".")}`);
  cpSync(TEMPLATE, dir, { recursive: true });
  renameSync(join(dir, "_gitignore"), join(dir, ".gitignore"));
  const fill = (file, map) => { const p = join(dir, file); let s = readFileSync(p, "utf8"); for (const [k, v] of Object.entries(map)) s = s.split(k).join(v); writeFileSync(p, s); };
  fill("package.json", { __PKG_NAME__: pkg, __FLOW_SPEC__: flowSpec });
  fill("flow.config.mjs", { __APP_ID__: `dev.${pkg}`, __APP_NAME__: name.replace(/"/g, "") });
  fill("README.md", { __APP_NAME__: name });

  if (skip) { console.log(`\n  Next: cd ${target} && npm install && npm run keys && npm run dev\n`); return 0; }

  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const run = (cmd, a, quiet = false) => spawnSync(cmd, a, { cwd: dir, stdio: quiet ? "pipe" : "inherit", shell: process.platform === "win32", encoding: "utf8" });

  step(`Installing FLOW and the Live Layer Protocol ${dim(`(${flowSpec})`)}`);
  if (run(npm, ["install", "--no-fund", "--no-audit", "--loglevel=error"]).status !== 0) { console.error(red("npm install failed. Fix the error above, then run: npm install && npm run keys && npm run dev")); return 1; }

  step("Making your owner keys and signing keyring 1 (one root key is quantum-safe)");
  if (run(process.execPath, ["scripts/keys.mjs"]).status !== 0) return 1;

  step("Compiling your app to WebAssembly 1.0 and signing release 1");
  if (run(process.execPath, ["scripts/build.mjs", "first release"]).status !== 0) return 1;

  if (spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0 && !existsSync(join(dir, ".git"))) {
    const g = (...a) => run("git", a, true).status === 0;
    if (g("init", "-q") && g("add", "-A")) {
      const committed = g("-c", "user.name=FLOW", "-c", "user.email=flow@localhost", "commit", "-q", "--no-verify", "-m", "Start on FLOW: release 1");
      step(committed ? "Started a git repository with release 1 (your private keys are ignored)" : "Started a git repository (nothing committed yet)");
    }
  }

  console.log(`\n${lime("✔")} ${bold(name)} is ready in ${((Date.now() - t0) / 1000).toFixed(1)} s.\n`);
  console.log(`  ${dim("$")} cd ${target}`);
  console.log(`  ${dim("$")} npm run dev          ${dim("then open the address it prints")}\n`);
  console.log(`  Edit ${cyan("core/app.ts")} and save: it ships as a signed release and swaps into the open app.`);
  console.log(`  Your owner keys are in ${cyan("keys/")}. Never commit them; back them up somewhere safe.\n`);
  return 0;
}

const self = fileURLToPath(import.meta.url);
const entry = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (entry === self) process.exitCode = await create(process.argv.slice(2));
