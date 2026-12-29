// SessionPilot for REAPER - Workflow Service
// Orchestrates workflow preview and execution through the bridge.

const { getWorkflow, listWorkflows } = require('../workflows');
const actionLog = require('./actionLog');

// Wraps a bridge so a workflow's failed calls are recorded. A call fails when it
// returns ok:false or throws. When REAPER stops answering (a timeout, or the
// command could not be written), the calls after it are not sent at all: waiting
// out one timeout per step helps nobody, and half of a workflow should not keep
// landing in a session that has gone away.
const GONE_AWAY_RE = /timed out|failed to write command|not connected/i;
function watchBridge(bridge) {
  const state = { problems: [], stopped: false };
  const proxy = new Proxy(bridge, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function' || typeof prop !== 'string' || prop.startsWith('_') || prop === 'constructor') {
        return value;
      }
      return async (...callArgs) => {
        if (state.stopped) {
          return { ok: false, data: null, warnings: [], errors: ['Not run: REAPER stopped answering at an earlier step.'] };
        }
        let result;
        try {
          result = await value.apply(target, callArgs);
        } catch (err) {
          const message = (err && err.message) || 'failed';
          state.problems.push({ method: prop, error: message });
          if (GONE_AWAY_RE.test(message)) state.stopped = true;
          throw err;
        }
        if (result && result.ok === false) {
          const message = String((Array.isArray(result.errors) && result.errors[0]) || result.error || 'REAPER did not confirm it');
          const goneAway = GONE_AWAY_RE.test(message);
          // A read that comes back empty ("no takes", "track not found") is something
          // workflows already handle; only a change that failed, or REAPER going
          // away, makes the workflow's result untrue.
          if (goneAway || !/^(?:get|list|ping)/.test(prop)) state.problems.push({ method: prop, error: message });
          if (goneAway) state.stopped = true;
        }
        return result;
      };
    }
  });
  return {
    bridge: proxy,
    get problems() { return state.problems; },
    get stopped() { return state.stopped; }
  };
}

// Bars and sections a workflow is given, checked before anything is shown or run: Claude and
// direct API callers can leave them out or send something else, and "bars undefined-undefined"
// must never be a plan. Returns { args } (tidied) or { error } in words for the chat.
const isGiven = (value) => value !== undefined && value !== null;
function barNumber(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(n) && n >= 1 ? n : null;
}
function checkWorkflowArgs(name, given) {
  const args = { ...(given || {}) };
  if (name === 'quickPunchLoop' || name === 'preparePunchIn') {
    const example = name === 'quickPunchLoop' ? 'punch loop bars 8 to 16' : 'punch in bars 8 to 16';
    const ask = { error: `Which bars? Give a first bar and a later last bar, like "${example}". Nothing was changed.` };
    for (const key of ['startBar', 'endBar']) {
      if (!isGiven(args[key])) {
        if (name === 'quickPunchLoop') return ask;
        delete args[key]; // a punch-in without bars has its own default
        continue;
      }
      args[key] = barNumber(args[key]);
      if (args[key] === null) return ask;
    }
    if (isGiven(args.endBar) && args.endBar <= (isGiven(args.startBar) ? args.startBar : 1)) return ask;
    if (isGiven(args.preRollBeats)) {
      const beats = Number(args.preRollBeats);
      if (!Number.isFinite(beats) || beats < 0) return { error: 'The pre-roll needs a number of beats. Nothing was changed.' };
      args.preRollBeats = beats;
    } else {
      delete args.preRollBeats;
    }
  }
  if (name === 'markSongStructure' && isGiven(args.sections)) {
    const sections = [];
    for (const section of Array.isArray(args.sections) ? args.sections : []) {
      const label = section && typeof section.name === 'string' ? section.name.trim() : '';
      const startBar = section ? barNumber(isGiven(section.startBar) ? section.startBar : section.bar) : null;
      if (!label || startBar === null) {
        return { error: `Which bar does ${label ? `"${label}"` : 'each section'} start at? Say it like "verse 1 at bar 9, chorus at bar 25". Nothing was changed.` };
      }
      sections.push({ ...section, name: label, startBar });
    }
    if (!sections.length) return { error: 'Which sections, and at which bars? Say it like "verse 1 at bar 9, chorus at bar 25". Nothing was changed.' };
    // In the order of the song, so that each region runs forwards to the next section.
    args.sections = sections.sort((a, b) => a.startBar - b.startBar);
  }
  return { args };
}

// "createSend" in words, for a message about a step that failed.
function stepWords(method) {
  return String(method).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/\bfx\b/g, 'FX').replace(/\bmidi\b/g, 'MIDI');
}

const RUNNING_WORKFLOWS = new Set();

// The names people see (mostly the Quick Actions button labels), for replies.
const WORKFLOW_LABELS = {
  setupLeadVocal: 'New Vocal Track',
  setupLeadDoubleAdlib: 'Vocal Stack',
  preparePunchIn: 'Punch-in setup',
  organizeSessionTracks: 'Organize',
  colorCodeVocals: 'Color Vocals',
  diagnoseMonitoringIssue: 'Monitoring check',
  diagnoseLowInputIssue: 'Low input check',
  setupHeadphoneMix: 'Cue Mix',
  compTakes: 'Comp Takes',
  roughMix: 'Rough Mix',
  markSongStructure: 'Song Map',
  sessionNotes: 'Session Notes',
  preflightCheck: 'Pre-flight',
  quickPunchLoop: 'Punch Loop',
  manageFxChain: 'FX Chain',
  batchRecording: 'Batch Record',
  exportBounce: 'Export'
};

function workflowLabel(name) {
  return Object.hasOwn(WORKFLOW_LABELS, name) ? WORKFLOW_LABELS[name] : String(name);
}

module.exports = {
  workflowLabel,
  stepWords,

  async previewWorkflow(bridge, workflowName, args = {}) {
    const wf = getWorkflow(workflowName);
    if (!wf) return { ok: false, error: 'Unknown workflow: ' + workflowName };
    const checked = checkWorkflowArgs(workflowName, args);
    if (checked.error) return { ok: false, badArgs: true, error: checked.error };
    const result = await wf.preview(bridge, checked.args);
    actionLog.logProposal({ actions: result.proposedActions, source: workflowName });
    return { ok: true, data: result };
  },

  // One workflow run at a time, of any workflow: a second "yes" (another tab, a
  // second click) while one is still running would interleave its steps with
  // the first run's in the same REAPER session.
  async executeWorkflow(bridge, workflowName, args = {}, options = {}) {
    if (!getWorkflow(workflowName)) return { ok: false, error: 'Unknown workflow: ' + workflowName };
    const checked = checkWorkflowArgs(workflowName, args);
    if (checked.error) return { ok: false, badArgs: true, error: checked.error };
    if (RUNNING_WORKFLOWS.size > 0) {
      const running = [...RUNNING_WORKFLOWS][0];
      if (running === workflowName) {
        return { ok: false, alreadyRunning: true, error: `"${workflowLabel(workflowName)}" is already running (from another tab or window). Nothing else was started; check the session when it has finished.` };
      }
      return { ok: false, alreadyRunning: true, error: `"${workflowLabel(running)}" is still running (from another tab or window). "${workflowLabel(workflowName)}" was not started; try it again when that has finished.` };
    }
    RUNNING_WORKFLOWS.add(workflowName);
    try {
      return await this._executeWorkflow(bridge, workflowName, checked.args, options);
    } finally {
      RUNNING_WORKFLOWS.delete(workflowName);
    }
  },

  async _executeWorkflow(bridge, workflowName, args = {}, options = {}) {
    const wf = getWorkflow(workflowName);

    // Emit start progress
    if (options.onProgress) {
      const preview = await wf.preview(bridge, args);
      const totalSteps = preview.proposedActions ? preview.proposedActions.length : 0;
      options.onProgress({ workflow: workflowName, phase: 'start', totalSteps, step: 0 });
    }

    // Watch every bridge call the workflow makes, so a step REAPER refused or
    // never answered is reported instead of the workflow's usual "done" summary.
    const watched = watchBridge(bridge);
    const result = await wf.execute(watched.bridge, args);
    const handled = new Set((result && result.handledFailures) || []);
    // A workflow may deal with a step's refusal itself, but not with REAPER going away: the
    // steps after that were not run.
    const problems = watched.stopped ? watched.problems : watched.problems.filter((p) => !handled.has(p.method));

    // Log each executed action and emit step progress
    if (result.executedActions) {
      const total = result.executedActions.length;
      result.executedActions.forEach((a, i) => {
        // A step that failed carries the reason in its note.
        actionLog.logExecution({
          ...a,
          type: a.type || a.action,
          label: a.label || a.action,
          ok: a.ok !== false && !/^(Failed|Not confirmed)\b/.test(a.note || '')
        });
        if (options.onProgress) {
          options.onProgress({
            workflow: workflowName,
            phase: 'step',
            step: i + 1,
            totalSteps: total,
            label: a.label || a.action || 'Step ' + (i + 1)
          });
        }
      });
    }

    // Emit completion
    if (options.onProgress) {
      options.onProgress({ workflow: workflowName, phase: 'done' });
    }

    if (problems.length) {
      const first = problems[0];
      const error = watched.stopped
        ? `REAPER stopped answering at "${stepWords(first.method)}" (${first.error}), so the rest of "${workflowLabel(workflowName)}" was not run. Check that REAPER and the bridge script are running, look at what was changed, then try again.`
        : `"${workflowLabel(workflowName)}" was only partly done: ${problems.length} step${problems.length === 1 ? '' : 's'} did not work. First problem: ${stepWords(first.method)}: ${first.error}`;
      return { ok: false, error, errors: problems.map((p) => `${p.method}: ${p.error}`), data: result };
    }

    // A workflow that ran without an error but did not do its job says so in
    // `notDone`; that is not reported as done.
    if (result && result.notDone) {
      return { ok: false, error: String(result.notDone), data: result };
    }

    return { ok: true, data: result };
  },

  listWorkflows() {
    return listWorkflows();
  }
};
