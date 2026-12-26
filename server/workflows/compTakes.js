const { v4: uuidv4 } = require('uuid');
const trackWords = require('./trackWords');

const MOST_LISTED = 12;

// The track's takes, and the one the arguments choose, if any.
async function look(bridge, args = {}) {
  let trackId = args.trackId;
  if (!trackId) {
    const selected = await bridge.getSelectedTrack();
    trackId = (selected && selected.data && selected.data.id) || null;
  }
  const where = await trackWords(bridge, trackId);

  let takes = [];
  try {
    const result = await bridge.listTakes({ trackId });
    const data = result && result.data;
    takes = (data && data.takes) || (Array.isArray(data) ? data : []);
  } catch (err) {
    // listTakes may not be available or the track may have no takes
  }

  const wanted = args.activeTakeIndex;
  const chooses = wanted !== undefined && wanted !== null;
  const choice = chooses && Number.isInteger(wanted) ? takes[wanted] || null : null;
  return { trackId, where, takes, chooses, choice, number: Number(wanted) + 1 };
}

const nameOf = (take) => (take.name ? `"${take.name}"` : 'no name');

function listWords(where, takes) {
  if (!takes.length) return `No takes found on ${where}. Record a few passes first; loop recording captures several in one go.`;
  const listed = takes.slice(0, MOST_LISTED)
    .map((t, i) => `${i + 1}. ${nameOf(t)}${t.isActive || t.active ? ' (playing now)' : ''}`).join(', ');
  const rest = takes.length > MOST_LISTED ? `, and ${takes.length - MOST_LISTED} more` : '';
  return `${takes.length} take${takes.length === 1 ? '' : 's'} found on ${where}: ${listed}${rest}.`;
}

const IN_REAPER = 'I only list takes: choose the one to play, or split them to comp section by section, in REAPER. Nothing was changed.';

function listing(where, takes) {
  const summary = takes.length ? `${listWords(where, takes)} ${IN_REAPER}` : listWords(where, takes);
  return {
    workflow: 'compTakes',
    summary,
    // Nothing to run: the list is the answer.
    report: true,
    requiresConfirmation: false,
    proposedActions: [],
    checklist: [listWords(where, takes)],
    expectedOutcome: 'Nothing is changed.'
  };
}

const noSuchTake = (found) => `${found.where} has no take number ${found.number}, so nothing was changed. ${listWords(found.where, found.takes)}`;

module.exports = {
  name: 'compTakes',
  description: 'List the takes on a track and say which one plays. Changes nothing: choosing and splitting takes is done in REAPER.',

  async preview(bridge, args = {}) {
    const found = await look(bridge, args);
    if (!found.chooses) return listing(found.where, found.takes);
    if (!found.choice) {
      return { ...listing(found.where, found.takes), summary: noSuchTake(found), refused: true };
    }
    const label = `Play take ${found.number}, ${nameOf(found.choice)}, on ${found.where}`;
    return {
      workflow: 'compTakes',
      summary: `${label}.`,
      requiresConfirmation: true,
      proposedActions: [{
        id: uuidv4(),
        type: 'setActiveTake',
        label,
        description: '',
        riskLevel: 'low',
        requiresConfirmation: true,
        args: { trackId: found.trackId, activeTakeIndex: args.activeTakeIndex }
      }],
      checklist: [listWords(found.where, found.takes)],
      expectedOutcome: ''
    };
  },

  async execute(bridge, args = {}) {
    const found = await look(bridge, args);
    if (!found.chooses) {
      return { ...listing(found.where, found.takes), executedActions: [{ action: 'listTakes', trackId: found.trackId, takeCount: found.takes.length }] };
    }
    if (!found.choice) throw new Error(noSuchTake(found));

    // The list runs through every item on the track; REAPER wants the item and the take in it.
    const takeIndex = Number.isInteger(found.choice.index) ? found.choice.index : args.activeTakeIndex;
    const itemIndex = Number.isInteger(found.choice.itemIndex) ? found.choice.itemIndex : 0;
    // A refusal is reported by the workflow service.
    await bridge.setActiveTake({ trackId: found.trackId, itemIndex, takeIndex });
    const summary = `Take ${found.number}, ${nameOf(found.choice)}, now plays on ${found.where}.`;
    return {
      workflow: 'compTakes',
      summary,
      requiresConfirmation: false,
      proposedActions: [],
      checklist: [summary],
      expectedOutcome: '',
      executedActions: [{ action: 'setActiveTake', trackId: found.trackId, itemIndex, takeIndex, takeName: found.choice.name }]
    };
  }
};
