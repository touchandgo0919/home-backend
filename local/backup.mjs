import { openDatabase } from "./db.mjs";
import { fileBackups } from "./kv.mjs";
import { scheduledBackup } from "../src/backups.js";

if (!process.env.HOME_DB_PATH || !process.env.HOME_BACKUP_PATH) {
  throw new Error("HOME_DB_PATH and HOME_BACKUP_PATH are required.");
}
const DB = openDatabase(process.env.HOME_DB_PATH);
const HOME_BACKUPS = fileBackups(process.env.HOME_BACKUP_PATH);
try {
  await scheduledBackup({ DB, HOME_BACKUPS });
  await HOME_BACKUPS.prune(DB);
  DB.sqlite.exec("DELETE FROM local_rate_limits WHERE expires_at < " + Date.now());
  console.log("Home backup completed.");
} finally {
  DB.sqlite.close();
}
