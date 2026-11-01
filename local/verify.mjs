import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const dbPath = process.env.HOME_DB_PATH;
const backupPath = process.env.HOME_BACKUP_PATH;
if (!dbPath || !backupPath) throw new Error("HOME_DB_PATH and HOME_BACKUP_PATH are required.");

const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
  const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
  if (integrity !== "ok" || foreignKeys.length) throw new Error("Database integrity check failed.");
  const counts = {};
  for (const table of ["tenants", "tenant_tokens", "categories", "bookmarks", "backup_runs"]) {
    counts[table] = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  }
  const backups = db.prepare("SELECT id, object_key, checksum FROM backup_runs WHERE status = 'success'").all();
  for (const backup of backups) {
    if (backup.object_key !== `snapshot/${backup.id}`) throw new Error("Unexpected backup key.");
    const file = await readFile(path.join(backupPath, `${backup.id}.json`));
    if (createHash("sha256").update(file).digest("hex") !== backup.checksum) {
      throw new Error(`Backup checksum failed: ${backup.id}`);
    }
  }
  console.log(JSON.stringify({ integrity, counts, verified_backups: backups.length }));
} finally {
  db.close();
}
