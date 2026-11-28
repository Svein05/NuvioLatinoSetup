import { avatarPath, SOURCE, TARGET, SyncError, validSha } from './config.js';

export function sourceFiles(tree) {
  const files = tree.entries.filter(entry => entry.path?.startsWith(SOURCE.prefix)
    && /\.(webp|png|jpe?g|svg)$/i.test(entry.path)).map(entry => ({
    path: TARGET.prefix + entry.path.slice(SOURCE.prefix.length), sha: entry.sha, mode: entry.mode, type: entry.type,
  }));
  if (!files.length || files.some(file => !avatarPath(file.path) || !validSha(file.sha)
    || file.mode !== '100644' || file.type !== 'blob')) {
    throw new SyncError('El origen está vacío o contiene avatares no compatibles; no se eliminará nada.', { permanent: true });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function conflict(path) {
  throw new SyncError(`Conflicto en ${path}. Se conservó el archivo del destino; requiere revisión.`, { permanent: true });
}

function assertWritable(file, current, owned, paths) {
  if (current && (current.type !== 'blob' || current.mode !== '100644')) conflict(file.path);
  if (current && current.sha !== file.sha && current.sha !== owned[file.path]) conflict(file.path);
  const parts = file.path.split('/');
  for (let index = 1; index < parts.length; index++) {
    const parent = paths.get(parts.slice(0, index).join('/'));
    if (parent && parent.type !== 'tree') conflict(file.path);
  }
}

/** Never adopt differing files, delete unowned paths, or overwrite destination-side edits. */
export function planChanges(files, tree, manifest) {
  const paths = new Map(tree.entries.map(entry => [entry.path, entry]));
  const wanted = new Set(files.map(file => file.path));
  const owned = manifest?.files || {};
  const edits = [];
  for (const file of files) {
    const current = paths.get(file.path);
    assertWritable(file, current, owned, paths);
    if (current?.sha !== file.sha) edits.push({ path: file.path, sha: file.sha, ready: false });
  }
  for (const [path, sha] of Object.entries(owned)) {
    if (wanted.has(path) || !paths.has(path)) continue;
    const current = paths.get(path);
    if (current.sha !== sha || current.type !== 'blob' || current.mode !== '100644') conflict(path);
    edits.push({ path, sha: null, ready: true });
  }
  return edits;
}
