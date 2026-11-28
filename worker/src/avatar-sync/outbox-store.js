import { SOURCE, SyncError, validSha } from './config.js';

function validateOperation(operation) {
  if (![operation?.revision, operation?.parent, operation?.tree].every(validSha)
    || !Array.isArray(operation.entries) || !operation.entries.length || operation.entries.length > (operation.mode === 'mirror' ? 10000 : 200)
    || operation.entries.some(entry => !entry.path?.startsWith(SOURCE.prefix)
      || entry.path.split('/').some(part => !part || ['.', '..'].includes(part))
      || entry.path.includes('\\') || (entry.sha !== null && !validSha(entry.sha)))) {
    throw new SyncError('La operación de sincronización no es válida.', { permanent: true });
  }
}

/** Only immutable Git references and affected paths are stored, never image bodies or credentials. */
export function createOutboxStore(storage) {
  const sql = storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS avatar_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, revision TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS avatar_outbox_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS avatar_path_aliases (old_path TEXT PRIMARY KEY, new_path TEXT NOT NULL, prefix INTEGER NOT NULL);`);
  function get(revision) {
    const row = [...sql.exec('SELECT value FROM avatar_outbox WHERE revision = ?', revision)][0];
    return row ? JSON.parse(row.value) : null;
  }
  function update(revision, changes) {
    const previous = get(revision);
    if (!previous) throw new SyncError('No se encontró la operación pendiente.');
    const next = { ...previous, ...changes, updatedAt: Date.now() };
    sql.exec('UPDATE avatar_outbox SET status = ?, value = ? WHERE revision = ?', next.status, JSON.stringify(next), revision);
    return next;
  }
  function prepare(operation) {
    validateOperation(operation);
    if (get(operation.revision)) return get(operation.revision);
    const job = { ...operation, status: operation.mode === 'mirror' ? 'ready' : 'prepared',
      phase: operation.mode === 'mirror' ? 'mirror-copy' : 'source', createdAt: Date.now(),
      updatedAt: Date.now(), failures: 0, copied: operation.mode === 'mirror' ? operation.copied || [] : [], message: '', nextRetryAt: null };
    if (new TextEncoder().encode(JSON.stringify(job)).byteLength > 1500000) throw new SyncError('La operación supera el tamaño permitido; no se modificó el destino.', { permanent: true });
    sql.exec('INSERT INTO avatar_outbox (revision, status, value) VALUES (?, ?, ?)', job.revision, job.status, JSON.stringify(job));
    return job;
  }
  function recordAliases(revision) {
    const job = get(revision);
    if (!job || job.aliasesRecorded) return;
    storage.transactionSync(() => {
      for (const rename of job.renames || []) {
        if (![rename.from, rename.to].every(path => typeof path === 'string' && path.startsWith(SOURCE.prefix)
          && !path.includes('\\') && !path.split('/').some(part => ['.', '..'].includes(part)))) continue;
        sql.exec('INSERT OR REPLACE INTO avatar_path_aliases (old_path, new_path, prefix) VALUES (?, ?, ?)',
          rename.from, rename.to, Number(Boolean(rename.prefix)));
      }
      update(revision, { aliasesRecorded: true });
    });
  }
  return { get, update, prepare, recordAliases,
    aliases: () => [...sql.exec('SELECT old_path, new_path, prefix FROM avatar_path_aliases')],
    next: () => {
      const row = [...sql.exec("SELECT value FROM avatar_outbox WHERE status NOT IN ('completed', 'cancelled') ORDER BY seq LIMIT 1")][0];
      return row ? JSON.parse(row.value) : null;
    },
    history: () => [...sql.exec('SELECT value FROM avatar_outbox ORDER BY seq DESC LIMIT 30')].map(row => {
      const job = JSON.parse(row.value);
      return { id: job.revision, revision: job.sourceRevision || job.revision, mode: job.mode || 'delta', status: job.status, createdAt: job.createdAt,
        completedAt: job.completedAt, commit: job.commit, count: job.entries.length, message: job.message };
    }),
    pendingCount: () => [...sql.exec("SELECT COUNT(*) AS count FROM avatar_outbox WHERE status NOT IN ('completed', 'cancelled')")][0].count,
    meta: key => {
      const row = [...sql.exec('SELECT value FROM avatar_outbox_meta WHERE key = ?', key)][0];
      return row ? JSON.parse(row.value) : null;
    },
    setMeta: (key, value) => sql.exec('INSERT OR REPLACE INTO avatar_outbox_meta (key, value) VALUES (?, ?)', key, JSON.stringify(value)),
  };
}
