window.SessionPilot = window.SessionPilot || {};

window.SessionPilot.Chat = (() => {
  const State = () => window.SessionPilot.State;
  const API = () => window.SessionPilot.API;
  const PendingActions = () => window.SessionPilot.PendingActions;

  let isTyping = false;
  let pendingRequestCount = 0;
  let sendQueue = Promise.resolve();
  let queued = 0; // typed and spoken messages not answered yet
  const MAX_MESSAGE_LENGTH = 4000; // the server's limit
  // "Stop" and nothing else, however it is put: the same words that run at once on the
  // server (WHOLE.transport_stop in server/services/instantCommands.js).
  const STOP_RE = /^(?:(?:ok|okay|please|now|just)\s+)*(?:(?:hit |press )?stop(?: stop)*)(?: (?:it|that|this|play|playing|playback|record|recording|rolling|everything|(?:the |this |that )?(?:playback|recording|transport|tape|take|track|song|music|session)))?(?:\s+(?:please|now))*$/;
  function isStop(message) {
    return STOP_RE.test(window.SessionPilot.VoiceRouter.normalizeText(message));
  }

  function renderMessages(messages) {
    const container = document.getElementById('chat-messages');
    if (!container) return;

    let html = (messages || []).map(renderMessage).join('');

    if (isTyping) {
      html += `
        <div class="message assistant typing">
          <div class="message-content">
            <span class="typing-dots"><span>.</span><span>.</span><span>.</span></span>
          </div>
        </div>
      `;
    }

    container.innerHTML = html;
    container.scrollTop = container.scrollHeight;
  }

  function renderMessage(msg) {
    const cls = msg.role === 'user' ? 'user' : 'assistant';
    const routeCls = msg.route ? ` message-route-${msg.route}` : '';
    const content = formatText(msg.content || '');
    return `<div class="message ${cls}${routeCls}"><div class="message-content">${content}</div></div>`;
  }

  /**
   * Simple markdown-like formatting:
   *  - **bold**
   *  - `inline code`
   *  - newlines -> <br>
   *  - escape HTML first for safety
   */
  function formatText(text) {
    // Escape HTML
    text = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    // Bold: **text**
    text = text.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');

    // Inline code: `text`
    text = text.replace(/`(.*?)`/g, '<code>$1</code>');

    // Newlines
    text = text.replace(/\n/g, '<br>');

    return text;
  }

  function setTypingState(active) {
    isTyping = active;
    renderMessages(State().get('chatMessages'));
  }

  function derivePendingContext(response, proposedActions) {
    const context = response.context || (response.data && response.data.context) || {};
    if (context.workflow || context.actionType) {
      return context;
    }

    if (proposedActions.length === 1 && proposedActions[0].type) {
      return {
        actionType: proposedActions[0].type,
        args: proposedActions[0].args || window.SessionPilot.PendingActions.extractActionArgs(proposedActions[0])
      };
    }

    return context;
  }

  const WAITING_HINT = 'Nothing has run yet. Use the buttons below, or type "yes" or "cancel".';
  // After a check, which has run, what waits is the change it offers.
  const OFFER_HINT = 'Nothing has been changed. To make the change below, use the buttons or type "yes" or "cancel".';

  /**
   * A typed "yes" or "cancel" answers the proposal on screen. Returns false when
   * nothing is waiting or the message is something else.
   */
  async function answerPending(message) {
    const pending = State().get('pendingActions');
    if (!pending || !pending.actions || pending.actions.length === 0) return false;

    const reply = await PendingActions().interpretReply(message, { typed: true });
    if (reply === 'none') return false;

    if (PendingActions().isRunning(pending)) {
      State().addChatMessage('assistant', reply === 'cancel'
        ? 'That is already running, so it can\'t be cancelled here.'
        : 'That is already running.');
      return true;
    }

    if (reply === 'cancel') {
      PendingActions().cancel('Okay, cancelled.');
      return true;
    }

    try {
      await PendingActions().execute(pending, {
        label: (pending.context && (pending.context.workflow || pending.context.actionType)) || 'Typed confirmation'
      });
    } catch (error) {
      console.error('Typed confirmation failed:', error);
      State().addChatMessage('assistant', 'I could not complete that. Check that the server is running.');
    }
    return true;
  }

  async function sendMessage(message, options = {}) {
    const trimmed = (message || '').trim();
    if (!trimmed) return null;

    if (options.echoUser !== false) {
      State().addChatMessage('user', trimmed, {
        source: options.source || 'text'
      });
    }

    pendingRequestCount += 1;
    setTypingState(true);

    try {
      const response = await API().sendChat(trimmed, {
        source: options.source || 'text',
        ...(options.chain && options.chain.length ? { chain: options.chain } : {})
      });

      if (response.ok !== false) {
        const proposedActions = response.proposedActions || (response.data && response.data.proposedActions) || [];
        // Nothing has run yet when a reply arrives, so it never says "Done".
        const assistantMsg = response.message || (response.data && response.data.message)
          || (proposedActions.length ? 'Here is what I would do. Nothing has run yet.' : 'The reply came back empty. Try again?');
        const context = response.context || (response.data && response.data.context) || {};
        const responseRoute = (response.context && response.context.route) || null;
        const requiresConfirmation = response.requiresConfirmation != null
          ? response.requiresConfirmation
          : (response.data && response.data.requiresConfirmation);
        const typed = (options.source || 'text') === 'text';
        const inChain = typeof options.collectPending === 'function';
        // A typed "stop", "arm the vocal" or "mute the drums" runs at once (the server
        // marks these). Its one reply is the result, so it never says more than happened.
        const instant = typed && !inChain && Boolean(context.instant) && !requiresConfirmation && proposedActions.length === 1;
        const waits = typed && !inChain && !instant && !options.autoExecuteSafeActions && proposedActions.length > 0;

        if (!instant) {
          State().addChatMessage('assistant', waits ? `${assistantMsg}\n\n${context.check ? OFFER_HINT : WAITING_HINT}` : assistantMsg, {
            actions: proposedActions,
            route: responseRoute
          });
        }

        if (proposedActions.length > 0) {
          const pending = {
            actions: proposedActions,
            context: derivePendingContext(response, proposedActions),
            requiresConfirmation,
            // Multi-step agent plans (N>1) are rendered/executed as a single
            // ordered unit; single-action responses keep the existing path.
            isPlan: proposedActions.length > 1
          };

          if (instant) {
            if (context.notice) State().addChatMessage('assistant', context.notice);
            const result = await PendingActions().execute(pending, {
              label: proposedActions[0].label || proposedActions[0].type,
              successMessage: context.doneMessage,
              keepWaiting: true
            });
            response.clientExecuted = Boolean(result && result.ok !== false);
          } else if (inChain) {
            // One part of a typed "… then …" chain: the caller gathers every
            // part into a single plan instead of each part replacing the last.
            options.collectPending(pending);
          } else if (options.autoExecuteSafeActions && !requiresConfirmation) {
            const label = (pending.context && (pending.context.workflow || pending.context.actionType)) || 'Voice command';
            if (pending.isPlan && !(pending.context && pending.context.workflow)) {
              // Run every step in order via the sequential plan executor so
              // steps after the first aren't silently dropped. (A workflow's
              // steps are a preview; the workflow itself runs below.)
              const planResult = await window.SessionPilot.ActionQueue.executePlan(pending.actions, { label });
              // "Play from the chorus" leaves a waiting proposal where it is, like "play".
              if (!context.doneMessage) State().set('pendingActions', []);
              const doneWords = planResult && planResult.ok !== false && PendingActions().planDoneMessage(pending, planResult);
              if (doneWords) State().addChatMessage('assistant', doneWords);
              if (window.SessionPilot.WS) window.SessionPilot.WS.refresh();
              // Lets a spoken chain know whether this part ran before it goes on.
              response.clientExecuted = Boolean(planResult && planResult.ok !== false);
              response.stepsRun = planSteps(pending);
              if (planResult && planResult.ok === false) {
                const failedStep = typeof planResult.failedAt === 'number' ? planResult.failedAt + 1 : '?';
                State().addChatMessage(
                  'assistant',
                  `Stopped at step ${failedStep} of ${pending.actions.length}: ${planResult.error || 'unknown error'}`
                );
              }
            } else {
              const result = await PendingActions().execute(pending, { label, successMessage: context.doneMessage, keepWaiting: !(pending.context && pending.context.workflow) });
              response.clientExecuted = Boolean(result && result.ok !== false);
              response.stepsRun = planSteps(pending);
            }
          } else {
            State().set('pendingActions', pending);
          }
        }
      } else {
        State().addChatMessage('assistant', 'Sorry, something went wrong. Try again?');
      }

      return response;
    } catch (e) {
      console.error('Chat send error:', e);
      State().addChatMessage('assistant', 'Connection issue. Is the server running?');
      throw e;
    } finally {
      pendingRequestCount = Math.max(0, pendingRequestCount - 1);
      setTypingState(pendingRequestCount > 0);
    }
  }

  function enqueue(work) {
    queued += 1;
    sendQueue = sendQueue
      .catch(() => null)
      .then(work)
      .finally(() => { queued -= 1; });
    return sendQueue;
  }

  function queueMessage(message, options = {}) {
    return enqueue(() => sendMessage(message, options));
  }

  function splitChainedCommands(message) {
    // A stated preference ("my hook workflow is comp then tune", "remember that I
    // comp then tune") is one sentence, not two commands.
    if (/^\s*(?:(?:please\s+)?remember\s+that\b|my\s+(?:hook|chorus)\s+workflow\b)/i.test(message) ||
        /\bmy\s+(?:hook|chorus|punch[- ]in|naming|track)\s+(?:workflow|style|convention|format)\s+is\b/i.test(message) ||
        /\balways\s+(?:track|use|prefer|do|record|start|keep)\b/i.test(message)) {
      return [message.trim()];
    }
    // A question ("should I arm the track then hit record?") asks for advice. It
    // is answered as a whole, never cut into commands.
    const router = window.SessionPilot.VoiceRouter;
    if (router && typeof router.isQuestion === 'function' && router.isQuestion(message)) {
      return [message.trim()];
    }
    // Split on " then ", " and then ", ", then " for sequential commands. "then"
    // must be a whole word: "lengthen the loop" is one command.
    const parts = message
      .split(/\s*(?:,\s*)?(?:\band\s+)?\bthen\b[\s,]+/i)
      .map(s => s.trim())
      .filter(Boolean);
    // "Okay then, mute the drums" is one command with a lead-in, not a chain.
    if (parts.length > 1 && /^(?:ok(?:ay)?|all\s?right|right|so|now|well|cool|great|good|yeah|yes|and|um+|uh+)[\s,.!]*$/i.test(parts[0])) {
      parts.shift();
    }
    return parts;
  }

  const RISK_ORDER = { low: 0, medium: 1, high: 2 };

  // What one part of a chain would run if it were confirmed on its own.
  function planSteps(pending) {
    const context = pending.context || {};
    const actions = pending.actions || [];

    if (context.workflow) {
      const riskLevel = actions.reduce((worst, action) => {
        const risk = action.riskLevel || 'low';
        return (RISK_ORDER[risk] || 0) > (RISK_ORDER[worst] || 0) ? risk : worst;
      }, 'low');
      return [{
        type: 'runWorkflow',
        workflow: context.workflow,
        args: context.args || {},
        label: `Run workflow: ${context.workflow}`,
        riskLevel
      }];
    }

    if (actions.length > 1) {
      return actions.slice();
    }

    const payload = PendingActions().buildExecutePayload(pending);
    if (!payload) return [];
    const [action] = actions;
    return [{
      type: payload.actionType,
      args: payload.args,
      label: (action && action.label) || payload.actionType,
      description: (action && action.description) || '',
      riskLevel: (action && action.riskLevel) || 'low'
    }];
  }

  /**
   * A typed "… then …" chain. Each part is sent to the server in order and its
   * proposed action is gathered into one plan, so confirming runs every step in
   * the order typed. A part that proposes nothing (a "which track?" reply, a
   * question) ends the chain there: later parts are not sent, because they were
   * meant to follow it.
   */
  async function sendChain(parts) {
    const collected = [];
    for (let i = 0; i < parts.length; i += 1) {
      let partPending = null;
      try {
        await sendMessage(parts[i], {
          source: 'text',
          echoUser: false,
          // "… then mute it": the server reads each part after the steps before it.
          chain: collected.flatMap(planSteps),
          collectPending: (pending) => { partPending = pending; }
        });
      } catch (e) {
        break;
      }

      if (!partPending) {
        const rest = parts.slice(i + 1);
        if (rest.length > 0) {
          State().addChatMessage(
            'assistant',
            `I stopped the chain at "${parts[i]}", so I did not go on to "${rest.join('" then "')}".`
          );
        }
        break;
      }
      collected.push(partPending);
    }

    if (collected.length === 0) return;

    State().addChatMessage('assistant', WAITING_HINT);

    if (collected.length === 1) {
      State().set('pendingActions', collected[0]);
      return;
    }

    const steps = collected.flatMap(planSteps);
    State().set('pendingActions', {
      actions: steps,
      context: {},
      requiresConfirmation: collected.some(pending => Boolean(pending.requiresConfirmation)),
      isPlan: true
    });
  }

  function handleSend() {
    const input = document.getElementById('chat-input');
    const message = input.value.trim();
    if (!message) return;

    if (message.length > MAX_MESSAGE_LENGTH) {
      State().addChatMessage('assistant', `That message is too long to send. The limit is ${MAX_MESSAGE_LENGTH} characters.`);
      return;
    }

    input.value = '';
    input.focus();
    State().addChatMessage('user', message, { source: 'text' });

    // Queue behind anything already being sent: the proposal a "yes" answers may
    // still be on its way.
    const answer = () => enqueue(async () => {
      if (await answerPending(message)) return null;
      const parts = splitChainedCommands(message);
      return parts.length > 1 ? sendChain(parts) : sendMessage(message, { source: 'text', echoUser: false });
    });

    // "Cancel" or "yes" typed while a confirmed proposal is still running: the queue
    // is busy with that run, so answer now instead of after it has finished.
    const current = State().get('pendingActions');
    const runningReply = () => {
      if (!(current && PendingActions().isRunning(current))) return false;
      const reply = window.SessionPilot.VoiceRouter.interpretPendingReply(message, { typed: true });
      if (reply === 'none') return false;
      State().addChatMessage('assistant', reply === 'cancel'
        ? 'That is already running, so it can\'t be cancelled here.'
        : 'That is already running.');
      return true;
    };
    if (!isStop(message) && runningReply()) return;

    // "Stop" never waits behind a reply Claude is still working on.
    const sent = queued > 0 && isStop(message)
      ? PendingActions().transportRolling().then((rolling) => (rolling ? PendingActions().stopTransport() : (runningReply() ? null : answer())))
      : answer();
    // sendMessage has already said so; a "stop" sent on its own has not.
    sent.catch((error) => {
      console.error('Sending failed:', error);
      if (isStop(message)) State().addChatMessage('assistant', 'I could not stop the transport. Is the server running?');
    });
  }

  function init() {
    State().on('chatMessages', renderMessages);

    const sendBtn = document.getElementById('chat-send');
    const chatInput = document.getElementById('chat-input');

    if (sendBtn) {
      sendBtn.addEventListener('click', handleSend);
    }

    if (chatInput) {
      chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          handleSend();
        }
      });
    }

    // Welcome message (only if no restored chat history)
    const existing = State().get('chatMessages');
    if (!existing || existing.length === 0) {
      State().addChatMessage(
        'assistant',
        "Hey! I'm your session engineer. I can set up vocal tracks, prepare punch-ins, troubleshoot monitoring issues, and help organize your session.\n\nWhat are we working on?"
      );
    } else {
      // Re-render restored messages
      renderMessages(existing);
    }
  }

  return { init, sendMessage: queueMessage, splitChainedCommands, planSteps, isStop };
})();
