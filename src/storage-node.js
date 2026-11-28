// Storage in a directory, for a host running under Node (a kiosk, a server, a test).
// write() puts the bytes in a temporary file, flushes it to disk, renames it over the old file and
// flushes the directory, so after a power cut either the old file or the new one is there.
import { open, rename, readFile, mkdir, rm } from "node:fs/promises";
import { join, dirname } from "node:path";

export function dirStorage(dir) {
  let n = 0;
  const path = (name) => {
    if (!/^[a-z0-9._/-]+$/i.test(name) || name.split("/").some((p) => p === "" || p === "." || p === "..")) throw new Error(`bad storage name ${name}`);
    return join(dir, name);
  };
  const syncDir = async (d) => { try { const h = await open(d, "r"); try { await h.sync(); } finally { await h.close(); } } catch { /* some systems can't open a directory */ } };
  return {
    dir,
    async read(name) {
      try { return new Uint8Array(await readFile(path(name))); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    },
    async write(name, bytes) {
      const p = path(name), tmp = `${p}.${process.pid}.${++n}.tmp`;
      await mkdir(dirname(p), { recursive: true });
      const h = await open(tmp, "w");
      try { await h.writeFile(bytes); await h.sync(); } finally { await h.close(); }
      await rename(tmp, p);
      await syncDir(dirname(p));
    },
    async remove(name) { await rm(path(name), { force: true }); },
  };
}
