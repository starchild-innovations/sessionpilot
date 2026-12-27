const { v4: uuidv4 } = require('uuid');
const trackWords = require('./trackWords');

module.exports = {
  name: 'setupHeadphoneMix',
  description: 'Create a cue/headphone mix send with reverb so the artist hears a polished signal while recording dry.',

  async preview(bridge, args = {}) {
    const trackLabel = await trackWords(bridge, args.trackId, 'the selected vocal track');
    const reverbPlugin = args.reverb || 'ReaVerbate';
    const sendVolume = Number.isFinite(args.volume) ? args.volume : 0.5;
    const sendVolumeDb = sendVolume === 1 ? '0dB' : sendVolume >= 0.5 ? '-6dB' : `-${Math.round(-20 * Math.log10(sendVolume))}dB`;

    const proposedActions = [
      {
        id: uuidv4(),
        type: 'createTrack',
        label: 'Create "Cue Mix" bus track',
        description: 'Create a new bus track named "Cue Mix" with color #3498db for headphone routing.',
        riskLevel: 'low',
        requiresConfirmation: true,
        args: { name: 'Cue Mix', color: '#3498db' }
      },
      {
        id: uuidv4(),
        type: 'loadFx',
        label: `Add ${reverbPlugin} to Cue Mix bus`,
        description: `Load ${reverbPlugin} on the Cue Mix bus so the artist hears a polished signal in headphones.`,
        riskLevel: 'medium',
        requiresConfirmation: true,
        args: { fxName: reverbPlugin }
      },
      {
        id: uuidv4(),
        type: 'createSend',
        label: `Create send from ${trackLabel} to Cue Mix`,
        description: `Route audio from ${trackLabel} to the Cue Mix bus for headphone monitoring.`,
        riskLevel: 'low',
        requiresConfirmation: true,
        args: { sourceTrackId: args.trackId || null, destTrackName: 'Cue Mix' }
      },
      {
        id: uuidv4(),
        type: 'setSendVolume',
        label: `Set send volume to ${sendVolumeDb}`,
        description: `Set the send level to ${sendVolumeDb} (${sendVolume}) so the cue mix sits comfortably without clipping.`,
        riskLevel: 'low',
        requiresConfirmation: false,
        args: { volume: sendVolume }
      }
    ];

    return {
      workflow: 'setupHeadphoneMix',
      summary: `Set up a headphone cue mix: a "Cue Mix" track with ${reverbPlugin}, and a send from ${trackLabel} at ${sendVolumeDb}. If the reverb can't be loaded for you, I'll say so.`,
      requiresConfirmation: true,
      proposedActions,
      checklist: [
        'Create Cue Mix bus track',
        `Add ${reverbPlugin} reverb to cue bus`,
        'Create send from vocal track to cue bus',
        `Set send volume to ${sendVolumeDb}`,
        'Note: The artist will hear reverb in headphones but the recording stays dry'
      ],
      expectedOutcome: `Cue mix bus with ${reverbPlugin} and send at ${sendVolumeDb} from vocal track. Recording stays dry.`
    };
  },

  async execute(bridge, args = {}) {
    const executedActions = [];
    const reverbPlugin = args.reverb || 'ReaVerbate';
    const sendVolume = Number.isFinite(args.volume) ? args.volume : 0.5;

    // The track to send from is the one selected now. Find it before the Cue Mix
    // track is made: REAPER selects a new track, and the send must not start there.
    const selectedTrackResult = await bridge.getSelectedTrack();
    const sourceTrack = selectedTrackResult && selectedTrackResult.data;
    const sourceTrackId = args.trackId || (sourceTrack && sourceTrack.id) || null;
    const sourceName = (sourceTrack && !args.trackId && sourceTrack.name) || 'the vocal track';

    // Create the Cue Mix bus track
    const cueBusResult = await bridge.createTrack({ name: 'Cue Mix', color: '#3498db' });
    const cueBusId = cueBusResult.data && cueBusResult.data.id;
    executedActions.push({ action: 'createTrack', trackId: cueBusId, name: 'Cue Mix' });

    // Load the reverb on the cue bus. Not every bridge can (the REAPER script
    // can't load plugin chains yet), so say plainly when it didn't happen.
    let reverbLoaded = false;
    try {
      const fx = await bridge.loadFxChain({ trackId: cueBusId, fxChainName: reverbPlugin });
      reverbLoaded = !!(fx && fx.ok !== false);
    } catch (err) {
      reverbLoaded = false;
    }
    executedActions.push(reverbLoaded
      ? { action: 'loadFx', trackId: cueBusId, fxName: reverbPlugin }
      : { action: 'loadFx', trackId: cueBusId, fxName: reverbPlugin, note: `Could not load ${reverbPlugin}: add a reverb to the Cue Mix track yourself` });

    // Create the send from the vocal track to the cue bus
    let sendMade = false;
    if (sourceTrackId && cueBusId && sourceTrackId !== cueBusId) {
      const send = await bridge.createSend({ fromTrackId: sourceTrackId, toTrackId: cueBusId, volume: sendVolume });
      sendMade = !!(send && send.ok !== false);
    }
    executedActions.push(sendMade
      ? { action: 'createSend', sourceTrackId, destTrackId: cueBusId, volume: sendVolume }
      : { action: 'createSend', sourceTrackId, destTrackId: cueBusId, note: 'No send was made' });

    // Back to the track that was selected: the next command or take belongs there, not on the bus.
    if (cueBusId && sourceTrack && sourceTrack.id) await bridge.selectTrack({ trackId: sourceTrack.id });

    const sendPart = sendMade
      ? `"${sourceName}" now sends to it.`
      : 'No send was made: select the vocal track and add a send to "Cue Mix" in the REAPER routing window.';
    const reverbPart = reverbLoaded
      ? `${reverbPlugin} is on the Cue Mix track, so the headphones get reverb while the recording stays dry.`
      : `I couldn't add ${reverbPlugin} for you, so the cue mix has no reverb yet: add one to the Cue Mix track in REAPER.`;

    return {
      workflow: 'setupHeadphoneMix',
      summary: `Created a "Cue Mix" track. ${sendPart} ${reverbPart}`,
      requiresConfirmation: true,
      proposedActions: [],
      checklist: [
        'Create Cue Mix bus track',
        reverbLoaded ? `Add ${reverbPlugin} reverb to cue bus` : `Reverb not added: add one to the Cue Mix track yourself`,
        sendMade ? 'Create send from vocal track to cue bus' : 'Send not made: add it in REAPER',
        `Set send volume to ${sendVolume}`
      ],
      expectedOutcome: reverbLoaded
        ? `Cue mix bus with ${reverbPlugin} and a send from the vocal track. Recording stays dry.`
        : 'Cue mix bus with a send from the vocal track. Add a reverb to it yourself.',
      // The reverb not loading is reported in the summary above, not as a failed workflow.
      handledFailures: ['loadFxChain'],
      executedActions
    };
  }
};
