const workflows = {
  setupLeadVocal: require('./setupLeadVocal'),
  setupLeadDoubleAdlib: require('./setupLeadDoubleAdlib'),
  preparePunchIn: require('./preparePunchIn'),
  organizeSessionTracks: require('./organizeSessionTracks'),
  colorCodeVocals: require('./colorCodeVocals'),
  diagnoseMonitoringIssue: require('./diagnoseMonitoringIssue'),
  diagnoseLowInputIssue: require('./diagnoseLowInputIssue'),
  setupHeadphoneMix: require('./setupHeadphoneMix'),
  compTakes: require('./compTakes'),
  roughMix: require('./roughMix'),
  markSongStructure: require('./markSongStructure'),
  sessionNotes: require('./sessionNotes'),
  preflightCheck: require('./preflightCheck'),
  quickPunchLoop: require('./quickPunchLoop'),
  manageFxChain: require('./manageFxChain'),
  batchRecording: require('./batchRecording'),
  exportBounce: require('./exportBounce')
};

const CONFIRM_FIRST = new Set([
  'organizeSessionTracks', 'setupLeadDoubleAdlib', 'setupHeadphoneMix', 'compTakes', 'roughMix',
  'manageFxChain', 'batchRecording', 'exportBounce'
]);

module.exports = {
  workflows,
  // Own names only: "constructor" and "toString" are not workflows.
  getWorkflow(name) { return typeof name === 'string' && Object.hasOwn(workflows, name) ? workflows[name] : null; },
  // requiresConfirmation: the workflows whose preview asks before it changes the session.
  // POST /api/actions/execute refuses these without confirmed:true (the page always sends it
  // once the user has said yes).
  listWorkflows() {
    return Object.keys(workflows).map(k => ({
      name: k,
      description: workflows[k].description,
      requiresConfirmation: CONFIRM_FIRST.has(k)
    }));
  }
};
