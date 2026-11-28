import { SOURCE, TARGET } from './config.js';
import { syncGitHub } from './github.js';

async function commits(repository, token, fetchImpl, origin) {
  try {
    const client = syncGitHub(repository, token, fetchImpl);
    const entries = await client.request(`commits?sha=${repository.branch}&per_page=12&path=${encodeURIComponent(repository.prefix)}`);
    if (!Array.isArray(entries)) return [];
    return entries.filter(entry => /^[a-f0-9]{40}$/.test(entry.sha)).map(entry => ({
      revision: entry.sha, status: 'repository', origin, count: null,
      description: String(entry.commit?.message || '').split('\n')[0].slice(0, 250),
      createdAt: Date.parse(entry.commit?.committer?.date || '') || 0,
      ...(origin === 'target' ? { commit: `https://github.com/${repository.owner}/${repository.repository}/commit/${entry.sha}` } : {}),
    }));
  } catch { return []; }
}

export async function avatarActivity(queue, env, fetchImpl) {
  const [jobs, source, target] = await Promise.all([
    queue.history(), commits(SOURCE, env.GITHUB_TOKEN, fetchImpl, 'source'),
    commits(TARGET, env.AVATAR_SYNC_TOKEN, fetchImpl, 'target'),
  ]);
  const primary = new Set(jobs.map(job => job.revision));
  const mirrored = new Set(jobs.map(job => job.commit?.split('/').at(-1)).filter(Boolean));
  return [...jobs, ...source.filter(item => !primary.has(item.revision)), ...target.filter(item => !mirrored.has(item.revision))]
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 40);
}
