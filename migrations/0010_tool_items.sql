CREATE TABLE IF NOT EXISTS tool_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('note','task')),
  content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 4000),
  bookmark_id INTEGER REFERENCES bookmarks(id) ON DELETE SET NULL,
  due_date TEXT,
  done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  CHECK(kind = 'task' OR (due_date IS NULL AND done = 0))
);
CREATE INDEX IF NOT EXISTS tool_items_by_tenant ON tool_items(tenant_id,updated_at DESC);
CREATE INDEX IF NOT EXISTS tool_items_by_bookmark ON tool_items(bookmark_id);
