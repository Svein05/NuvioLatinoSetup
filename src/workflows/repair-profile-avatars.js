/** Only explicit server-side rename records can cause a profile update; filenames are never guessed. */
export async function repairProfileAvatars({ profiles, session, isCurrent, services }) {
  const urls = [...new Set(profiles.map(profile => profile.avatar_url).filter(url => typeof url === 'string'))];
  if (!urls.length || !isCurrent()) return profiles;
  let mappings;
  try { mappings = await services.resolve(urls); }
  catch { services.notify('No se pudieron revisar las rutas de los avatares. Puedes volver a intentarlo al entrar.', 'warning'); return profiles; }
  let attempted = false;
  let failed = false;
  for (const profile of profiles) {
    const mapping = mappings.find(item => item.original === profile.avatar_url && item.resolved !== item.original);
    if (!mapping || !isCurrent()) continue;
    attempted = true;
    try {
      await services.client.updateProfileAvatar({ apiUrl: services.config.NUVIO_API_URL,
        apikey: services.config.NUVIO_PUBLIC_ANON_KEY, ...session,
        profileId: profile.profile_index ?? profile.id, avatarUrl: mapping.resolved, expectedAvatarUrl: mapping.original });
    } catch { failed = true; }
  }
  if (!attempted || !isCurrent()) return profiles;
  if (failed) services.notify('Algunas rutas no pudieron repararse o cambiaron en otro dispositivo. Se conservaron las elecciones actuales.', 'warning');
  try {
    return await services.client.getProfiles({ apiUrl: services.config.NUVIO_API_URL,
      apikey: services.config.NUVIO_PUBLIC_ANON_KEY, ...session });
  } catch { return profiles; }
}
