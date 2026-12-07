const { v4: uuidv4 } = require('uuid');

// A session that already has a "Lead Vocal" track gets that track armed and
// monitored, instead of a second "Lead Vocal". Only the exact name counts:
// "Lead Vocal Double" or "Lead Vocals Bus" are other tracks.
const LEAD_NAME = 'Lead Vocal';

async function findLeadVocal(bridge) {
  let result;
  try {
    result = await bridge.listTracks();
  } catch {
    return null;
  }
  const tracks = (result && result.ok !== false && Array.isArray(result.data)) ? result.data : [];
  return tracks.find((t) => t && typeof t.name === 'string' && t.name.trim().toLowerCase() === LEAD_NAME.toLowerCase()) || null;
}

function outcome(existing) {
  return existing
    ? {
      summary: `Use the existing "${existing.name}" track, armed and ready to record.`,
      expectedOutcome: `"${existing.name}" armed with monitoring enabled; no new track`
    }
    : {
      summary: 'Set up a lead vocal track, armed and ready to record.',
      expectedOutcome: 'One armed lead vocal track with monitoring enabled'
    };
}

module.exports = {
  name: 'setupLeadVocal',
  description: 'Arm and monitor the "Lead Vocal" track, creating it only if the session has none.',

  async preview(bridge, args = {}) {
    const existing = await findLeadVocal(bridge);
    const trackArgs = existing ? { trackId: existing.id } : {};
    const proposedActions = [];

    if (!existing) {
      proposedActions.push({
        id: uuidv4(),
        type: 'createTrack',
        label: 'Create Lead Vocal track',
        description: 'Create a new track named "Lead Vocal" with color #e74c3c.',
        riskLevel: 'low',
        requiresConfirmation: false,
        args: { name: LEAD_NAME, color: '#e74c3c' }
      });
    }
    proposedActions.push(
      {
        id: uuidv4(),
        type: 'armTrack',
        label: existing ? `Arm "${existing.name}" for recording` : 'Arm the track for recording',
        description: existing
          ? `Arm the existing "${existing.name}" track so it is ready to receive input.`
          : 'Arm the Lead Vocal track so it is ready to receive input.',
        riskLevel: 'low',
        requiresConfirmation: false,
        args: { ...trackArgs }
      },
      {
        id: uuidv4(),
        type: 'toggleMonitoring',
        label: 'Enable input monitoring',
        description: 'Turn on input monitoring so the vocalist can hear themselves.',
        riskLevel: 'low',
        requiresConfirmation: false,
        args: { ...trackArgs, enabled: true }
      }
    );

    if (args.loadTemplate) {
      proposedActions.push({
        id: uuidv4(),
        type: 'loadTrackTemplate',
        label: 'Load "Lead Vocal Starter" template',
        description: 'Apply the Lead Vocal Starter track template with preconfigured FX chain.',
        riskLevel: 'medium',
        requiresConfirmation: false,
        args: { ...trackArgs, templateName: 'Lead Vocal Starter' }
      });
    }

    return {
      workflow: 'setupLeadVocal',
      ...outcome(existing),
      requiresConfirmation: false,
      proposedActions,
      checklist: null
    };
  },

  async execute(bridge, args = {}) {
    const existing = await findLeadVocal(bridge);
    let trackId;
    if (existing) {
      trackId = existing.id;
    } else {
      const trackResult = await bridge.createTrack({ name: LEAD_NAME, color: '#e74c3c' });
      trackId = trackResult && trackResult.data && trackResult.data.id;
    }
    await bridge.armTrack({ trackId });
    await bridge.toggleMonitoring({ trackId, enabled: true });

    if (args.loadTemplate) {
      await bridge.loadTrackTemplate({ trackId, templateName: 'Lead Vocal Starter' });
    }

    return {
      workflow: 'setupLeadVocal',
      ...outcome(existing),
      requiresConfirmation: false,
      proposedActions: [],
      checklist: null,
      reusedTrackId: existing ? existing.id : null
    };
  }
};
