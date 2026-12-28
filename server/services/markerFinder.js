// SessionPilot for REAPER - Marker Finder
// Which marker or region a name means. "Chorus" is the marker called Chorus, not the
// Pre-Chorus that comes before it in the song.

const { NUMBER_WORDS } = require('./sectionWords');

function plain(name) {
  return String(name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .split(' ').map((word) => (Object.hasOwn(NUMBER_WORDS, word) ? String(NUMBER_WORDS[word]) : word)).join(' ');
}

/**
 * The best match for a name: the same name first, then a name that starts with it
 * ("verse" for "Verse 1"), then one that holds it anywhere. Markers win over regions,
 * and the first in the song wins between equals.
 * @param {string} said
 * @param {{markers?: Array, regions?: Array}} places
 * @returns {{name: string, position: number, type: string}|null}
 */
function findPlace(said, places = {}) {
  const wanted = plain(said);
  if (!wanted) return null;
  const all = [
    ...(places.markers || []).map((m) => ({ name: m.name, position: m.position, type: 'marker' })),
    ...(places.regions || []).map((r) => ({ name: r.name, position: r.start, type: 'region' }))
  ].filter((place) => plain(place.name) && Number.isFinite(place.position));

  const joined = wanted.replace(/ /g, '');
  const rules = [
    (name) => name === wanted || name.replace(/ /g, '') === joined, // "prechorus" is "Pre-Chorus"
    (name) => / 1$/.test(wanted) && name === wanted.slice(0, -2), // "chorus 1" is a plain "Chorus"
    (name) => name.startsWith(`${wanted} `),
    (name) => name.includes(wanted)
  ];
  for (const rule of rules) {
    const found = all.filter((place) => rule(plain(place.name)));
    const best = found.filter((place) => place.type === 'marker');
    const [first] = (best.length ? best : found).sort((a, b) => a.position - b.position);
    if (first) return first;
  }
  return null;
}

module.exports = { findPlace };
