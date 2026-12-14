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

  async function executeStepPlan(pending, options = {}) {
    const total = pending.actions.length;
    const result = await window.SessionPilot.ActionQueue.executePlan(pending.actions, { label: options.label });
    State().set('pendingActions', []);

    if (window.SessionPilot.ConfirmModal && typeof window.SessionPilot.ConfirmModal.hide === 'function') {
      window.SessionPilot.ConfirmModal.hide();
    }

    if (result.ok !== false) {
      State().addChatMessage('assistant', `Done! Completed all ${total} steps of the plan.`);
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
