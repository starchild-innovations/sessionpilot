const { v4: uuidv4 } = require('uuid');

// The REAPER script starts REAPER's own "render with the most recent settings" action.
// Format, sample rate, bit depth, folder and stems all come from REAPER's Render window.
const SETTINGS_NOTE = 'With REAPER connected, this uses the settings last used in REAPER\'s Render window (format, sample rate, bit depth, folder).';
const STEMS_NOTE = `${SETTINGS_NOTE} For stems, set Source to stems there first.`;

module.exports = {
  name: 'exportBounce',
  description: 'Render the project with the render settings already set in REAPER.',

  async preview(bridge, args = {}) {
    const mode = args.mode || 'mix'; // 'mix', 'stems', or 'all'

    // Gather project info
    let project = {};
    try {
      const projResult = await bridge.getProjectSummary();
      project = projResult.data || {};
    } catch (_e) { /* ok */ }

    let tracks = [];
    try {
      const tracksResult = await bridge.listTracks();
      tracks = tracksResult.data || [];
    } catch (_e) { /* ok */ }

    let diskInfo = {};
    try {
      const diskResult = await bridge.getDiskSpace();
      diskInfo = diskResult.data || {};
    } catch (_e) { /* ok */ }

    const projectName = project.projectName || project.name || 'Untitled';

    const proposedActions = [];
    const checklist = [];

    checklist.push(`Project: "${projectName}"`);
    checklist.push('Settings: the ones last used in REAPER\'s Render window');

    if (mode === 'mix' || mode === 'all') {
      proposedActions.push({
        id: uuidv4(),
        type: 'renderProject',
        label: 'Render the full mix',
        description: SETTINGS_NOTE,
        riskLevel: 'high',
        requiresConfirmation: true,
        args: {}
      });
      checklist.push('Render full mix');
    }

    if (mode === 'stems' || mode === 'all') {
      proposedActions.push({
        id: uuidv4(),
        type: 'renderStems',
        label: 'Render stems',
        description: STEMS_NOTE,
        riskLevel: 'high',
        requiresConfirmation: true,
        args: { stemTracks: tracks.map(t => t.name) }
      });
      checklist.push('Render stems');
    }

    // Disk space check
    const freeGB = diskInfo.availableGB || diskInfo.freeGB;
    if (freeGB) {
      checklist.push(`Disk space: ${freeGB.toFixed(1)} GB available`);
      if (freeGB < 5) {
        checklist.push('WARNING: Low disk space — consider freeing space before rendering');
      }
    }

    return {
      workflow: 'exportBounce',
      summary: `Export "${projectName}" (${mode === 'all' ? 'mix and stems' : mode}). ${mode === 'mix' ? SETTINGS_NOTE : STEMS_NOTE}`,
      requiresConfirmation: true,
      proposedActions,
      checklist,
      expectedOutcome: 'REAPER renders the project with its current render settings.'
    };
  },

  async execute(bridge, args = {}) {
    const executedActions = [];
    const mode = args.mode || 'mix';

    let project = {};
    try {
      const projResult = await bridge.getProjectSummary();
      project = projResult.data || {};
    } catch (_e) { /* ok */ }

    if (mode === 'mix' || mode === 'all') {
      try {
        const result = await bridge.renderProject({});
        executedActions.push({ action: 'renderProject', ...(result.ok === false ? { note: 'Not confirmed' } : {}) });
      } catch (err) {
        executedActions.push({
          action: 'renderProject',
          note: 'Failed: ' + err.message
        });
      }
    }

    if (mode === 'stems' || mode === 'all') {
      let stemTracks = args.stemTracks;
      if (!stemTracks) {
        try {
          const tracksResult = await bridge.listTracks();
          stemTracks = (tracksResult.data || []).map(t => t.name);
        } catch (_e) {
          stemTracks = [];
        }
      }

      try {
        const result = await bridge.renderStems({ stemTracks });
        executedActions.push({ action: 'renderStems', ...(result.ok === false ? { note: 'Not confirmed' } : {}) });
      } catch (err) {
        executedActions.push({
          action: 'renderStems',
          note: 'Failed: ' + err.message
        });
      }
    }

    const projectName = project.projectName || project.name || 'Untitled';

    return {
      workflow: 'exportBounce',
      summary: `Asked for the render of "${projectName}" with REAPER's current render settings. Check the file in REAPER's render folder.`,
      requiresConfirmation: false,
      proposedActions: [],
      checklist: executedActions.map(a => `${a.action}: ${a.note || 'started'}`),
      expectedOutcome: 'The rendered file is in the folder set in REAPER\'s Render window.',
      executedActions
    };
  }
};
