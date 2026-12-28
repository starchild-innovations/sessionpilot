window.SessionPilot = window.SessionPilot || {};

window.SessionPilot.PendingActions = (() => {
  const State = () => window.SessionPilot.State;
  const API = () => window.SessionPilot.API;
  const WS = () => window.SessionPilot.WS;

  function extractActionArgs(action = {}) {
    if (action.args && typeof action.args === 'object') {
      return { ...action.args };
    }

    const args = { ...action };
    delete args.id;
    delete args.type;
    delete args.label;
    delete args.description;
    delete args.riskLevel;
    delete args.requiresConfirmation;
    return args;
  }

  function buildExecutePayload(pending) {
    if (!pending) return null;

    if (pending.context && pending.context.workflow) {
      return {
        workflow: pending.context.workflow,
        args: pending.context.args || {},
        confirmed: true
      };
    }

    if (pending.context && pending.context.actionType) {
      return {
        actionType: pending.context.actionType,
        args: pending.context.args || {},
        confirmed: true
      };
    }

    const [firstAction] = pending.actions || [];
    if (!firstAction || !firstAction.type) return null;

    return {
      actionType: firstAction.type,
      args: extractActionArgs(firstAction),
      confirmed: true
    };
  }

  // A plan of several steps that is not one workflow's preview: every step runs,
  // in order. (Saying "yes" to such a plan used to run only its first step.)
  function isStepPlan(pending) {
    return Boolean(
      pending &&
      Array.isArray(pending.actions) &&
      pending.actions.length > 1 &&
      !(pending.context && pending.context.workflow)
    );
  }

  // "Play from the chorus": what each step reported ('Went to "Chorus".'), then what started.
  function planDoneMessage(pending, result) {
    const done = pending.context && pending.context.doneMessage;
    if (!done) return null;
    const said = ((result && result.results) || []).map((step) => step && step.data && step.data.summary).filter(Boolean);
    return `Done! ${[...said, done].join(' ')}`;
  }

  async function executeStepPlan(pending, options = {}) {
    const total = pending.actions.length;
    const result = await window.SessionPilot.ActionQueue.executePlan(pending.actions, { label: options.label });
    State().set('pendingActions', []);

    if (window.SessionPilot.ConfirmModal && typeof window.SessionPilot.ConfirmModal.hide === 'function') {
      window.SessionPilot.ConfirmModal.hide();
    }

    if (result.ok !== false) {
      State().addChatMessage('assistant', planDoneMessage(pending, result) || `Done! Completed all ${total} steps of the plan.`);
    } else {
      const failedStep = typeof result.failedAt === 'number' ? result.failedAt + 1 : '?';
      State().addChatMessage(
        'assistant',
        `Plan stopped at step ${failedStep} of ${total}: ${result.error || 'unknown error'}`
      );
    }

    WS().refresh();
    return result;
  }

  // What a command has just changed: the selected track, and a track's level, pan, mute or
  // solo. REAPER's next update can be a moment old, and "select the bass", "mute it" said
  // quickly muted the track selected before. So the page takes the change from the result,
  // and keeps it until an update agrees or HOLD_MS has passed.
  const HOLD_MS = 1500;
  const SELECTS = new Set(['selectTrack', 'createTrack', 'createMidiTrack', 'duplicateTrack']);
  const TRACK_FIELDS = {
    setTrackVolume: (args) => ({ volume: Number(args.volume) }),
    setTrackPan: (args) => ({ pan: Number(args.pan) }),
    muteTrack: (args) => ({ isMuted: args.enabled !== false }),
    soloTrack: (args) => ({ isSolo: args.enabled !== false })
  };
  let heldSelection = null; // { track, until }
  let heldFields = []; // { id, name, fields, until }

  const isTrack = (track, held) => Boolean(track) && track.id === held.id && (track.name || '') === held.name;

  function holdSelection(track) {
    heldSelection = track && track.id ? { track, until: Date.now() + HOLD_MS } : null;
  }

  function noteResult(payload, result) {
    if (!payload || !payload.actionType || !result || result.ok === false) return;
    const { actionType } = payload;
    const args = payload.args || {};
    if (SELECTS.has(actionType)) {
      const track = result.data;
      if (!track || !track.id) return;
      // A new track moves the ids below it (they are positions in REAPER).
      if (actionType !== 'selectTrack') heldFields = [];
      holdSelection(track);
      State().set('selectedTrack', track);
      return;
    }
    if (!Object.hasOwn(TRACK_FIELDS, actionType) || !args.trackId) return;
    const tracks = State().get('tracks') || [];
    const track = tracks.find((tr) => tr.id === args.trackId);
    if (!track || (args.expect && args.expect.trackName !== (track.name || ''))) return;
    const fields = TRACK_FIELDS[actionType](args);
    heldFields.push({ id: track.id, name: track.name || '', fields, until: Date.now() + HOLD_MS });
    State().set('tracks', tracks.map(withFields));
    const selected = State().get('selectedTrack');
    if (selected) State().set('selectedTrack', withFields(selected));
  }

  function withFields(track) {
    return heldFields.filter((held) => isTrack(track, held)).reduce((tr, held) => ({ ...tr, ...held.fields }), track);
  }

  // An update from the server, with what is still being held put back over it.
  function withHeld(data) {
    const now = Date.now();
    const out = { ...data };
    heldFields = heldFields.filter((held) => held.until > now);
    if (Array.isArray(out.tracks)) out.tracks = out.tracks.map(withFields);
    if (out.selectedTrack !== undefined) {
      if (heldSelection && heldSelection.until > now) {
        const { track } = heldSelection;
        if (isTrack(out.selectedTrack, { id: track.id, name: track.name || '' })) heldSelection = null;
        else out.selectedTrack = track;
      }
      out.selectedTrack = out.selectedTrack && withFields(out.selectedTrack);
    }
    return out;
  }

  // A workflow may have made and selected a track of its own: ask what is selected now.
  async function readSession() {
    try {
      const [tracks, selected] = await Promise.all([API().getTracks(), API().getSelectedTrack()]);
      if (tracks && tracks.ok !== false && Array.isArray(tracks.data)) State().set('tracks', withHeld({ tracks: tracks.data }).tracks);
      if (selected && selected.ok !== false && selected.data !== undefined) {
        State().set('selectedTrack', withHeld({ selectedTrack: selected.data }).selectedTrack);
      }
    } catch (_e) { /* the next update brings it */ }
  }

  // Proposals being carried out right now, so that "yes" typed just after the click
  // (or a second click) does not run the same thing twice.
  const running = new WeakSet();

  function isRunning(pending) {
    return Boolean(pending && typeof pending === 'object' && running.has(pending));
  }

  async function execute(pending, options = {}) {
    if (isRunning(pending)) {
      return { ok: false, alreadyRunning: true, error: 'That is already running.' };
    }
    if (pending && typeof pending === 'object') running.add(pending);
    try {
      return await run(pending, options);
    } finally {
      if (pending && typeof pending === 'object') running.delete(pending);
    }
  }

  // options.keepWaiting: leave a proposal that is still waiting for an answer where it
  // is. (A typed "stop" must not throw away the plan on screen.)
  async function run(pending, options) {
    if (isStepPlan(pending)) {
      return executeStepPlan(pending, options);
    }

    const payload = buildExecutePayload(pending);
    if (!payload) {
      throw new Error('No executable pending action');
    }

    const label =
      options.label ||
      (pending && pending.context && (pending.context.workflow || pending.context.actionType)) ||
      (pending && pending.actions && pending.actions[0] && pending.actions[0].label) ||
      payload.workflow ||
      payload.actionType ||
      'Pending action';

    const result = await API().executeAction(payload);
    noteResult(payload, result);
    if (payload.workflow && result.ok !== false && typeof API().getSelectedTrack === 'function') {
      if (heldSelection) heldSelection = null;
      await readSession();
    }
    if (!options.keepWaiting) {
      State().set('pendingActions', []);

      if (window.SessionPilot.ConfirmModal && typeof window.SessionPilot.ConfirmModal.hide === 'function') {
        window.SessionPilot.ConfirmModal.hide();
      }
    }

    if (result.ok !== false) {
      // Say what ran: the server's own words, or the step the user confirmed.
      const confirmed = !payload.workflow && pending.actions && pending.actions[0] && pending.actions[0].label;
      const summary =
        options.successMessage ||
        (result.data && result.data.summary) ||
        result.summary ||
        (!payload.workflow && pending.context && pending.context.doneMessage) ||
        (confirmed && `${confirmed.replace(/[.!?]+$/, '')}.`) ||
        'Actions executed successfully.';
      State().addChatMessage('assistant', `Done! ${summary}`);
      State().addActionLogEntry({
        label,
        status: 'success',
        type: 'execution'
      });
    } else {
      const errorMessage = options.errorMessage || result.error || 'Unknown error';
      State().addChatMessage('assistant', `Something went wrong: ${errorMessage}`);
      State().addActionLogEntry({
        label,
        status: 'failure',
        type: 'execution'
      });
    }

    WS().refresh();
    return result;
  }

  function cancel(message = 'Okay, cancelled.') {
    if (window.SessionPilot.ConfirmModal && typeof window.SessionPilot.ConfirmModal.hide === 'function') {
      window.SessionPilot.ConfirmModal.hide();
    } else {
      State().set('pendingActions', []);
    }

    State().addChatMessage('assistant', message);
  }

  async function transportRolling() {
    let state = null;
    try {
      const result = await API().getTransport();
      state = result && result.data && result.data.state;
    } catch (_e) { /* use what the page was last told */ }
    if (!state) state = (State().get('session') || {}).transportState;
    return state === 'recording' || state === 'playing';
  }

  /**
   * What a message says about the proposal on screen: 'confirm', 'cancel' or 'none'
   * (it is a message like any other). "Stop" dismisses a proposal, except while the
   * transport is rolling: then it means the transport.
   */
  async function interpretReply(text, options = {}) {
    const router = window.SessionPilot.VoiceRouter;
    const reply = router.interpretPendingReply(text, options);
    if (reply === 'cancel' && router.normalizeText(text) === 'stop' && await transportRolling()) {
      return 'none';
    }
    return reply;
  }

  /**
   * "Stop" while the transport is rolling, whatever else is being answered: it is sent
   * at once and leaves a waiting proposal where it is.
   */
  function stopTransport(label = 'Stop transport') {
    return execute({
      actions: [{ type: 'stop', args: {}, label: 'Stop transport' }],
      context: { actionType: 'stop', args: {} }
    }, { label, successMessage: 'Transport stopped.', keepWaiting: true });
  }

  return {
    holdSelection,
    noteResult,
    withHeld,
    planDoneMessage,
    transportRolling,
    stopTransport,
    extractActionArgs,
    buildExecutePayload,
    isStepPlan,
    isRunning,
    interpretReply,
    execute,
    cancel
  };
})();
