import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';
import { createBackup } from '../src/backups.js';

test('notes and tasks are free for signed-in accounts, convert cleanly, reject stale updates, and require Pro for backup downloads', async () => {
  const { sql, call, env } = setup();
  const admin = 'platform-test-token';
  const user = (await call('auth/register', { name: 'Second', registration_key: '7'.repeat(64) })).body.token;
  const note = { kind: 'note', content: 'Look up an article' };
  // Free accounts cannot link another tenant's bookmark, and can create their own notes/tasks freely.
  assert.equal((await call('pro/items', { ...note, bookmark_id: 1 }, user)).status, 404);
  const id = (await call('pro/items', { ...note, bookmark_id: 1 }, admin)).body.id;
  const path = 'pro/items/' + id;
  assert.deepEqual((await call('pro/items', null, user)).body.items, []);
  assert.equal((await call(path, { ...note, revision: 1 }, user, 'PUT')).status, 409);
  assert.equal((await call(path, { revision: 1 }, user, 'DELETE')).status, 409);
  const task = { ...note, kind: 'task', bookmark_id: 1, revision: 1, due_date: '2027-02-28' };
  assert.equal((await call(path, { ...task, due_date: '2027-02-29' }, admin, 'PUT')).status, 400);
  assert.equal((await call(path, task, admin, 'PUT')).status, 200);
  assert.equal((await call(path, task, admin, 'PUT')).status, 409);
  const converted = (await call('pro/items', null, admin)).body.items;
  assert.equal(converted.length, 1);
  assert.equal(converted[0].bookmark_id, 1);
  assert.equal(converted[0].kind, 'task');
  const second = (await call('pro/items', { ...note, content: 'Second account' }, user)).body.id;
  assert.equal((await call('pro/items/' + second, { ...note, content: 'Edited free note', revision: 1 }, user, 'PUT')).status, 200);
  const store = new Map();
  env.HOME_BACKUPS = { put: async (k, v) => store.set(k, v), get: async k => store.get(k) };
  const backup = await createBackup(env);
  assert.equal(backup.counts.tool_items, 2);
  // Automatic backup download requires Pro entitlement.
  assert.equal((await call('backups/' + backup.id, null, user)).status, 403);
  await call('pro/admin/entitlements/2', { expires_at: null }, admin, 'PUT');
  const own = (await call('backups/' + backup.id, null, user)).body.tool_items;
  assert.deepEqual(own.map(item => item.content), ['Edited free note']);
  sql.exec('UPDATE tenant_entitlements SET expires_at=1 WHERE tenant_id=2');
  assert.equal((await call('backups/' + backup.id, null, user)).status, 403);
  assert.equal((await call('pro/items/' + second, { revision: 2 }, user, 'DELETE')).status, 200);
  sql.exec('DELETE FROM bookmarks WHERE id=1');
  assert.equal((await call('pro/items', null, admin)).body.items[0].bookmark_id, null);
});
