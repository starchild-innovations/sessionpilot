// What to call a track in a message: its name, never the id the bridge uses for it.

/**
 * @param {Object} bridge
 * @param {string|null} trackId
 * @param {string} fallback - Words to use when no track was given or it can't be found
 * @returns {Promise<string>} `"Lead Vocal"`, `track 3` (a track with no name), or the fallback
 */
module.exports = async function trackWords(bridge, trackId, fallback = 'the selected track') {
  if (!trackId) return fallback;
  try {
    const list = await bridge.listTracks();
    const track = ((list && Array.isArray(list.data) && list.data) || []).find((t) => t.id === trackId);
    if (!track) return fallback;
    return track.name ? `"${track.name}"` : `track ${track.index + 1}`;
  } catch (_e) {
    return fallback;
  }
};
