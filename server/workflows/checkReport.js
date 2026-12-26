// The words of a check (Pre-flight, the monitoring check, the low input check). A check
// only reads the session, so its reply is what it found, with the changes it offers as
// ordinary actions the user can confirm.

/** What a track records from: an audio input, a MIDI input, or null when it has none. */
function inputWords(track) {
  if (!track) return null;
  if (track.inputLabel && track.inputLabel !== 'None') return track.inputLabel;
  return track.midiInput ? `MIDI (${track.midiInput})` : null;
}

/** One line for each thing that is wrong, needs a look, or could not be checked. */
function findingLines(checklist) {
  const lines = [];
  for (const [status, lead] of [['fail', 'Problem'], ['warning', 'Check'], ['unknown', 'Not checked']]) {
    for (const item of checklist) {
      const line = `${lead}: ${item.detail}`;
      if (item.status === status && item.detail && !lines.includes(line)) lines.push(line);
    }
  }
  return lines;
}

/** "Monitoring check: 2 problems found." and a line for each finding. */
function reportWords(title, checklist) {
  const problems = checklist.filter((item) => item.status === 'fail').length;
  const lead = problems
    ? `${title}: ${problems} problem${problems === 1 ? '' : 's'} found.`
    : `${title}: no problem found in the session.`;
  return [lead, ...findingLines(checklist)].join('\n');
}

/**
 * A change a check offers. It waits for a yes, spoken or typed, and it is refused if the
 * track has changed since (see checkExpected in server/routes/actions.js).
 */
function offer(track, tracks, action) {
  const name = track.name || '';
  const unique = Boolean(name) && tracks.filter((t) => (t.name || '') === name).length === 1;
  return {
    riskLevel: 'low',
    ...action,
    requiresConfirmation: true,
    args: { trackId: track.id, ...(action.args || {}), expect: { trackName: name, ...(unique ? { unique: true } : {}) } }
  };
}

module.exports = { inputWords, findingLines, reportWords, offer };
