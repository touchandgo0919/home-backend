import { problem, readBody } from './library.js';

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function toolItems(request, db, tenant, path, access) {
  const method = request.method;
  const id = path === 'pro/items' ? null : Number(path.split('/')[2]);
  if (id !== null && (!Number.isSafeInteger(id) || id < 1)) throw problem('Invalid ID.');
  // Retain access to existing data, including export and deletion, after expiry.
  if (method === 'GET' && id === null) {
    const { results } = await db.prepare(`
      SELECT id,kind,content,bookmark_id,due_date,done,revision,updated_at
      FROM tool_items WHERE tenant_id=? ORDER BY updated_at DESC,id DESC
    `).bind(tenant).all();
    return { status: 200, body: { active: access.active, items: results } };
  }
  const creating = method === 'POST' && id === null;
  const deleting = method === 'DELETE' && id !== null;
  if (!creating && !deleting && !(method === 'PUT' && id !== null)) throw problem('Method not allowed.', 405);
  if (!deleting && !access.active) throw problem('Pro access is required.', 403);

  const body = await readBody(request);
  if (!creating && (!Number.isSafeInteger(body?.revision) || body.revision < 1)) throw problem('Invalid revision.');
  const changed = result => {
    if (!result.meta.changes) throw problem('Item changed or unavailable. Reopen the tool to refresh.', 409);
    return { status: 200, body: { ok: true } };
  };
  if (deleting) {
    return changed(await db.prepare('DELETE FROM tool_items WHERE tenant_id=? AND id=? AND revision=?')
      .bind(tenant, id, body.revision).run());
  }
  const { kind, content, bookmark_id = null, due_date = null, done = 0 } = body || {};
  if (!['note', 'task'].includes(kind) || typeof content !== 'string' ||
      !content.trim() || content.length > 4000 || content.includes('\0') ||
      ![0, 1].includes(done) || (due_date !== null && !validDate(due_date)) ||
      (kind === 'note' && (done || due_date !== null))) throw problem('Invalid note or task.');
  if (bookmark_id !== null) {
    if (!Number.isSafeInteger(bookmark_id) || bookmark_id < 1) throw problem('Invalid bookmark.');
    const bookmark = await db.prepare(`SELECT b.id FROM bookmarks b
      JOIN categories c ON b.category_id=c.id AND b.tenant_id=c.tenant_id
      WHERE b.id=? AND b.tenant_id=? AND b.deleted_at IS NULL AND c.deleted_at IS NULL`)
      .bind(bookmark_id, tenant).first();
    if (!bookmark) throw problem('Bookmark unavailable.', 404);
  }
  const values = [kind, content.trim(), bookmark_id, due_date, done, Date.now()];
  if (creating) {
    const result = await db.prepare(`INSERT INTO tool_items(kind,content,bookmark_id,due_date,done,updated_at,tenant_id)
      SELECT ?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM tool_items WHERE tenant_id=?) < 500`)
      .bind(...values, tenant, tenant).run();
    if (!result.meta.changes) throw problem('Limit reached (500 notes and tasks).', 409);
    return { status: 201, body: { id: result.meta.last_row_id } };
  }
  return changed(await db.prepare(`UPDATE tool_items SET kind=?,content=?,bookmark_id=?,due_date=?,done=?,
    updated_at=?,revision=revision+1 WHERE tenant_id=? AND id=? AND revision=?`)
    .bind(...values, tenant, id, body.revision).run());
}
