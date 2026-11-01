import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const snapshotName = (key) => {
  const match = /^snapshot\/([a-f0-9-]{36})$/.exec(key);
  if (!match) throw new Error("Invalid backup key.");
  return `${match[1]}.json`;
};

export function fileBackups(directory) {
  const objectPath = (key) => path.join(directory, snapshotName(key));
  return {
    async get(key) {
      try {
        return await readFile(objectPath(key), "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async put(key, content) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const destination = objectPath(key);
      const temporary = `${destination}.${randomUUID()}.tmp`;
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(content);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, destination);
      const folder = await open(directory, "r");
      try { await folder.sync(); } finally { await folder.close(); }
    },
    async prune(db, now = Date.now()) {
      const valid = new Set(db.sqlite.prepare("SELECT object_key FROM backup_runs WHERE status = 'success' AND created_at > ?")
        .all(now - 35 * 86400000).map((row) => snapshotName(row.object_key)));
      for (const name of await readdir(directory)) {
        if (!/^[a-f0-9-]{36}\.json$/.test(name) || valid.has(name)) continue;
        const file = path.join(directory, name);
        if ((await stat(file)).mtimeMs < now - 35 * 86400000) await rm(file);
      }
    },
  };
}
