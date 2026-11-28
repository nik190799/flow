// npm run bundle -- <dir>: writes the latest release as a folder a device can install with no network
// (USB stick, local share, a one-way link):  npx flow install <dir> --first keyring/0001.json
import { writeBundle } from "flow-architecture/src/bundle.js";
import * as L from "./lib.mjs";
const dir = process.argv[2] ?? "bundle";
const top = L.latest();
if (!top) { console.error("No release yet. Run npm run build first."); process.exit(1); }
writeBundle(dir, { release: top.envelope, blobs: Object.values(top.layers).map(L.blob) });
console.log(`Release ${top.version} written to ${dir}/`);
