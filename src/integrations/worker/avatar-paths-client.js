export function createAvatarPathsClient({ baseUrl, fetchImpl = fetch }) {
  return { async resolve(urls) {
    const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/api/avatars/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('No se pudo consultar la reparación de avatares.');
    const result = await response.json();
    if (!Array.isArray(result.items)) throw new Error('La respuesta de reparación no es válida.');
    return result.items.filter(item => typeof item.original === 'string' && typeof item.resolved === 'string'
      && /^https:\/\/raw\.githubusercontent\.com\/Svein05\/NuvioLatinoSetup\/main\/assets\/profile_icons\//.test(item.resolved));
  } };
}
