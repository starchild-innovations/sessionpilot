// SessionPilot for REAPER - Plan Describer
//
// Claude proposes steps as { type, args }. Before they are shown for
// confirmation, this works out what each one would do when the server runs it:
// which track, which plugin, which value. The words on the card come from here,
// never from Claude's own sentence, which can name one track while its step
// points at another.
//
// Steps run in order, so a small copy of the track list is carried along: after
// "remove plugin 2", plugin 3 is plugin 2. What a step was described as is also
// put in args.expect, and the action route refuses the step if the session no
// longer matches it (see checkExpected in server/routes/actions.js).

const { CONFIRMATION_POLICY, RISK_LEVELS } = require('../bridge/bridgeTypes');

// A plugin slot means nothing without its track, so these never fall back to
// the selected track.
const NEEDS_NAMED_TRACK = new Set(['removeFx', 'toggleFxBypass', 'setFxParameter', 'setFxPreset']);

// These replace what is on a track, so a missing track is asked about too.
const REPLACES_TRACK_CONTENT = new Set(['loadTrackTemplate']);

const TRACK_STEPS = new Set([
  'renameTrack', 'setTrackColor', 'selectTrack', 'armTrack', 'disarmTrack', 'toggleMonitoring',
  'muteTrack', 'soloTrack', 'duplicateTrack', 'loadTrackTemplate', 'loadFxChain', 'setTrackVolume',
  'setTrackPan', 'removeFx', 'toggleFxBypass', 'setFxParameter', 'setFxPreset', 'insertMidiNotes',
  'createMidiItem', 'getTrackFx', 'getFxParameters'
]);

const WHAT_IT_WOULD_DO = {
  removeFx: 'remove a plugin',
  toggleFxBypass: 'bypass or enable a plugin',
  setFxParameter: 'change a plugin setting',
  setFxPreset: 'load a plugin preset',
  loadTrackTemplate: 'load a track template'
};

function hasTrack(args = {}) {
  return Boolean(args.trackId) || (args.trackIndex !== undefined && args.trackIndex !== null);
}

function needsNamedTrack(type) {
  return NEEDS_NAMED_TRACK.has(type) || REPLACES_TRACK_CONTENT.has(type);
}

function riskOf(type) {
  return CONFIRMATION_POLICY[type] || RISK_LEVELS.MEDIUM;
}

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

const given = (value) => value !== undefined && value !== null;
const text = (value) => (typeof value === 'string' ? value.trim() : '');

function volumeWords(volume) {
  const pct = `${Math.round(volume * 100)}%`;
  if (volume <= 0) return `${pct} (silent)`;
  const db = Math.round(20 * Math.log10(volume) * 10) / 10;
  return `${pct} (${db > 0 ? '+' : ''}${db === 0 ? 0 : db} dB)`;
}

function panWords(pan) {
  if (pan === 0) return 'center';
  return `${Math.round(Math.abs(pan) * 100)}% ${pan < 0 ? 'left' : 'right'}`;
}

function problem(message) {
  return { problem: message };
}

class Session {
  constructor(bridge, tracks, selectedId) {
    this.bridge = bridge;
    this.tracks = tracks.map((t, i) => ({
      id: t.id,
      sourceId: t.id,
      index: Number.isInteger(t.index) ? t.index : i,
      name: t.name || '',
      nameKnown: true,
      fx: null
    }));
    // REAPER's own ids are positions ("track_4"), so they move when a track is added.
    this.idsArePositions = tracks.length > 0 && tracks.every((t) => /^track_\d+$/.test(String(t.id)));
    this.selected = this.tracks.find((t) => t.id === selectedId) || null;
    // True once a step ran whose result can't be worked out here (a workflow, an undo).
    this.uncertain = false;
  }

  insert(track, position) {
    const at = Number.isInteger(position) && position >= 0 && position < this.tracks.length ? position : this.tracks.length;
    this.tracks.splice(at, 0, track);
    this.tracks.forEach((t, i) => {
      // REAPER shows a track with no name of its own as "Track 3", its position.
      if (this.idsArePositions && t !== track && t.name === `Track ${t.index + 1}`) t.name = `Track ${i + 1}`;
      t.index = i;
      if (this.idsArePositions) t.id = `track_${i}`;
    });
  }

  find(args) {
    if (args.trackId) {
      const id = String(args.trackId);
      const exact = this.tracks.find((t) => t.id === id);
      if (exact) return exact;
      const position = id.match(/^track_(\d+)$/);
      if (position) return this.tracks[parseInt(position[1], 10)] || null;
      const named = this.tracks.filter((t) => t.name.toLowerCase() === id.toLowerCase());
      return named.length === 1 ? named[0] : null;
    }
    return this.tracks.find((t) => t.index === args.trackIndex) || null;
  }

  async plugins(track) {
    if (!track.fx) {
      const result = track.sourceId ? await this.bridge.getTrackFx({ trackId: track.sourceId }) : null;
      if (track.sourceId && !(result && result.ok !== false && result.data)) return null;
      track.fx = ((result && result.data && result.data.fx) || [])
        .map((fx, i) => ({ name: fx.name, sourceIndex: Number.isInteger(fx.index) ? fx.index : i }));
    }
    return track.fx;
  }
}

function trackWords(track) {
  if (!track.nameKnown) return 'the new track';
  return track.name ? `"${track.name}"` : `track ${track.index + 1}`;
}

// Point the step at the track it was described with. A track made earlier in
// the same plan has no id yet, so it is addressed by its position.
function pinTrack(args, track) {
  const { trackId, trackIndex, ...rest } = args;
  const pinned = track.id ? { ...rest, trackId: track.id } : { ...rest, trackIndex: track.index };
  if (track.nameKnown) pinned.expect = { trackName: track.name };
  return pinned;
}

async function describeTrackStep(session, type, args) {
  if (!hasTrack(args)) {
    if (needsNamedTrack(type)) {
      return problem(`Which track? The plan was to ${WHAT_IT_WOULD_DO[type]}, but it didn't say on which track, so I haven't changed anything. Say the request again with the track's name.`);
    }
    if (session.uncertain) {
      return finishTrackStep(session, type, args, null, 'the track selected at that point', '');
    }
    if (!session.selected) {
      return problem('Which track? The plan didn\'t name one and no track is selected, so I haven\'t changed anything.');
    }
    return finishTrackStep(session, type, pinTrack(args, session.selected), session.selected,
      trackWords(session.selected), 'The plan named no track, so this is the selected one.');
  }

  const track = session.find(args);
  if (!track) {
    if (session.uncertain && !needsNamedTrack(type) && Number.isInteger(args.trackIndex)) {
      return finishTrackStep(session, type, args, null, `track ${args.trackIndex + 1} at that point`, '');
    }
    return problem('The plan pointed at a track that isn\'t in this session, so I haven\'t changed anything. Say the request again with the track\'s name.');
  }
  return finishTrackStep(session, type, pinTrack(args, track), track, trackWords(track), '');
}

async function finishTrackStep(session, type, args, track, where, description) {
  const done = (label, extra = {}) => ({ label, description, args, ...extra });
  const on = args.enabled !== false;

  switch (type) {
    case 'renameTrack': {
      const name = text(args.name);
      if (!name) return problem(`What should ${where} be called? The plan gave no new name, so I haven't changed anything.`);
      if (track) { track.name = name; track.nameKnown = true; }
      return done(`Rename ${where} to "${name}"`);
    }
    case 'setTrackColor':
      if (!text(args.color)) return problem(`Which color should ${where} be? The plan gave none, so I haven't changed anything.`);
      return done(`Color ${where} ${text(args.color)}`);
    case 'selectTrack':
      if (track) session.selected = track;
      return done(`Select ${where}`);
    case 'armTrack': return done(`Arm ${where} for recording`);
    case 'disarmTrack': return done(`Disarm ${where}`);
    case 'toggleMonitoring': return done(`Turn input monitoring ${on ? 'on' : 'off'} for ${where}`);
    case 'muteTrack': return done(`${on ? 'Mute' : 'Unmute'} ${where}`);
    case 'soloTrack': return done(`${on ? 'Solo' : 'Unsolo'} ${where}`);
    case 'duplicateTrack': {
      const newName = text(args.newName);
      if (track) {
        const plugins = await session.plugins(track);
        const copy = {
          id: null, sourceId: null, name: newName, nameKnown: Boolean(newName),
          fx: (plugins || []).map((fx) => ({ name: fx.name, sourceIndex: null }))
        };
        session.insert(copy, track.index + 1);
        session.selected = copy;
      } else {
        session.uncertain = true;
      }
      return done(`Duplicate ${where}${newName ? ` as "${newName}"` : ''}`);
    }
    case 'loadTrackTemplate':
      if (!text(args.templateName)) return problem('Which track template? The plan named none, so I haven\'t changed anything.');
      return done(`Load track template "${text(args.templateName)}" onto ${where}`);
    case 'loadFxChain': {
      const chain = text(args.fxChainName || args.chainName);
      if (!chain) return problem('Which FX chain? The plan named none, so I haven\'t changed anything.');
      if (track && track.fx) track.fx.push({ name: chain, sourceIndex: null });
      return done(`Load FX chain "${chain}" onto ${where}`);
    }
    case 'setTrackVolume': {
      const volume = toNumber(args.volume);
      if (volume === null) return problem(`What level should ${where} be? The plan gave no number, so I haven't changed anything.`);
      // The same limits the action route applies.
      const applied = Math.max(0, Math.min(4, volume));
      return done(`Set ${where} volume to ${volumeWords(applied)}`, { args: { ...args, volume: applied } });
    }
    case 'setTrackPan': {
      const pan = toNumber(args.pan);
      if (pan === null) return problem(`Where should ${where} be panned? The plan gave no number, so I haven't changed anything.`);
      const applied = Math.max(-1, Math.min(1, pan));
      return done(`Pan ${where} ${panWords(applied)}`, { args: { ...args, pan: applied } });
    }
    case 'insertMidiNotes': {
      const count = Array.isArray(args.notes) ? args.notes.length : 0;
      if (!count) return problem('Which notes? The plan gave none, so I haven\'t changed anything.');
      return done(`Write ${count} MIDI note${count === 1 ? '' : 's'} on ${where}`);
    }
    case 'createMidiItem': return done(`Create an empty MIDI item on ${where}`);
    case 'getTrackFx': return done(`List the plugins on ${where}`);
    case 'getFxParameters': return done(`List a plugin's settings on ${where}`);
    default: break;
  }

  // What is left works on one plugin of the track.
  const plugins = await session.plugins(track);
  if (!plugins) return problem(`I couldn't read the plugins on ${where}, so I haven't changed anything.`);
  const plugin = Number.isInteger(args.fxIndex) ? plugins[args.fxIndex] : null;
  if (!plugin) {
    const listed = plugins.length ? `Its plugins are: ${plugins.map((fx) => fx.name).join(', ')}.` : 'It has no plugins.';
    return problem(`Which plugin on ${where}? The plan pointed at one that isn't there, so I haven't changed anything. ${listed}`);
  }
  const which = `"${plugin.name}" (plugin ${args.fxIndex + 1})`;
  args = { ...args, expect: { ...(args.expect || {}), fxName: plugin.name } };

  if (type === 'removeFx') {
    plugins.splice(args.fxIndex, 1);
    return done(`Remove ${which} from ${where}`, { args });
  }
  if (type === 'toggleFxBypass') {
    return done(`${args.bypassed !== false ? 'Bypass' : 'Enable'} ${which} on ${where}`, { args });
  }
  if (type === 'setFxPreset') {
    if (!text(args.presetName)) return problem(`Which preset for ${which} on ${where}? The plan named none, so I haven't changed anything.`);
    return done(`Load preset "${text(args.presetName)}" on ${which}, ${where}`, { args });
  }

  // setFxParameter
  const value = toNumber(args.value);
  if (!Number.isInteger(args.paramIndex) || value === null) {
    return problem(`Which setting of ${which} on ${where}, and what value? The plan didn't say, so I haven't changed anything.`);
  }
  args = { ...args, value };
  let param = null;
  if (track.sourceId && Number.isInteger(plugin.sourceIndex)) {
    const result = await session.bridge.getFxParameters({ trackId: track.sourceId, fxIndex: plugin.sourceIndex });
    const params = (result && result.ok !== false && result.data && result.data.params) || [];
    param = params.find((p, i) => (Number.isInteger(p.index) ? p.index : i) === args.paramIndex) || null;
    if (!param) return problem(`${which} on ${where} has no setting number ${args.paramIndex + 1}, so I haven't changed anything.`);
  }
  const setting = param ? `"${param.name}"` : `setting ${args.paramIndex + 1}`;
  const now = param && (param.formattedValue || given(param.value)) ? `It is now at ${param.formattedValue || param.value}.` : '';
  return done(`Set ${setting} of ${which} on ${where} to ${value}`, {
    args,
    description: `${description ? `${description} ` : ''}The value is on the plugin's own scale. ${now}`.trim()
  });
}

function positionWords(position, bar) {
  if (given(position)) return `${position} seconds`;
  return given(bar) ? `bar ${bar}` : '';
}

function describeOtherStep(session, type, args) {
  const name = text(args.name);
  const plain = (label, description = '') => ({ label, description, args });

  switch (type) {
    case 'createTrack':
    case 'createMidiTrack': {
      const instrument = type === 'createMidiTrack' ? text(args.instrument) : '';
      const track = {
        id: null, sourceId: null, name, nameKnown: Boolean(name),
        fx: instrument ? [{ name: instrument, sourceIndex: null }] : []
      };
      session.insert(track, args.insertIndex);
      session.selected = track; // both the simulated session and the REAPER script select it
      const kind = type === 'createMidiTrack' ? (instrument ? 'instrument track' : 'MIDI track') : 'track';
      const at = Number.isInteger(args.insertIndex) ? ` at position ${args.insertIndex + 1}` : '';
      return plain(`Create ${kind}${name ? ` "${name}"` : ''}${instrument ? ` with ${instrument}` : ''}${at}`);
    }
    case 'createFolderTrack': {
      session.insert({ id: null, sourceId: null, name, nameKnown: Boolean(name), fx: [] });
      return plain(`Create folder track${name ? ` "${name}"` : ''}`);
    }
    case 'insertMarker': {
      const at = positionWords(args.position, args.bar) || 'the cursor';
      return plain(`Insert marker${name ? ` "${name}"` : ''} at ${at}`);
    }
    case 'createRegion': {
      const from = positionWords(args.start, args.startBar);
      const to = positionWords(args.end, args.endBar);
      if (!from || !to) return problem('Where should the region start and end? The plan didn\'t say, so I haven\'t changed anything.');
      return plain(`Create region${name ? ` "${name}"` : ''} from ${from} to ${to}`);
    }
    case 'goToPosition': {
      const to = positionWords(args.position, args.bar);
      if (!to) return problem('Which bar should I go to? The plan didn\'t say.');
      // With both given, the two bridges disagree on which one wins: send one.
      const { bar, ...rest } = args;
      return { label: `Go to ${to}`, description: '', args: given(args.position) ? rest : args };
    }
    case 'goToMarker':
      return name ? plain(`Go to "${name}"`) : problem('Which marker should I go to? The plan didn\'t say.');
    case 'play': return plain('Start playback');
    case 'stop': return plain('Stop the transport');
    case 'pause': return plain('Pause playback');
    case 'record': return plain('Start recording on the armed tracks');
    case 'goToStart': return plain('Go to the project start');
    case 'goToEnd': return plain('Go to the project end');
    case 'undo':
    case 'redo':
      session.uncertain = true;
      return plain(type === 'undo' ? 'Undo the last change' : 'Redo the last undone change');
    case 'renderProject':
      return plain('Render the whole project to an audio file', 'With REAPER connected, this uses the render settings already set in REAPER.');
    case 'renderStems':
      return plain('Render stems to audio files', 'With REAPER connected, this uses the render settings already set in REAPER, including which tracks are rendered.');
    case 'saveSessionTemplate':
      return name ? plain(`Save the session layout as template "${name}"`) : problem('What should the template be called? The plan gave no name, so I haven\'t saved anything.');
    case 'loadSessionTemplate':
      session.uncertain = true;
      return name ? plain(`Load template "${name}" into this session`, 'Adds its tracks, markers and regions.') : problem('Which template should I load? The plan didn\'t say.');
    default:
      return plain(type);
  }
}

/**
 * Describe the steps of a plan in the words the user confirms.
 * @param {Object} bridge
 * @param {Array<{type: string, args?: Object}>} actions - steps that already have
 *   a label (a workflow) are kept as they are
 * @returns {Promise<{actions: Array, problem: string|null}>} problem is set, and
 *   actions is empty, when a step can't be pinned down: ask instead of guessing.
 */
async function describePlan(bridge, actions) {
  const list = Array.isArray(actions) ? actions : [];
  if (!list.length) return { actions: [], problem: null };

  const [tracks, selected] = await Promise.all([bridge.listTracks(), bridge.getSelectedTrack()]);
  const session = new Session(
    bridge,
    (tracks && tracks.ok !== false && Array.isArray(tracks.data) && tracks.data) || [],
    selected && selected.data ? selected.data.id : null
  );

  const out = [];
  for (const action of list) {
    if (action.type === 'runWorkflow') {
      session.uncertain = true;
      out.push(action);
      continue;
    }
    // Only the server decides what "expect" holds.
    const { expect, ...args } = action.args || {};
    const step = TRACK_STEPS.has(action.type)
      ? await describeTrackStep(session, action.type, args)
      : describeOtherStep(session, action.type, args);
    if (step.problem) return { actions: [], problem: step.problem };
    out.push({
      ...action,
      args: step.args,
      label: step.label,
      description: step.description || '',
      riskLevel: riskOf(action.type)
    });
  }
  return { actions: out, problem: null };
}

module.exports = { describePlan, hasTrack, needsNamedTrack, riskOf };
