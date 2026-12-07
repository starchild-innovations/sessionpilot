const { v4: uuidv4 } = require('uuid');

const COLOR_MAP = {
  lead: '#e74c3c',
  doubleLeft: '#e67e22',
  doubleRight: '#f39c12',
  adlib: '#9b59b6',
  folder: '#2ecc71'
};

function classifyVocalTrack(name) {
  const lower = String(name || '').toLowerCase();
  // Whole words only: every "double" has an "l" in it.
  if (lower.includes('double') && /\b(?:l|left)\b/.test(lower)) return 'doubleLeft';
  if (lower.includes('double') && /\b(?:r|right)\b/.test(lower)) return 'doubleRight';
  if (lower.includes('double')) return 'doubleLeft';
  if (lower.includes('adlib')) return 'adlib';
  if (lower.includes('lead') || lower.includes('main vocal') || lower.includes('lead vocal')) return 'lead';
  if (lower.includes('vocal') || lower.includes('vox')) return 'lead';
  return null;
}

function isFolderOrBus(name) {
  // A vocal bus or folder only: "Drums Bus" is not a vocal track and keeps its colour.
  const lower = String(name || '').toLowerCase().trim();
  if (lower === 'vocals' || lower === 'vox') return true;
  return /\b(?:vocals?|vox|bgv|backing vocals?)\b/.test(lower) && /\b(?:bus|folder|group)\b/.test(lower);
}

module.exports = {
  name: 'colorCodeVocals',
  description: 'Color-code vocal tracks for easy visual identification by role.',

  async preview(bridge, args = {}) {
    const tracksResult = await bridge.listTracks();
    const tracks = tracksResult.data || [];
    const proposedActions = [];

    for (const track of tracks) {
      if (isFolderOrBus(track.name)) {
        proposedActions.push({
          id: uuidv4(),
          type: 'setTrackColor',
          label: `Color "${track.name}" as vocal bus/folder`,
          description: `Set "${track.name}" to green (${COLOR_MAP.folder}).`,
          riskLevel: 'low',
          requiresConfirmation: false,
          args: { trackId: track.id, color: COLOR_MAP.folder }
        });
        continue;
      }

      const role = classifyVocalTrack(track.name);
      if (!role) continue;

      const color = COLOR_MAP[role];
      const roleLabels = {
        lead: 'lead vocal (red)',
        doubleLeft: 'double left (orange)',
        doubleRight: 'double right (yellow-orange)',
        adlib: 'adlib (purple)'
      };

      proposedActions.push({
        id: uuidv4(),
        type: 'setTrackColor',
        label: `Color "${track.name}" as ${roleLabels[role]}`,
        description: `Set "${track.name}" color to ${color}.`,
        riskLevel: 'low',
        requiresConfirmation: false,
        args: { trackId: track.id, color }
      });
    }

    return {
      workflow: 'colorCodeVocals',
      summary: 'Color-code vocal tracks for easy visual identification.',
      requiresConfirmation: false,
      proposedActions,
      checklist: null,
      expectedOutcome: 'Vocal tracks color-coded by role: lead (red), doubles (orange/yellow), adlibs (purple).'
    };
  },

  async execute(bridge, args = {}) {
    const tracksResult = await bridge.listTracks();
    const tracks = tracksResult.data || [];
    const colored = [];

    for (const track of tracks) {
      if (isFolderOrBus(track.name)) {
        await bridge.setTrackColor({ trackId: track.id, color: COLOR_MAP.folder });
        colored.push({ name: track.name, color: COLOR_MAP.folder });
        continue;
      }

      const role = classifyVocalTrack(track.name);
      if (!role) continue;

      const color = COLOR_MAP[role];
      await bridge.setTrackColor({ trackId: track.id, color });
      colored.push({ name: track.name, color });
    }

    return {
      workflow: 'colorCodeVocals',
      summary: 'Color-code vocal tracks for easy visual identification.',
      requiresConfirmation: false,
      proposedActions: [],
      checklist: null,
      expectedOutcome: 'Vocal tracks color-coded by role: lead (red), doubles (orange/yellow), adlibs (purple).'
    };
  }
};
