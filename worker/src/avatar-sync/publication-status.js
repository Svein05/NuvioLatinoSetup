export function publicationStatus(store, revision) {
  const job = store.get(revision);
  if (!job) return { status: 'unavailable', revision, message: 'No se encontró el estado de esta publicación. Vuelve a comprobarlo.' };
  const wanted = new Set(job.entries.filter(entry => entry.type === 'blob' && entry.sha).map(entry => entry.sha));
  const copied = new Set(job.copied || []);
  return { revision, status: job.status === 'completed' ? 'completed'
    : ['attention', 'cancelled'].includes(job.status) ? 'attention' : job.status === 'copying' ? 'syncing' : 'pending',
  phase: job.phase, message: job.message || '', total: job.entries.length,
  blobTotal: wanted.size, blobCopied: [...wanted].filter(sha => copied.has(sha)).length,
  commit: job.commit || null, nextRetryAt: job.nextRetryAt || null,
  retryable: job.status === 'attention' && store.next()?.revision === revision };
}
