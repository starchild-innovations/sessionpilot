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

  async function execute(pending, options = {}) {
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
    State().set('pendingActions', []);

    if (window.SessionPilot.ConfirmModal && typeof window.SessionPilot.ConfirmModal.hide === 'function') {
      window.SessionPilot.ConfirmModal.hide();
    }

    if (result.ok !== false) {
      // Say what ran: the server's own words, or the step the user confirmed.
      const confirmed = !payload.workflow && pending.actions && pending.actions[0] && pending.actions[0].label;
      const summary =
        options.successMessage ||
        (result.data && result.data.summary) ||
        result.summary ||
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

  return {
    extractActionArgs,
    buildExecutePayload,
    isStepPlan,
    execute,
    cancel
  };
})();
