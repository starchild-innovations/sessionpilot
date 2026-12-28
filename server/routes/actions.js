// SessionPilot for REAPER - Action Routes
// Express router for executing and previewing actions.

const workflowService = require('../services/workflowService');
const templateService = require('../services/templateService');
const actionLog = require('../services/actionLog');
const { findPlace } = require('../services/markerFinder');

// Actions/workflows that should be blocked while transport is recording: renders, the ones
// that move or rebalance many tracks, and the ones that delete or replace what is on a track.
const BLOCKED_WHILE_RECORDING = new Set([
  'organizeSessionTracks', 'renderProject', 'renderStems', 'exportBounce',
  'batchRecording', 'roughMix'
]);
const BLOCKED_ACTION_TYPES_WHILE_RECORDING = new Set([
  'renderProject', 'renderStems', 'removeFx', 'setFxPreset', 'loadTrackTemplate'
]);
const RECORDING_WORDS = {
  renderProject: 'render the project',
  renderStems: 'render stems',
  removeFx: 'remove a plugin',
  setFxPreset: 'load a plugin preset',
  loadTrackTemplate: 'load a track template'
};
// "FX Chain" also lists plugins, which is fine at any time; removing one is not.
function blockedWorkflow(workflow, args) {
  return BLOCKED_WHILE_RECORDING.has(workflow)
    || (workflow === 'manageFxChain' && args.removeFxIndex !== undefined && args.removeFxIndex !== null);
}

async function resolveTrackId(bridge, args = {}) {
  if (args.trackId) return args.trackId;
  if (args.trackIndex !== undefined && args.trackIndex !== null) {
    try {
      const tracks = await bridge.listTracks();
      const track = (tracks.data || []).find((item) => item.index === args.trackIndex);
      if (track && track.id) return track.id;
    } catch (err) {
      // Fall back to the JSON queue bridge track ID convention.
    }
    return `track_${args.trackIndex}`;
  }
  // No trackId/trackIndex, and either target:'selected' or nothing at all —
  // default to the currently selected track.
  const selected = await bridge.getSelectedTrack();
  return (selected && selected.data && selected.data.id) || null;
}

// Map of direct action types to bridge method calls
const DIRECT_ACTION_MAP = {
  createTrack: async (bridge, args) =>
    bridge.createTrack({
      name: args.name,
      color: args.color,
      insertIndex: args.insertIndex,
      parentTrackId: args.parentTrackId
    }),
  renameTrack: async (bridge, args) => {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) return refused('Give the track a name. Nothing was renamed.');
    return bridge.renameTrack({ trackId: await resolveTrackId(bridge, args), name });
  },
  setTrackColor: async (bridge, args) =>
    bridge.setTrackColor({
      trackId: await resolveTrackId(bridge, args),
      color: args.color
    }),
  selectTrack: async (bridge, args) =>
    bridge.selectTrack({ trackId: await resolveTrackId(bridge, args) }),
  armTrack: async (bridge, args) =>
    bridge.armTrack({ trackId: await resolveTrackId(bridge, args) }),
  disarmTrack: async (bridge, args) =>
    bridge.disarmTrack({ trackId: await resolveTrackId(bridge, args) }),
  toggleMonitoring: switchAction('toggleMonitoring', 'enabled'),
  muteTrack: switchAction('muteTrack', 'enabled'),
  soloTrack: switchAction('soloTrack', 'enabled'),
  duplicateTrack: async (bridge, args) =>
    bridge.duplicateTrack({
      trackId: await resolveTrackId(bridge, args),
      newName: args.newName
    }),
  createFolderTrack: async (bridge, args) =>
    bridge.createFolderTrack({ name: args.name, color: args.color }),
  insertMarker: async (bridge, args) => {
    const where = placeArgs(args, 'insertMarker');
    if (where.error) return refused(where.error);
    return bridge.insertMarker({ name: args.name, ...where });
  },
  createRegion: async (bridge, args) => {
    const where = regionArgs(args);
    if (where.error) return refused(where.error);
    return bridge.createRegion({ name: args.name, ...where });
  },
  loadTrackTemplate: async (bridge, args) =>
    bridge.loadTrackTemplate({
      trackId: await resolveTrackId(bridge, args),
      templateName: args.templateName
    }),
  loadFxChain: async (bridge, args) =>
    bridge.loadFxChain({
      trackId: await resolveTrackId(bridge, args),
      fxChainName: args.fxChainName || args.chainName
    }),
  play: async (bridge) => bridge.play(),
  stop: async (bridge) => bridge.stop(),
  pause: async (bridge) => bridge.pause(),
  record: async (bridge) => bridge.record(),
  goToPosition: async (bridge, args) => {
    const where = placeArgs(args, 'goToPosition');
    if (where.error) return refused(where.error);
    return bridge.goToPosition(where);
  },
  goToStart: async (bridge) => bridge.goToStart(),
  goToEnd: async (bridge) => bridge.goToEnd(),
  // The place is picked here, by the closest name: the REAPER script takes the first name
  // that holds the word, so "chorus" stopped at the Pre-Chorus.
  goToMarker: async (bridge, args) => {
    const places = await bridge.getMarkersAndRegions();
    if (!places || places.ok === false) return places || refused('The markers could not be read. The cursor was not moved.');
    const place = findPlace(args.name, places.data || {});
    if (!place) return refused(`No marker or region found matching "${args.name || ''}"`);
    const moved = await bridge.goToPosition({ position: place.position });
    if (!moved || moved.ok === false) return moved || refused('REAPER did not move the cursor.');
    return { ...moved, data: { ...(moved.data || {}), ...place, summary: `Went to "${place.name}".` } };
  },
  setTrackVolume: async (bridge, args) => {
    // A missing or non-numeric volume ("loud") must not become 0 and silence the track.
    const volume = numberArg(args.volume);
    if (volume === null) return refused('setTrackVolume needs a numeric volume. Nothing was changed.');
    // REAPER's fader tops out near +12 dB (gain 4); never send more, whatever the caller asks.
    return bridge.setTrackVolume({ trackId: await resolveTrackId(bridge, args), volume: Math.max(0, Math.min(4, volume)) });
  },
  setTrackPan: async (bridge, args) => {
    const pan = numberArg(args.pan);
    if (pan === null) return refused('setTrackPan needs a numeric pan from -1 to 1. Nothing was changed.');
    return bridge.setTrackPan({ trackId: await resolveTrackId(bridge, args), pan: Math.max(-1, Math.min(1, pan)) });
  },
  undo: async (bridge) => bridge.undo(),
  redo: async (bridge) => bridge.redo(),
  getTrackFx: async (bridge, args) =>
    bridge.getTrackFx({ trackId: await resolveTrackId(bridge, args) }),
  // Without a plugin's place both bridges would take the first one on the track.
  removeFx: async (bridge, args) => {
    const fxIndex = slotArg(args.fxIndex);
    if (fxIndex === null) return refused('removeFx needs fxIndex, the place of the plugin on the track (0 is the first). Nothing was removed.');
    return bridge.removeFx({ trackId: await resolveTrackId(bridge, args), fxIndex });
  },
  toggleFxBypass: async (bridge, args) => {
    const fxIndex = slotArg(args.fxIndex);
    const bypassed = switchArg(args.bypassed);
    if (fxIndex === null) return refused('toggleFxBypass needs fxIndex, the place of the plugin on the track (0 is the first). Nothing was changed.');
    if (bypassed === null) return refused('toggleFxBypass needs bypassed to be true or false. Nothing was changed.');
    return bridge.toggleFxBypass({ trackId: await resolveTrackId(bridge, args), fxIndex, bypassed });
  },
  renderProject: async (bridge, args) => bridge.renderProject(args),
  renderStems: async (bridge, args) => bridge.renderStems(args),
  // FX parameter control
  getFxParameters: async (bridge, args) =>
    bridge.getFxParameters({ trackId: await resolveTrackId(bridge, args), fxIndex: args.fxIndex }),
  setFxParameter: async (bridge, args) => {
    // The bridge sets a setting by its indexes. Without them nothing can change,
    // so say so rather than passing the request on.
    if (!Number.isInteger(args.fxIndex) || !Number.isInteger(args.paramIndex) || !Number.isFinite(args.value)) {
      const error = 'setFxParameter needs fxIndex, paramIndex and a numeric value. Nothing was changed.';
      return { ok: false, data: null, warnings: [], errors: [error], error };
    }
    return bridge.setFxParameter({
      trackId: await resolveTrackId(bridge, args),
      fxIndex: args.fxIndex,
      paramIndex: args.paramIndex,
      value: args.value
    });
  },
  setFxPreset: async (bridge, args) => {
    const fxIndex = slotArg(args.fxIndex);
    if (fxIndex === null) return refused('setFxPreset needs fxIndex, the place of the plugin on the track (0 is the first). Nothing was changed.');
    return bridge.setFxPreset({ trackId: await resolveTrackId(bridge, args), fxIndex, presetName: args.presetName });
  },
  // MIDI / instrument tracks
  createMidiTrack: async (bridge, args) => {
    const made = await bridge.createMidiTrack({
      name: args.name,
      color: args.color,
      insertIndex: args.insertIndex,
      midiChannel: args.midiChannel,
      instrument: args.instrument
    });
    // REAPER adds the track even when it can't find the plugin; the new track's own plugin
    // list tells.
    const plugins = made && made.ok !== false && made.data && made.data.fxNames;
    if (args.instrument && Array.isArray(plugins) && plugins.length === 0) {
      const error = `The track "${made.data.name || args.name || 'MIDI Track'}" was created, but REAPER did not load a plugin called "${args.instrument}", so it has no instrument. Add one in REAPER, or undo.`;
      return { ...made, ok: false, errors: [error], error };
    }
    return made;
  },
  // MIDI composition
  insertMidiNotes: async (bridge, args) =>
    bridge.insertMidiNotes({
      trackId: args.trackId || await resolveTrackId(bridge, args),
      notes: args.notes,
      startPositionQN: args.startPositionQN,
      lengthQN: args.lengthQN,
      itemName: args.itemName
    }),
  createMidiItem: async (bridge, args) =>
    bridge.createMidiItem({
      trackId: args.trackId || await resolveTrackId(bridge, args),
      startPositionQN: args.startPositionQN,
      lengthQN: args.lengthQN,
      itemName: args.itemName
    }),
  // Peak meters
  getTrackPeaks: async (bridge) => bridge.getTrackPeaks(),
  // Session templates (saved on this computer, in the templates folder)
  saveSessionTemplate: async (bridge, args) => {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) return refused('Give the template a name. Nothing was saved.');
    const saved = await templateService.saveTemplate(bridge, name, args.description);
    const tracks = (saved.tracks || []).length;
    const markers = (saved.markers || []).length;
    return {
      ok: true,
      data: {
        id: saved.id,
        name: saved.name,
        trackCount: tracks,
        markerCount: markers,
        summary: `Saved template "${saved.name}" (${tracks} track${tracks === 1 ? '' : 's'}, ${markers} marker${markers === 1 ? '' : 's'}).`
      },
      warnings: [],
      errors: []
    };
  },
  loadSessionTemplate: async (bridge, args) => {
    let id = typeof args.id === 'string' ? args.id : null;
    if (!id) {
      const found = await templateService.findTemplateByName(args.name);
      if (found.matches) {
        return refused(`More than one template matches "${args.name}": ${found.matches.map((t) => `"${t.name}"`).join(', ')}. Say the full name. Nothing was loaded.`);
      }
      if (!found.template) return refused(`There is no saved template called "${args.name || ''}". Nothing was loaded.`);
      id = found.template.id;
    }
    const loaded = await templateService.loadTemplate(bridge, id);
    const failed = loaded.tracksFailed
      ? ` ${loaded.tracksFailed} track${loaded.tracksFailed === 1 ? '' : 's'} could not be created.`
      : '';
    return {
      ok: loaded.tracksFailed === 0 || loaded.tracksCreated > 0,
      data: {
        ...loaded,
        summary: `Loaded template "${loaded.template}": created ${loaded.tracksCreated} track${loaded.tracksCreated === 1 ? '' : 's'}, ${loaded.markersCreated} marker${loaded.markersCreated === 1 ? '' : 's'} and ${loaded.regionsCreated} region${loaded.regionsCreated === 1 ? '' : 's'}.${failed}`
      },
      warnings: [],
      errors: loaded.tracksFailed && !loaded.tracksCreated ? ['REAPER did not create any of the template\'s tracks.'] : []
    };
  }
};

// A request the route itself turns down, in the same shape a bridge failure has.
function refused(error) {
  return { ok: false, data: null, warnings: [], errors: [error], error };
}

// A finite number, or null. Numeric strings count ("0.5"); "loud", null and NaN don't.
function numberArg(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

// A plugin's place on its track: 0 or more, or null.
function slotArg(value) {
  const n = numberArg(value);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
}

// On or off. Left out means on; "false" in quotes is off, and anything else is null.
function switchArg(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(?:true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === 'true';
  return null;
}

function switchAction(method, field) {
  return async (bridge, args) => {
    const on = switchArg(args[field]);
    if (on === null) return refused(`${method} needs ${field} to be true or false. Nothing was changed.`);
    return bridge[method]({ trackId: await resolveTrackId(bridge, args), [field]: on });
  };
}

// A region's two ends, in bars or in seconds, the second after the first.
function regionArgs(args) {
  const inBars = args.startBar !== undefined && args.startBar !== null;
  const [first, last] = inBars ? ['startBar', 'endBar'] : ['start', 'end'];
  const from = numberArg(args[first]);
  const to = numberArg(args[last]);
  const good = from !== null && to !== null && to > from && (inBars ? from >= 1 : from >= 0);
  if (!good) return { error: 'createRegion needs a start and a later end, in bars (startBar, endBar) or in seconds (start, end). Nothing was changed.' };
  return { [first]: from, [last]: to };
}

// A place in the song: a bar (a whole number from 1) or a position in seconds (0 or more).
// Either may be left out; "abc" or bar -5 is refused instead of being passed on.
function placeArgs(args, action) {
  const out = {};
  if (args.bar !== undefined && args.bar !== null) {
    const bar = numberArg(args.bar);
    if (bar === null || bar < 1 || !Number.isInteger(bar)) return { error: `${action} needs a bar number of 1 or more. Nothing was changed.` };
    out.bar = bar;
  }
  if (args.position !== undefined && args.position !== null) {
    const position = numberArg(args.position);
    if (position === null || position < 0) return { error: `${action} needs a position in seconds of 0 or more. Nothing was changed.` };
    out.position = position;
  }
  return out;
}

// The bridge reports problems as errors[]; the page reads `error`. Make sure a
// failed result always carries a plain message there.
function withErrorMessage(result) {
  if (!result || result.ok !== false || result.error) return result;
  const first = Array.isArray(result.errors) && result.errors.length ? String(result.errors[0]) : '';
  return { ...result, error: first || 'REAPER did not confirm the change.' };
}

const NOT_CONNECTED_MESSAGE =
  "REAPER isn't connected, so nothing was changed. Start REAPER and run the SessionPilot bridge script (see the README), then try again.";

async function bridgeConnected(bridge) {
  try {
    const status = await bridge.getConnectionStatus();
    return !(status && status.data && status.data.connected === false);
  } catch (_e) {
    return true; // can't tell: let the command itself report what happens
  }
}

// A confirmed step carries the track and plugin it was described with
// (args.expect). If the session has changed since, so that the same id or slot
// is now something else, refuse instead of changing the wrong thing. A REAPER id is
// only a position, so a track added above moves every id below it: when the step says
// its track's name was the only one (expect.unique), follow that name to its new place.
const EXPECT_TRIES = 6;
const EXPECT_WAIT_MS = 300; // REAPER writes its track list about three times a second
async function checkExpected(bridge, args) {
  const { expect, ...rest } = args;
  if (!expect || typeof expect !== 'object') return { args: rest };

  const placed = Boolean(rest.trackId) || (rest.trackIndex !== undefined && rest.trackIndex !== null);
  let trackId = await resolveTrackId(bridge, rest);
  if (typeof expect.trackName === 'string') {
    let matches = false;
    for (let i = 0; i < EXPECT_TRIES && !matches; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, EXPECT_WAIT_MS));
      const list = await bridge.listTracks();
      const tracks = (list && Array.isArray(list.data) && list.data) || [];
      // No place given: a track an earlier step of the plan made. REAPER selected it.
      if (!placed) trackId = (tracks.find((t) => t.isSelected) || {}).id || trackId;
      const track = tracks.find((t) => t.id === trackId);
      matches = Boolean(track) && (track.name || '') === expect.trackName;
      if (!matches && (expect.unique === true || !placed)) {
        const named = tracks.filter((t) => (t.name || '') === expect.trackName);
        if (named.length === 1) {
          trackId = named[0].id;
          matches = true;
        }
      }
    }
    if (!matches) {
      return { error: `The track "${expect.trackName}" was moved, renamed or deleted after this was planned, so nothing was changed. Ask for it again.` };
    }
  }
  if (typeof expect.fxName === 'string') {
    const result = await bridge.getTrackFx({ trackId });
    if (!result || result.ok === false) return { error: withErrorMessage(result || { ok: false }).error };
    const fx = (result.data && result.data.fx) || [];
    const there = fx[rest.fxIndex];
    if (!there || there.name !== expect.fxName) {
      // An earlier step may have moved it to another slot.
      const slots = fx.map((f, i) => (f.name === expect.fxName ? i : -1)).filter((i) => i >= 0);
      if (slots.length !== 1) {
        return { error: `The plugins on this track changed after this was planned ("${expect.fxName}" is not where it was), so nothing was changed. Ask for it again.` };
      }
      return { args: { ...rest, trackId, fxIndex: slots[0] } };
    }
  }
  return { args: trackId ? { ...rest, trackId } : rest };
}

// Lists a workflow walks through. Anything else there would fail half-way with a
// message such as "sections.map is not a function".
const LIST_ARGS = ['sections', 'songs', 'stemTracks'];
function badWorkflowArgs(args) {
  const wrong = LIST_ARGS.find((name) => args[name] !== undefined && args[name] !== null
    && !(Array.isArray(args[name]) && args[name].every((item) => item !== null && item !== undefined)));
  return wrong ? `"${wrong}" must be a list. Nothing was changed.` : null;
}

// What to say when a request fails inside the server. JavaScript's own words ("x is not
// a function") help nobody.
function plainFailure(e, what) {
  return e instanceof TypeError || e instanceof ReferenceError
    ? `${what} could not be carried out: something in the request was not what it expects.`
    : e.message;
}

const DIRECT_ACTION_NAMES = Object.keys(DIRECT_ACTION_MAP);

module.exports = function createActionRoutes(bridge) {
  const router = require('express').Router();

  // POST /api/actions/execute - execute a workflow or direct bridge action
  router.post('/api/actions/execute', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { workflow, actionType, confirmed } = body;
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};

      if (!workflow && !actionType) {
        return res.json({ ok: false, error: 'Must provide either workflow or actionType' });
      }
      // Only names SessionPilot defines itself: "constructor" or "toString" are
      // not actions, though every object has them.
      if (workflow && (typeof workflow !== 'string' || !workflowService.listWorkflows().some((w) => w.name === workflow))) {
        return res.json({ ok: false, error: 'Unknown workflow: ' + String(workflow).slice(0, 80) });
      }
      if (!workflow && (typeof actionType !== 'string' || !Object.hasOwn(DIRECT_ACTION_MAP, actionType))) {
        return res.json({ ok: false, error: 'Unknown action type: ' + String(actionType).slice(0, 80) });
      }

      if (workflow && badWorkflowArgs(args)) return res.json({ ok: false, error: badWorkflowArgs(args) });

      // Without REAPER nothing can change. Say so at once, instead of waiting for
      // each step to time out and then reporting the workflow as done.
      if (!(await bridgeConnected(bridge))) {
        return res.json({ ok: false, error: NOT_CONNECTED_MESSAGE });
      }

      // Transport-aware gating: block destructive ops while recording
      try {
        const transport = await bridge.getTransportState();
        const isRecording = transport.ok && transport.data && transport.data.state === 'recording';
        if (isRecording) {
          if (workflow && blockedWorkflow(workflow, args)) {
            return res.json({ ok: false, error: `I can't run "${workflowService.workflowLabel(workflow)}" while recording. Stop recording first.` });
          }
          if (actionType && BLOCKED_ACTION_TYPES_WHILE_RECORDING.has(actionType)) {
            return res.json({ ok: false, error: `I can't ${RECORDING_WORDS[actionType] || workflowService.stepWords(actionType)} while recording. Stop recording first.` });
          }
        }
      } catch (_e) { /* non-fatal: proceed if transport check fails */ }

      // Workflow execution
      if (workflow) {
        // Check confirmation for workflows that need it
        const wf = workflowService.listWorkflows().find(w => w.name === workflow);
        if (wf && wf.requiresConfirmation && !confirmed) {
          return res.json({ ok: false, error: 'This workflow requires confirmation. Set confirmed=true to proceed.' });
        }

        const broadcast = req.app.get('wsBroadcast');
        const onProgress = broadcast
          ? (progress) => broadcast('workflow_progress', progress)
          : undefined;

        const result = await workflowService.executeWorkflow(bridge, workflow, args, { onProgress });

        // Tell every open tab the run ended. A refusal because another run is
        // still going is not an ending: broadcasting it would clear that run's
        // progress and log a success in every tab. A failed run is logged as one.
        if (broadcast && !result.alreadyRunning) {
          broadcast('action_executed', result.ok
            ? { workflow, args, result: result.data }
            : { workflow, args, result: result.data, status: 'error', label: workflowService.workflowLabel(workflow) + ' did not complete' });
        }

        return res.json(withErrorMessage(result));
      }

      // Direct action execution
      if (actionType) {
        const handler = DIRECT_ACTION_MAP[actionType];

        const checked = await checkExpected(bridge, args);
        const result = checked.error
          ? refused(checked.error)
          : withErrorMessage(await handler(bridge, checked.args));

        // Log execution
        actionLog.logExecution({
          actionId: actionType + '_' + Date.now(),
          type: actionType,
          label: actionType,
          result,
          ok: result ? result.ok : true,
          timestamp: new Date().toISOString()
        });

        // Broadcast action event if websocket is available
        const broadcast = req.app.get('wsBroadcast');
        if (broadcast) {
          broadcast('action_executed', result && result.ok === false
            ? { actionType, args, result, status: 'error', label: 'Action not completed' }
            : { actionType, args, result });
        }

        return res.json(result);
      }

      return res.json({ ok: false, error: 'Must provide either workflow or actionType' });
    } catch (e) {
      console.error('Action execute error:', e);
      const { workflow, actionType } = req.body || {};
      res.json({ ok: false, error: plainFailure(e, `"${workflow || actionType}"`) });
    }
  });

  // POST /api/actions/preview - preview a workflow without executing
  router.post('/api/actions/preview', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { workflow } = body;
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
      if (!workflow || typeof workflow !== 'string') {
        return res.json({ ok: false, error: 'Workflow name is required' });
      }
      if (badWorkflowArgs(args)) return res.json({ ok: false, error: badWorkflowArgs(args) });
      const result = await workflowService.previewWorkflow(bridge, workflow, args);
      res.json(result);
    } catch (e) {
      console.error('Action preview error:', e);
      res.json({ ok: false, error: plainFailure(e, 'The preview') });
    }
  });

  // GET /api/action-log - retrieve action log entries
  router.get('/api/action-log', (req, res) => {
    try {
      const limit = parseInt(req.query.limit, 10) || 50;
      const kind = req.query.kind || null;
      const entries = actionLog.getRecent(limit, kind);
      res.json({ ok: true, data: entries });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  return router;
};

module.exports.DIRECT_ACTION_NAMES = DIRECT_ACTION_NAMES;
module.exports.resolveTrackId = resolveTrackId;
