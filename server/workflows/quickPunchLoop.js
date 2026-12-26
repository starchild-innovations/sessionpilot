const { v4: uuidv4 } = require('uuid');
const trackWords = require('./trackWords');

const PRE_ROLL_BY_HAND = 'Pre-roll was not set: REAPER did not confirm it. To hear a lead-in, turn it on in REAPER, in the "Metronome and pre-roll settings" window (Options menu).';

module.exports = {
  name: 'quickPunchLoop',
  description: 'Loop a bar range for punch-in recording: sets the time selection and loop, arms the track and turns input monitoring on. Also asks REAPER for pre-roll and says so when REAPER did not confirm it.',

  async preview(bridge, args = {}) {
    const { startBar, endBar, trackId, preRollBeats = 4 } = args;
    const trackLabel = await trackWords(bridge, trackId);
    const step = (type, label, description, stepArgs) => ({
      id: uuidv4(), type, label, description, riskLevel: 'low', requiresConfirmation: false, args: stepArgs
    });

    const proposedActions = [
      step('setTimeSelection', `Set time selection: bars ${startBar}-${endBar}`,
        `Set the time selection to span from bar ${startBar} to bar ${endBar}.`, { startBar, endBar }),
      step('setLoopPoints', `Set loop points: bars ${startBar}-${endBar}`,
        `Turn on loop playback over bars ${startBar} to ${endBar}.`, { startBar, endBar }),
      step('enablePreRoll', `Ask for a ${preRollBeats}-beat pre-roll`,
        'So you hear a lead-in. If REAPER does not confirm it, I\'ll say so.', { beats: preRollBeats }),
      step('armTrack', `Arm ${trackLabel} for recording`,
        `Arm ${trackLabel} so it records on each pass.`, { trackId: trackId || null }),
      step('toggleMonitoring', `Enable monitoring on ${trackLabel}`,
        'Turn on input monitoring so you can hear yourself.', { trackId: trackId || null })
    ];

    return {
      workflow: 'quickPunchLoop',
      summary: `Punch loop over bars ${startBar}-${endBar}: set the loop, arm ${trackLabel}, turn monitoring on and ask REAPER for a ${preRollBeats}-beat pre-roll.`,
      requiresConfirmation: false,
      proposedActions,
      checklist: proposedActions.map((a) => a.label),
      expectedOutcome: 'Loop set and track armed. Press record when you\'re ready.'
    };
  },

  async execute(bridge, args = {}) {
    const executedActions = [];
    const { startBar, endBar, preRollBeats = 4 } = args;

    const selectedTrackResult = await bridge.getSelectedTrack();
    const trackId = args.trackId || (selectedTrackResult.data && selectedTrackResult.data.id);
    const trackLabel = await trackWords(bridge, trackId);

    // A step that fails is reported by the workflow service, except the pre-roll: the
    // loop is just as ready without it, so the summary says it is missing.
    const run = async (method, methodArgs) => {
      let result = null;
      try {
        result = await bridge[method](methodArgs);
      } catch (err) {
        result = { ok: false, errors: [err.message] };
      }
      const ok = Boolean(result) && result.ok !== false;
      executedActions.push({ action: method, ...methodArgs, ...(ok ? {} : { note: 'Failed: ' + ((result && result.errors && result.errors[0]) || 'refused') }) });
      return ok ? result : null;
    };

    await run('setTimeSelection', { startBar, endBar });
    await run('setLoopPoints', { startBar, endBar });
    const preRoll = await run('enablePreRoll', { enabled: true, beats: preRollBeats });
    // Older versions of the REAPER script answered "ok" without looking, so only a reply
    // that says it was confirmed counts.
    const preRollOn = Boolean(preRoll && preRoll.data && preRoll.data.confirmed === true);
    await run('armTrack', { trackId });
    await run('toggleMonitoring', { trackId, enabled: true });

    return {
      workflow: 'quickPunchLoop',
      summary: `Punch loop ready over bars ${startBar}-${endBar}: ${trackLabel} is armed with monitoring on${preRollOn ? `, and a ${preRollBeats}-beat pre-roll is set` : ''}. Press record when you're ready.${preRollOn ? '' : ` ${PRE_ROLL_BY_HAND}`}`,
      requiresConfirmation: false,
      proposedActions: [],
      checklist: [
        'Time selection set',
        'Loop enabled',
        preRollOn ? `Pre-roll set (${preRollBeats} beats)` : 'Pre-roll not set: turn it on in REAPER',
        'Track armed',
        'Monitoring on'
      ],
      expectedOutcome: 'Loop set and track armed.',
      handledFailures: ['enablePreRoll'],
      executedActions
    };
  }
};
