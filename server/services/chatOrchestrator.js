const {
  createAssistantResponse,
  createProposedAction
} = require('../models');
const aiOrchestrator = require('./aiOrchestrator');
const workflowService = require('./workflowService');
const sessionMemory = require('./sessionMemory');
const { buildSessionContext } = require('./contextBuilder');
const planner = require('./llmPlanner');
const intakeService = require('./intakeService');
const { runAgent, isAgentAvailable } = require('./agentPlanner');
const userProfile = require('./userProfile');
const { describePlan, needsNamedTrack, riskOf } = require('./planDescriber');
const { isInstantCommand } = require('./instantCommands');
const { chainBridge } = require('./chainBridge');

// Turns the agent's __workflow__ placeholders into something that can run.
// A workflow's preview steps describe what it will do; they are not commands
// to send one by one (the workflow finds its own tracks). So:
// - a plan that is one workflow is shown as that workflow's preview and run as
//   the workflow (context.workflow), the same as in Default mode;
// - in a longer plan each workflow stays a single step, { type: 'runWorkflow',
//   workflow, args }, which the page sends to the workflow route.
// Every other step is given its words (track, plugin, value) and its risk level by
// the plan describer. When a step can't be pinned down, `problem` says what to ask
// and nothing is proposed.
async function expandWorkflowActions(bridge, actions) {
  const list = actions || [];
  if (list.length === 1 && list[0].type === '__workflow__') {
    const a = list[0];
    const preview = await workflowService.previewWorkflow(bridge, a.workflow, a.args || {});
    if (preview.badArgs) return { proposedActions: [], context: {}, problem: preview.error };
    if (preview.ok && preview.data && preview.data.refused) {
      return { proposedActions: [], context: {}, problem: preview.data.summary };
    }
    // A check only reads: what it found goes in the reply, what it offers can be confirmed.
    if (preview.ok && preview.data && preview.data.report) {
      return {
        proposedActions: preview.data.proposedActions || [],
        context: { check: a.workflow },
        report: preview.data.summary
      };
    }
    if (preview.ok && preview.data && (preview.data.proposedActions || []).length) {
      return {
        proposedActions: preview.data.proposedActions,
        context: { workflow: a.workflow, args: a.args || {} }
      };
    }
  }
  const out = [];
  for (const a of list) {
    if (a.type === '__workflow__') {
      const preview = await workflowService.previewWorkflow(bridge, a.workflow, a.args || {});
      if (preview.badArgs) return { proposedActions: [], context: {}, problem: preview.error };
      const data = preview.ok && preview.data ? preview.data : null;
      if (data && data.refused) return { proposedActions: [], context: {}, problem: data.summary };
      out.push({
        type: 'runWorkflow',
        workflow: a.workflow,
        args: a.args || {},
        label: 'Run workflow: ' + a.workflow,
        description: data && data.summary ? data.summary : '',
        riskLevel: data && data.requiresConfirmation ? 'medium' : 'low',
        requiresConfirmation: Boolean(data && data.requiresConfirmation)
      });
    } else {
      out.push(a);
    }
  }
  const described = await describePlan(bridge, out);
  return { proposedActions: described.actions, context: {}, problem: described.problem };
}

function shouldAugmentWithPlanner(matchedIntent, extractedArgs) {
  if (!matchedIntent) {
    return true;
  }

  if (matchedIntent.intent === 'quick_punch_loop' || matchedIntent.intent === 'prepare_punch_in') {
    return !Number.isFinite(extractedArgs.startBar) || !Number.isFinite(extractedArgs.endBar);
  }

  if (matchedIntent.intent === 'session_advisor') {
    return true;
  }

  return false;
}

function buildHeuristicAdvisorResponse(contextSnapshot) {
  const tracks = (contextSnapshot && contextSnapshot.tracks) || [];
  const transport = (contextSnapshot && contextSnapshot.transport) || { state: 'stopped' };
  const recording = (contextSnapshot && contextSnapshot.recording) || {
    armedTracks: [],
    armedTrackCount: 0,
    totalTakeCount: 0
  };

  let parts = [];

  if (transport.state === 'recording') {
    parts.push("You're rolling — stay focused on the performance. Stop when you've got the take.");
  } else if (recording.armedTrackCount > 0) {
    const armed = recording.armedTrackCount;
    parts.push(`${armed} track${armed > 1 ? 's' : ''} armed and ready. Say "run a preflight check" before you record, or hit record when you're set.`);
  } else if (recording.totalTakeCount > 0) {
    parts.push("You have takes recorded. Say \"show the takes\" to list them, or \"punch in\" to redo a section.");
  } else if (tracks.length === 0) {
    parts.push('Session is empty. Say "set up a vocal track" or "create a track called [name]" to get started.');
  } else {
    parts.push(`You have ${tracks.length} track${tracks.length > 1 ? 's' : ''}. Arm one for recording, or say "set up a lead vocal" to get rolling.`);
  }

  const sections = (contextSnapshot && contextSnapshot.sections) || [];
  if (tracks.length > 0 && sections.length === 0 && transport.state === 'stopped') {
    parts.push('No song sections marked yet — say "mark song structure" and tell me where your verse, chorus, and bridge are.');
  }

  return createAssistantResponse({
    message: parts.join(' '),
    proposedActions: [],
    requiresConfirmation: false,
    actionType: 'advice',
    context: { route: 'advisor_heuristic', intent: 'session_advisor' }
  });
}

function buildFallbackResponse() {
  return createAssistantResponse({
    message: aiOrchestrator.DEFAULT_FALLBACK_MESSAGE,
    proposedActions: [],
    requiresConfirmation: false,
    actionType: 'advice',
    context: {
      route: 'fallback',
      intent: null
    }
  });
}

function buildContextAwareFallback(contextSnapshot) {
  const suggestions = [];
  const connection = contextSnapshot.connection || {};
  const tracks = contextSnapshot.tracks || [];
  const selectedTrack = contextSnapshot.selectedTrack;
  const sections = contextSnapshot.sections || [];

  if (!connection.connected) {
    return createAssistantResponse({
      message: "It looks like REAPER isn't connected yet. Make sure REAPER is running with the bridge script active, then try again. In the meantime, I can answer general questions about session setup.",
      proposedActions: [],
      requiresConfirmation: false,
      actionType: 'advice',
      context: { route: 'context_fallback', intent: null }
    });
  }

  if (tracks.length === 0) {
    suggestions.push('Your session has no tracks yet. I can **create a vocal track** to get started.');
  } else if (!selectedTrack) {
    suggestions.push(`You have ${tracks.length} tracks but none selected. Select a track in REAPER and I can help with recording, comping, or organizing.`);
  } else {
    const trackName = selectedTrack.name || 'the selected track';
    if (selectedTrack.isArmed) {
      suggestions.push(`"${trackName}" is armed and ready. I can **set up a punch-in**, **start a loop record**, or **run a preflight check**.`);
    } else {
      suggestions.push(`"${trackName}" is selected. I can **arm it for recording**, **rename it**, **set up doubles and adlibs**, or **show its takes**.`);
    }
  }

  if (sections.length > 0) {
    suggestions.push('I see song sections marked. I can **set up a punch for a specific section** like "punch the chorus".');
  } else if (tracks.length > 0) {
    suggestions.push('No song sections marked yet. I can **mark your song structure** if you tell me where the verse, chorus, and bridge are.');
  }

  const fallbackMessage = suggestions.length > 0
    ? `I didn't quite catch that. Here's what I can help with right now:\n\n${suggestions.join('\n\n')}`
    : aiOrchestrator.DEFAULT_FALLBACK_MESSAGE;

  return createAssistantResponse({
    message: fallbackMessage,
    proposedActions: [],
    requiresConfirmation: false,
    actionType: 'advice',
    context: { route: 'context_fallback', intent: null }
  });
}

async function buildPlannerResponse(bridge, plan) {
  if (!plan) {
    return null;
  }

  if (plan.kind === 'workflow') {
    const preview = await workflowService.previewWorkflow(bridge, plan.workflow, plan.args || {});
    if (!preview.ok) {
      return createAssistantResponse({
        message: preview.badArgs ? preview.error : `I planned that, but the workflow preview failed: ${preview.error || 'unknown error'}`,
        proposedActions: [],
        requiresConfirmation: false,
        actionType: 'advice',
        context: {
          route: 'planner',
          plannerPlan: plan,
          plannerError: true
        }
      });
    }

    const workflowPreview = preview.data;
    if (workflowPreview.report) {
      const offers = workflowPreview.proposedActions || [];
      return createAssistantResponse({
        message: workflowPreview.summary,
        proposedActions: offers,
        requiresConfirmation: offers.length > 0,
        actionType: offers.length ? 'needs_confirmation' : 'advice',
        context: { route: 'planner', check: plan.workflow, checklist: workflowPreview.checklist || null, plannerPlan: plan }
      });
    }
    const requiresConfirmation = Boolean(
      workflowPreview.requiresConfirmation ||
      plan.requiresConfirmation ||
      (workflowPreview.proposedActions || []).some((action) => action.requiresConfirmation)
    );

    return createAssistantResponse({
      message: plan.message || workflowPreview.summary,
      proposedActions: workflowPreview.proposedActions || [],
      requiresConfirmation,
      actionType: requiresConfirmation ? 'needs_confirmation' : 'safe_action',
      context: {
        route: 'planner',
        workflow: plan.workflow,
        args: plan.args || {},
        checklist: workflowPreview.checklist || null,
        expectedOutcome: workflowPreview.expectedOutcome || null,
        plannerPlan: plan,
        sectionRef: plan.metadata && plan.metadata.sectionRef ? plan.metadata.sectionRef : null
      }
    });
  }

  if (plan.kind === 'direct_action') {
    const described = await describePlan(bridge, [{ type: plan.actionType, args: plan.args || {} }]);
    if (described.problem) {
      return createAssistantResponse({
        message: described.problem,
        proposedActions: [],
        requiresConfirmation: false,
        actionType: 'advice',
        context: { route: 'planner', plannerPlan: null }
      });
    }
    const [step] = described.actions;
    // Claude may mark a step as safe; removing a plugin or rendering still waits for a click.
    const requiresConfirmation = Boolean(
      plan.requiresConfirmation || needsNamedTrack(plan.actionType) || riskOf(plan.actionType) === 'high'
    );
    const proposedAction = createProposedAction({ ...step, requiresConfirmation });

    return createAssistantResponse({
      message: plan.message || proposedAction.label,
      proposedActions: [proposedAction],
      requiresConfirmation,
      actionType: requiresConfirmation ? 'needs_confirmation' : 'safe_action',
      context: {
        route: 'planner',
        actionType: plan.actionType,
        args: proposedAction.args,
        plannerPlan: plan,
        sectionRef: plan.metadata && plan.metadata.sectionRef ? plan.metadata.sectionRef : null
      }
    });
  }

  return createAssistantResponse({
    message: plan.message || aiOrchestrator.DEFAULT_FALLBACK_MESSAGE,
    proposedActions: [],
    requiresConfirmation: false,
    actionType: 'advice',
    context: {
      route: 'planner',
      plannerPlan: plan
    }
  });
}

// Tell the user when AI Engineer mode could not answer. Lasting problems (key,
// credits, outage) are shown once per session; a declined or cut-off reply is
// shown for that message.
const agentNoticeShown = new Map();

// Why Claude could not answer, in plain words.
// The SDK names a request that ran out of time APIConnectionTimeoutError.
function isClaudeTimeout(err) {
  return Boolean(err) && (err.name === 'APIConnectionTimeoutError' || /timed? ?out/i.test(String(err.message || '')));
}

function claudeFailureCause(err) {
  const status = err && (err.status || err.statusCode);
  const text = String((err && err.message) || '');
  if (/credit balance|insufficient|billing/i.test(text)) return 'the Anthropic account has no credits';
  if (status === 401 || status === 403) return 'Claude rejected the API key. Check ANTHROPIC_API_KEY';
  if (status === 404) return 'Claude does not recognise the model. Check ANTHROPIC_MODEL';
  if (status === 400) return 'Claude rejected the request (400)';
  if (status === 429) return 'Claude is rate-limiting requests. Try again shortly';
  if (status >= 500) return 'Claude is overloaded or having an outage. Try again shortly';
  if (isClaudeTimeout(err)) return 'Claude did not answer in time. Try again shortly';
  // A reply that arrived but was cut off or was not JSON: Claude was reached.
  if ((err && err.name === 'SyntaxError') || /\bJSON\b|Unexpected (?:token|end of)/i.test(text)) {
    return 'Claude\'s reply could not be read. Try again shortly';
  }
  return 'Claude could not be reached';
}

function describeAgentFailure(err) {
  if (err && err.noKey) {
    return 'AI Engineer mode needs ANTHROPIC_API_KEY in .env (see the README). Default mode answered instead.';
  }
  return `AI Engineer mode is unavailable: ${claudeFailureCause(err)}. Default mode answered instead.`;
}

function describePlannerFailure(err) {
  // Claude did answer this one; its reply was no use.
  if (err && err.replyProblem) return `${err.replyProblem}. SessionPilot used its built-in rules.`;
  return `Claude is unavailable: ${claudeFailureCause(err)}. SessionPilot used its built-in rules.`;
}

module.exports = {
  claudeFailureCause,

  async processMessage(sessionBridge, message, options = {}) {
    const sessionId = options.sessionId || 'default';
    // A later part of "select the bass then mute it" reads the session as the steps
    // before it will leave it.
    const bridge = await chainBridge(sessionBridge, options.chain);
    const contextSnapshot = await buildSessionContext(bridge);
    const memorySnapshot = sessionMemory.getSnapshot(sessionId);
    const matchedIntent = aiOrchestrator.classifyIntent(message);
    const extractedArgs = matchedIntent ? aiOrchestrator.extractArgs(message, matchedIntent.intent) : {};

    // A command that would change the session can't run without REAPER: say so,
    // instead of replying "I'll start playback." and letting the command time out.
    const connection = (contextSnapshot && contextSnapshot.connection) || {};
    if (matchedIntent && matchedIntent.actionType !== 'advice' && connection.connected === false) {
      return createAssistantResponse({
        message: "REAPER isn't connected, so I can't do that yet. Start REAPER and run the SessionPilot bridge script (see the README), then try again. Questions about recording still work.",
        proposedActions: [],
        requiresConfirmation: false,
        actionType: 'advice',
        context: { route: 'not_connected', intent: matchedIntent.intent }
      });
    }

    // ── Session Intake Intercept ──────────────────────────────────────────────
    // On the first message of a new session, greet the user and ask 2 quick
    // onboarding questions (goal + genre). If the user's first message is already
    // a clear command, a question or a request, skip intake silently and mark it
    // complete, so that what they asked is answered.
    const currentIntake = memorySnapshot.intake;
    if (!intakeService.isComplete(currentIntake)) {
      // A bare "hello" as the first message is not a command: it starts the two
      // questions instead of skipping them.
      const openingGreeting = aiOrchestrator.isBareGreeting(message) && !(currentIntake && currentIntake.started);
      // Without its "?": "maybe hip-hop?" is an answer, "how do I ..." is a question.
      const asks = aiOrchestrator.isQuestion(String(message || '').replace(/[?\s]+$/, ''));
      const isCommand = !openingGreeting && Boolean(matchedIntent || intakeService.wantsAnAnswer(message, asks));
      const intakeResult = intakeService.handleIntakeMessage(message, currentIntake, isCommand, { greeting: openingGreeting });
      sessionMemory.updateIntake(sessionId, intakeResult.newIntakeState);

      if (intakeResult.message !== null) {
        const intakeResponse = createAssistantResponse({
          message: intakeResult.message,
          proposedActions: [],
          requiresConfirmation: false,
          actionType: 'advice',
          context: { route: 'intake', intent: 'intake', sessionId }
        });
        sessionMemory.rememberTurn(sessionId, { message, response: intakeResponse, contextSnapshot });
        return intakeResponse;
      }
      // message === null → bypass intake, fall through to normal processing
    }

    // ── Normal processing ─────────────────────────────────────────────────────
    let response;
    let plannerResponse = null;

    // ── AI mode: route non-trivial messages to the agent ──────────────────────
    // A message that is one plain command and nothing else still takes the rule-based
    // path (instant + free) in AI mode. "Go through the song and stop any track from
    // clipping" only contains such a word, so it goes to the agent.
    const profile = await userProfile.load();
    const isFastPath = Boolean(matchedIntent && isInstantCommand(message, matchedIntent.intent));
    let agentNotice = null;
    // When AI Engineer mode has just waited out Claude, Default mode answers from
    // its built-in rules rather than asking Claude again and waiting as long.
    let claudeTimedOut = false;
    // In AI Engineer mode its own notice explains a Claude problem, not Default mode's.
    const agentAttempted = profile.assistantMode === 'ai' && !isFastPath;
    if (agentAttempted) {
      const agentFn = options.__agentOverride || runAgent;
      // Any agent failure (no credits, bad key, outage) falls back to Default mode.
      let agentResult = null;
      let agentFailed = false;
      const noKey = !options.__agentOverride && !isAgentAvailable();
      try {
        if (noKey) {
          const err = new Error('no key');
          err.noKey = true;
          throw err;
        }
        agentResult = await agentFn({ bridge, message, history: [] });
      } catch (err) {
        agentFailed = true;
        if (isClaudeTimeout(err)) claudeTimedOut = true;
        if (!err.noKey) console.warn(`[agent] AI Engineer mode failed, using Default mode: ${err && err.message}`);
        const notice = describeAgentFailure(err);
        if (agentNoticeShown.get(sessionId) !== notice) {
          agentNoticeShown.set(sessionId, notice);
          agentNotice = notice;
        }
      }
      if (!agentResult && !agentFailed) {
        agentNotice = 'AI Engineer mode could not plan this one (Claude declined or ran out of room), so Default mode answered.';
      }
      if (agentResult) agentNoticeShown.delete(sessionId);
      if (agentResult) {
        const expanded = await expandWorkflowActions(bridge, agentResult.proposedActions);
        const asks = Boolean(expanded.problem);
        const waits = !asks && agentResult.requiresConfirmation && !(expanded.report && !expanded.proposedActions.length);
        response = createAssistantResponse({
          // Claude's own sentence describes the step that was not proposed, or a check that
          // has already run, so it is left out.
          message: expanded.problem || expanded.report || agentResult.message,
          proposedActions: expanded.proposedActions,
          requiresConfirmation: waits,
          actionType: waits ? 'needs_confirmation' : 'advice',
          context: { route: 'agent', intent: 'agent', ...expanded.context }
        });
      }
    }

    if (!response && shouldAugmentWithPlanner(matchedIntent, extractedArgs)) {
      // session_advisor: try LLM advisor, fall back to heuristic
      if (matchedIntent && matchedIntent.intent === 'session_advisor') {
        const advisorPlan = claudeTimedOut ? null : await planner.planAdvisor({ message, context: contextSnapshot, sessionId });
        if (advisorPlan) {
          plannerResponse = await buildPlannerResponse(bridge, advisorPlan);
        }
        response = plannerResponse || buildHeuristicAdvisorResponse(contextSnapshot);
      } else if (!claudeTimedOut) {
        const plan = await planner.plan({
          message,
          sessionId,
          context: contextSnapshot,
          memory: memorySnapshot
        });
        plannerResponse = await buildPlannerResponse(bridge, plan);
      }
    }

    if (!response) {
      if (plannerResponse && plannerResponse.context && plannerResponse.context.route === 'planner') {
        response = plannerResponse;
      } else if (matchedIntent) {
        response = await aiOrchestrator.processMessage(bridge, message, { matchedIntent });
      } else {
        response = plannerResponse || buildContextAwareFallback(contextSnapshot);
      }
    }

    response.context = {
      ...(response.context || {}),
      sessionId,
      sessionSummary: {
        projectName: contextSnapshot.session && contextSnapshot.session.projectName
          ? contextSnapshot.session.projectName
          : '',
        selectedTrack: contextSnapshot.selectedTrack && contextSnapshot.selectedTrack.name
          ? contextSnapshot.selectedTrack.name
          : null,
        transportState: contextSnapshot.transport && contextSnapshot.transport.state
          ? contextSnapshot.transport.state
          : (contextSnapshot.session && contextSnapshot.session.transportState) || 'stopped'
      }
    };

    if (response && response.context && response.context.route === 'context_fallback' && aiOrchestrator.isQuestion(message)) {
      const hint = 'That sounds like a question. I can answer status questions such as "is the vocal armed?"; to change something, say it as a command, or set ANTHROPIC_API_KEY for open questions.';
      response.message = response.message ? `${hint}\n\n${response.message}` : hint;
    }

    // Belt and braces: anything proposed in reply to a question waits for a click.
    if (response && aiOrchestrator.isQuestion(message) && Array.isArray(response.proposedActions) && response.proposedActions.length) {
      response.proposedActions = response.proposedActions.map((a) => ({ ...a, requiresConfirmation: true }));
      response.requiresConfirmation = true;
    }

    // A typed "stop", "arm the vocal" or "mute the drums" runs at once, in both modes.
    // The page only acts on this for a single action that needs no confirmation.
    if (response && response.context && response.context.route === 'rule_based' && !response.requiresConfirmation
      && (response.proposedActions || []).length === 1 && matchedIntent && isInstantCommand(message, matchedIntent.intent)) {
      response.context.instant = true;
    }

    // Default-mode planner/advisor errors (with a key set) are explained once per session.
    const llmErr = typeof planner.takeLastLlmError === 'function' ? planner.takeLastLlmError(sessionId) : null;
    if (llmErr && !agentNotice && !agentAttempted) {
      const notice = describePlannerFailure(llmErr);
      // A lasting problem is explained once; an unusable reply is about this message.
      if (llmErr.replyProblem || agentNoticeShown.get(sessionId) !== notice) {
        if (!llmErr.replyProblem) agentNoticeShown.set(sessionId, notice);
        agentNotice = notice;
      }
    }

    if (agentNotice && response) {
      response.message = response.message ? `${agentNotice}\n\n${response.message}` : agentNotice;
      response.context = { ...(response.context || {}), notice: agentNotice };
    }

    sessionMemory.rememberTurn(sessionId, {
      message,
      response,
      contextSnapshot
    });

    return response;
  }
};
