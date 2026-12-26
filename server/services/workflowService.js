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

  async previewWorkflow(bridge, workflowName, args = {}) {
    const wf = getWorkflow(workflowName);
    if (!wf) return { ok: false, error: 'Unknown workflow: ' + workflowName };
    const result = await wf.preview(bridge, args);
    actionLog.logProposal({ actions: result.proposedActions, source: workflowName });
    return { ok: true, data: result };
  },

  // One workflow run at a time, of any workflow: a second "yes" (another tab, a
  // second click) while one is still running would interleave its steps with
  // the first run's in the same REAPER session.
  async executeWorkflow(bridge, workflowName, args = {}, options = {}) {
    if (!getWorkflow(workflowName)) return { ok: false, error: 'Unknown workflow: ' + workflowName };
    if (RUNNING_WORKFLOWS.size > 0) {
      const running = [...RUNNING_WORKFLOWS][0];
      if (running === workflowName) {
        return { ok: false, alreadyRunning: true, error: `"${workflowLabel(workflowName)}" is already running (from another tab or window). Nothing else was started; check the session when it has finished.` };
      }
      return { ok: false, alreadyRunning: true, error: `"${workflowLabel(running)}" is still running (from another tab or window). "${workflowLabel(workflowName)}" was not started; try it again when that has finished.` };
    }
    RUNNING_WORKFLOWS.add(workflowName);
    try {
      return await this._executeWorkflow(bridge, workflowName, args, options);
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
        actionLog.logExecution(a);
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
        ? `REAPER stopped answering at "${first.method}" (${first.error}), so the rest of "${workflowName}" was not run. Check that REAPER and the bridge script are running, look at what was changed, then try again.`
        : `"${workflowName}" was only partly done: ${problems.length} step${problems.length === 1 ? '' : 's'} did not work. First problem: ${first.method}: ${first.error}`;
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
