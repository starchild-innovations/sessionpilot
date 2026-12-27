const { v4: uuidv4 } = require('uuid');

const BUS_COLOR = '#9b59b6';

const pct = (volume) => `${Math.round(volume * 100)}%`;
const list = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// What a rough mix would do in this session: a level or pan for each vocal track that is
// there, then a vocal bus. Preview shows these steps and execute runs these steps.
async function plan(bridge, args = {}) {
  const leadVolume = Number.isFinite(args.leadVolume) ? args.leadVolume : 1.0;
  const panWidth = Number.isFinite(args.doublePan) ? Math.abs(args.doublePan) : 0.6;
  const adlibVolume = Number.isFinite(args.adlibVolume) ? args.adlibVolume : 0.7;
  const busName = args.busName || 'Vocal Bus';

  const result = await bridge.listTracks();
  const tracks = (result && Array.isArray(result.data) && result.data) || [];
  // By name, in any letter case, as part of the track's name.
  const named = (name) => tracks.find((t) => t.name && t.name.toLowerCase().includes(name.toLowerCase()));

  const steps = [];
  const missing = [];
  const looks = [];
  const step = (look, type, value, words) => {
    const track = named(look);
    looks.push(look.toLowerCase());
    if (!track) {
      missing.push(look);
      return;
    }
    const name = `"${track.name}"`;
    steps.push({
      track,
      type,
      args: { trackId: track.id, ...value },
      label: type === 'setTrackPan' ? `Pan ${name} ${words}` : `Set ${name} to ${words}`,
      words: type === 'setTrackPan' ? `${name} panned ${words}` : `${name} at ${words}`
    });
  };
  step('Lead Vocal', 'setTrackVolume', { volume: leadVolume }, pct(leadVolume));
  step('Double L', 'setTrackPan', { pan: -panWidth }, `${pct(panWidth)} left`);
  step('Double R', 'setTrackPan', { pan: panWidth }, `${pct(panWidth)} right`);
  step('Adlib', 'setTrackVolume', { volume: adlibVolume }, pct(adlibVolume));

  const bus = named(busName) || null;
  // "Adlib 2" beside "Adlibs": one track per part is set, so the others are named.
  const used = new Set([...steps.map((s) => s.track), bus]);
  const others = tracks.filter((t) => t.name && !used.has(t) && looks.some((look) => t.name.toLowerCase().includes(look)));
  return { steps, missing, others, busName, bus };
}

const NOTHING_FOUND = 'A rough mix needs a track with "Lead Vocal", "Double L", "Double R" or "Adlib" in its name, and this session has none. Nothing was changed.';
const missingWords = ({ missing, others }) => (others.length ? ` Left as ${others.length === 1 ? 'it is' : 'they are'}: ${list(others.map((t) => `"${t.name}"`))}.` : '')
  + (missing.length ? ` Not found, so skipped: ${list(missing)}.` : '');
// The bridge can't list a track's sends, and a second send would double the level.
const busThereWords = (bus) => `"${bus.name}" is already there, so I add no sends to it: a second one would double the level. Check in REAPER that each vocal is routed to it.`;

module.exports = {
  name: 'roughMix',
  description: 'Create a quick rough mix: set the lead and adlib levels, pan the doubles, and send them to a new vocal bus. Works on tracks named Lead Vocal, Double L, Double R and Adlib.',

  async preview(bridge, args = {}) {
    const p = await plan(bridge, args);
    if (!p.steps.length) {
      return {
        workflow: 'roughMix',
        summary: NOTHING_FOUND,
        nothingToDo: true,
        requiresConfirmation: false,
        proposedActions: [],
        checklist: [],
        expectedOutcome: 'No action taken.'
      };
    }

    const action = (type, label, description, riskLevel, stepArgs) => ({
      id: uuidv4(), type, label, description, riskLevel, requiresConfirmation: true, args: stepArgs
    });
    const names = p.steps.map((s) => `"${s.track.name}"`);
    const proposedActions = p.steps.map((s) => action(s.type, s.label, '', 'medium', s.args));
    if (!p.bus) {
      proposedActions.push(
        action('createTrack', `Create a "${p.busName}" track`, 'A track to group the vocals on.', 'low', { name: p.busName, color: BUS_COLOR }),
        action('createSend', `Add a send to "${p.busName}" from ${list(names)}`, '', 'low', { trackNames: p.steps.map((s) => s.track.name), destTrackName: p.busName })
      );
    }

    return {
      workflow: 'roughMix',
      summary: `Quick rough mix: ${list(p.steps.map((s) => s.words))}. ${p.bus ? busThereWords(p.bus) : `Then a new "${p.busName}" track with a send from each.`}${missingWords(p)}`,
      requiresConfirmation: true,
      proposedActions,
      checklist: proposedActions.map((a) => a.label),
      expectedOutcome: 'A quick balance for listening back, not a final mix.'
    };
  },

  async execute(bridge, args = {}) {
    const p = await plan(bridge, args);
    if (!p.steps.length) {
      return { workflow: 'roughMix', summary: NOTHING_FOUND, notDone: NOTHING_FOUND, requiresConfirmation: true, proposedActions: [], checklist: [], executedActions: [] };
    }

    const executedActions = [];
    const done = [];
    const worked = (result) => Boolean(result) && result.ok !== false;
    // A step REAPER refuses is reported by the workflow service.
    for (const s of p.steps) {
      if (!worked(await bridge[s.type](s.args))) continue;
      executedActions.push({ action: s.type, name: s.track.name, ...s.args });
      done.push(s.words);
    }

    let busPart = p.bus ? busThereWords(p.bus) : '';
    if (!p.bus) {
      const selected = await bridge.getSelectedTrack();
      const made = await bridge.createTrack({ name: p.busName, color: BUS_COLOR });
      const busId = worked(made) && made.data && made.data.id;
      if (busId) {
        executedActions.push({ action: 'createTrack', trackId: busId, name: p.busName });
        const sent = [];
        for (const { track } of p.steps) {
          if (!worked(await bridge.createSend({ fromTrackId: track.id, toTrackId: busId }))) continue;
          executedActions.push({ action: 'createSend', sourceTrackId: track.id, destTrackId: busId });
          sent.push(`"${track.name}"`);
        }
        // REAPER selects a new track; the next command or take belongs on the one from before.
        if (selected && selected.data && selected.data.id) await bridge.selectTrack({ trackId: selected.data.id });
        busPart = `Created "${p.busName}"${sent.length ? ` with a send from ${list(sent)}` : ''}.`;
      }
    }

    return {
      workflow: 'roughMix',
      summary: `Quick rough mix: ${done.length ? `${list(done)}. ` : ''}${busPart}${missingWords(p)}`,
      requiresConfirmation: true,
      proposedActions: [],
      checklist: done,
      expectedOutcome: 'A quick balance for listening back, not a final mix.',
      executedActions
    };
  }
};
