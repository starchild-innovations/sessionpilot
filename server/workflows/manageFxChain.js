const { v4: uuidv4 } = require('uuid');

// The track the arguments point at, or the selected one. Its name is looked up,
// so what is shown belongs to the track that is changed.
async function resolveTrack(bridge, args) {
  const named = Boolean(args.trackId) || Number.isInteger(args.trackIndex);
  if (!named) {
    const selected = await bridge.getSelectedTrack();
    return { named, track: (selected && selected.data) || null };
  }
  const list = await bridge.listTracks();
  const tracks = (list && Array.isArray(list.data) && list.data) || [];
  const track = args.trackId
    ? tracks.find((t) => t.id === args.trackId)
    : tracks.find((t) => t.index === args.trackIndex);
  return { named, track: track || null };
}

// What these arguments ask for, in order: { track, fx, steps } or { refused }.
// Preview shows exactly these steps and execute runs exactly these steps.
async function plan(bridge, args = {}) {
  const { named, track } = await resolveTrack(bridge, args);
  const wantsRemove = args.removeFxIndex !== undefined && args.removeFxIndex !== null;
  const wantsBypass = args.bypassFxIndex !== undefined && args.bypassFxIndex !== null;
  const chain = typeof args.fxChainName === 'string' ? args.fxChainName.trim() : '';

  if (!track) {
    return { refused: named ? 'That track isn\'t in this session, so nothing was changed.' : 'No track is selected. Select a track, or name one, to see its plugins.' };
  }
  const trackName = track.name || `Track ${track.index + 1}`;
  if (!named && wantsRemove) {
    return { refused: 'Which track should I remove a plugin from? Nothing was changed.' };
  }

  const result = await bridge.getTrackFx({ trackId: track.id });
  if (!result || result.ok === false) {
    return { refused: `I couldn't read the plugins on "${trackName}", so nothing was changed.` };
  }
  const fx = (result.data && result.data.fx) || [];

  const steps = [];
  for (const [wanted, index, type, verb] of [
    [wantsBypass, args.bypassFxIndex, 'toggleFxBypass', 'Bypass'],
    [wantsRemove, args.removeFxIndex, 'removeFx', 'Remove']
  ]) {
    if (!wanted) continue;
    if (!Number.isInteger(index) || !fx[index]) {
      return { refused: `"${trackName}" has no plugin number ${Number(index) + 1}, so nothing was changed. ${listWords(trackName, fx)}` };
    }
    steps.push({
      type,
      label: `${verb} "${fx[index].name}" (plugin ${index + 1}) ${type === 'removeFx' ? 'from' : 'on'} "${trackName}"`,
      args: type === 'removeFx' ? { trackId: track.id, fxIndex: index } : { trackId: track.id, fxIndex: index, bypassed: true }
    });
  }
  if (chain) {
    steps.push({ type: 'loadFxChain', label: `Load FX chain "${chain}" onto "${trackName}"`, args: { trackId: track.id, fxChainName: chain } });
  }
  return { track, trackName, fx, steps };
}

function listWords(trackName, fx) {
  if (!fx.length) return `"${trackName}" has no plugins.`;
  return `Plugins on "${trackName}": ${fx.map((f, i) => `${i + 1}. ${f.name}${f.bypassed ? ' (bypassed)' : ''}`).join(', ')}.`;
}

module.exports = {
  name: 'manageFxChain',
  description: 'List the plugins on a track. Can also remove or bypass one of them, or load a saved FX chain (simulated session only).',
  listWords,

  async preview(bridge, args = {}) {
    const p = await plan(bridge, args);
    if (p.refused) {
      return {
        workflow: 'manageFxChain',
        summary: p.refused,
        refused: true,
        requiresConfirmation: false,
        proposedActions: [],
        checklist: [],
        expectedOutcome: 'No action taken.'
      };
    }

    const listed = listWords(p.trackName, p.fx);
    const proposedActions = p.steps.length
      ? p.steps.map((step) => ({
        id: uuidv4(), ...step, description: '', riskLevel: 'medium', requiresConfirmation: true
      }))
      : [{
        id: uuidv4(),
        type: 'reviewFx',
        label: `List the plugins on "${p.trackName}"`,
        description: listed,
        riskLevel: 'low',
        requiresConfirmation: false,
        args: { trackId: p.track.id }
      }];

    return {
      workflow: 'manageFxChain',
      summary: p.steps.length ? `${p.steps.map((s) => s.label).join(', then ')}.` : listed,
      requiresConfirmation: p.steps.length > 0,
      proposedActions,
      checklist: [listed],
      expectedOutcome: p.steps.length ? '' : 'Nothing is changed.'
    };
  },

  async execute(bridge, args = {}) {
    const p = await plan(bridge, args);
    if (p.refused) throw new Error(p.refused);

    const executedActions = [];
    for (const step of p.steps) {
      let result;
      try {
        result = await bridge[step.type](step.args);
      } catch (err) {
        result = { ok: false, errors: [err.message] };
      }
      // A step REAPER refused is reported by the workflow service, so stop here.
      if (!result || result.ok === false) break;
      executedActions.push({ action: step.type, label: step.label, ...step.args });
    }

    let after = p.fx;
    if (executedActions.length) {
      const result = await bridge.getTrackFx({ trackId: p.track.id });
      after = (result && result.data && result.data.fx) || [];
    }
    const listed = listWords(p.trackName, after);
    return {
      workflow: 'manageFxChain',
      summary: executedActions.length
        ? `${executedActions.map((a) => a.label).join(', then ')}. ${listed}`
        : `${listed}${p.steps.length ? '' : ' Nothing was changed.'}`,
      requiresConfirmation: false,
      proposedActions: [],
      checklist: [listed],
      expectedOutcome: '',
      executedActions
    };
  }
};
