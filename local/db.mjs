import { DatabaseSync } from "node:sqlite";

class BoundStatement {
  constructor(database, sql, values = []) {
    this.database = database;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new BoundStatement(this.database, this.sql, values);
  }

  execute() {
    const statement = this.database.prepare(this.sql);
    if (statement.columns().length) {
      return { results: statement.all(...this.values) };
    }
    const result = statement.run(...this.values);
    return {
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid),
      },
    };
  }

  async first() {
    return this.database.prepare(this.sql).get(...this.values) || null;
  }

  async all() {
    return { results: this.database.prepare(this.sql).all(...this.values) };
  }

  async run() {
    return this.execute();
  }
}

export function openDatabase(path) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
  sqlite.exec(`CREATE TABLE IF NOT EXISTS local_rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  return {
    sqlite,
    prepare(sql) {
      return new BoundStatement(sqlite, sql);
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    registrationLimiter() {
      return {
        async limit({ key }) {
          const now = Date.now();
          const bucket = Math.floor(now / 60000);
          const result = sqlite.prepare(`INSERT INTO local_rate_limits (key, count, expires_at)
            VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count`)
            .get(`${key}:${bucket}`, (bucket + 1) * 60000);
          return { success: result.count <= 10 };
        },
      };
    },
  };
}
