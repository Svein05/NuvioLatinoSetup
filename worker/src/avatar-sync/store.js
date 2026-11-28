/** SQL state updates are synchronous; RPC notifications can interleave safely with GitHub I/O. */
export function createSyncStore(storage) {
  const sql = storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS sync_state (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS desired (path TEXT PRIMARY KEY, sha TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS edits (path TEXT PRIMARY KEY, sha TEXT, ready INTEGER NOT NULL);`);
  const read = () => JSON.parse([...sql.exec('SELECT value FROM sync_state WHERE id = 1')][0]?.value || '{}');
  function patch(changes) {
    const next = { ...read(), ...changes, updatedAt: Date.now() };
    sql.exec('INSERT OR REPLACE INTO sync_state (id, value) VALUES (1, ?)', JSON.stringify(next));
    return next;
  }
  function plan(files, edits, changes) {
    storage.transactionSync(() => {
      sql.exec('DELETE FROM desired');
      sql.exec('DELETE FROM edits');
      for (const file of files) sql.exec('INSERT INTO desired (path, sha) VALUES (?, ?)', file.path, file.sha);
      for (const edit of edits) sql.exec('INSERT INTO edits (path, sha, ready) VALUES (?, ?, ?)', edit.path, edit.sha, Number(edit.ready));
      patch(changes);
    });
  }
  return { read, patch, plan,
    files: () => [...sql.exec('SELECT path, sha FROM desired ORDER BY path')],
    edits: () => [...sql.exec('SELECT path, sha FROM edits ORDER BY path')],
    pending: () => [...sql.exec('SELECT path, sha FROM edits WHERE ready = 0 ORDER BY path LIMIT 3')],
    ready: path => sql.exec('UPDATE edits SET ready = 1 WHERE path = ?', path),
    progress: () => [...sql.exec('SELECT COUNT(*) AS total, COALESCE(SUM(ready), 0) AS copied FROM edits')][0],
  };
}
