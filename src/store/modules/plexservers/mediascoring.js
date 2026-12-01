// Plex search also matches cast, descriptions, collections and series. A search
// hit by itself is insufficient evidence that a guest can play the host's film.
const normalizedTitle = (value) => (typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  : '');

const conflicts = (a, b) => a != null && b != null && String(a) !== String(b);

export const plexMediaGuid = (guid) => (typeof guid === 'string'
  && /^plex:\/\/(?:movie|episode)\/[a-f\d]{24}$/i.test(guid) ? guid.toLowerCase() : undefined);

export default (candidate, host) => {
  if (candidate?.ratingKey == null || !candidate.type || conflicts(host.type, candidate.type)) return 0;
  const hostGuid = plexMediaGuid(host.guid);
  const candidateGuid = plexMediaGuid(candidate.guid);
  if (hostGuid && candidateGuid) return hostGuid === candidateGuid ? 4 : 0;

  const title = normalizedTitle(host.title);
  const sameTitle = title && title === normalizedTitle(candidate.title);
  if (candidate.type === 'episode') {
    const series = normalizedTitle(host.grandparentTitle);
    if (!series || series !== normalizedTitle(candidate.grandparentTitle)
      || conflicts(host.parentIndex, candidate.parentIndex) || conflicts(host.index, candidate.index)) return 0;
    if ([host.parentIndex, candidate.parentIndex, host.index, candidate.index].every((value) => value != null)) {
      return sameTitle ? 3 : 2;
    }
  }
  if (!sameTitle || conflicts(host.year, candidate.year)) return 0;
  return host.year != null && candidate.year != null ? 2 : 1;
};
