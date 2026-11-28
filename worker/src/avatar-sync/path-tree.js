import { SyncError, validSha } from './config.js';

/** Read only directories needed by this operation; never enumerate the avatar catalog. */
export function createPathReader(client, root, rejectCaseVariants = false) {
  const cache = new Map();
  async function directory(sha) {
    if (!cache.has(sha)) cache.set(sha, client.request(`git/trees/${sha}`).then(result => {
      if (result.truncated || !Array.isArray(result.tree)) throw new SyncError('El directorio está incompleto; no se publicará la operación.', { permanent: true });
      return result.tree;
    }));
    return cache.get(sha);
  }
  return async path => {
    const parts = path.split('/');
    let tree = root;
    for (let index = 0; index < parts.length; index++) {
      const entries = await directory(tree);
      const entry = entries.find(item => item.path === parts[index]);
      if (!entry && rejectCaseVariants && entries.some(item => item.path.normalize('NFC').toLowerCase()
        === parts[index].normalize('NFC').toLowerCase())) {
        throw new SyncError(`Ya existe una ruta que solo cambia en mayúsculas o acentos: ${parts.slice(0, index + 1).join('/')}`, { permanent: true });
      }
      if (!entry) return null;
      if (!validSha(entry.sha)) throw new SyncError('GitHub devolvió una referencia de archivo inválida.');
      if (index === parts.length - 1) return entry;
      if (entry.type !== 'tree') throw new SyncError(`Una ruta intermedia está ocupada por un archivo: ${parts.slice(0, index + 1).join('/')}`, { permanent: true });
      tree = entry.sha;
    }
    return null;
  };
}
