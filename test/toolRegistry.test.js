const { test } = require('node:test');
const assert = require('node:assert');
const { buildTools, EXCLUDED, sessionStateForAgent } = require('../server/services/toolRegistry');
const actions = require('../server/routes/actions');
const workflowService = require('../server/services/workflowService');

test('buildTools returns a non-empty tools array with schemas', () => {
  const { tools } = buildTools();
  assert.ok(Array.isArray(tools) && tools.length > 0);
  for (const t of tools) {
    assert.ok(t.name && t.description && t.input_schema, `bad tool: ${JSON.stringify(t)}`);
    assert.strictEqual(t.input_schema.type, 'object');
  }
});

test('read tools have execute(), write tools have toAction()', () => {
  const { byName } = buildTools();
  for (const [name, def] of Object.entries(byName)) {
    if (def.kind === 'read') assert.strictEqual(typeof def.execute, 'function', name);
    else if (def.kind === 'write') assert.strictEqual(typeof def.toAction, 'function', name);
    else assert.fail(`tool ${name} has invalid kind ${def.kind}`);
  }
});

test('every direct action and workflow has a write tool (parity)', () => {
  const { byName } = buildTools();
  const covered = new Set(Object.keys(byName));
  const missing = [];
  for (const a of actions.DIRECT_ACTION_NAMES || []) {
    if (!covered.has(a) && !EXCLUDED.has(a)) missing.push('action:' + a);
  }
  for (const w of workflowService.listWorkflows()) {
    const wname = 'workflow_' + w.name;
    if (!covered.has(wname) && !EXCLUDED.has(w.name)) missing.push('workflow:' + w.name);
  }
  assert.deepStrictEqual(missing, [], 'tools missing for: ' + missing.join(', '));
});

test('last tool carries cache_control', () => {
  const { tools } = buildTools();
  assert.deepStrictEqual(tools[tools.length - 1].cache_control, { type: 'ephemeral' });
});

test('resolveTrackId falls back to the selected track when nothing is supplied', async () => {
  const MockReaperBridge = require('../server/bridge/MockReaperBridge');
  const bridge = new MockReaperBridge();

  // Pick a real track and select it.
  const tracks = (await bridge.listTracks()).data;
  const target = tracks[2];
  await bridge.selectTrack({ trackId: target.id });

  // No trackId / trackIndex / target — should resolve to the selected track.
  const resolved = await actions.resolveTrackId(bridge, {});
  assert.strictEqual(resolved, target.id);

  // Reproduction of the original bug: muteTrack({}) previously errored with
  // "Track not found: null". With the fallback it now succeeds.
  const muteArgs = { trackId: await actions.resolveTrackId(bridge, {}), enabled: true };
  const result = await bridge.muteTrack(muteArgs);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.id, target.id);
});

test('get_session_state leaves out the project path and the full saved profile', async () => {
  const MockReaperBridge = require('../server/bridge/MockReaperBridge');
  const { buildSessionContext } = require('../server/services/contextBuilder');
  const bridge = new MockReaperBridge();
  const context = await buildSessionContext(bridge);
  context.userProfile = {
    genre: 'soul',
    notes: ['note one', 'note two', 'note three', 'private fourth note', 'private fifth note']
  };
  assert.ok(context.session.projectPath, 'mock bridge should report a project path');

  const out = sessionStateForAgent(context);
  const json = JSON.stringify(out);
  assert.ok(!('projectPath' in out.session));
  assert.ok(!json.includes(context.session.projectPath));
  assert.ok(!('userProfile' in out));
  assert.ok(!json.includes('private fourth note'));
  assert.match(out.preferences, /genre: soul/);
  assert.ok(Array.isArray(out.tracks) && out.tracks.length > 0, 'tracks are still sent');
  // The input context is not changed.
  assert.ok(context.session.projectPath && context.userProfile);
});

test('get_session_state leaves out paths that recent actions reported', async () => {
  const MockReaperBridge = require('../server/bridge/MockReaperBridge');
  const { buildSessionContext } = require('../server/services/contextBuilder');
  const bridge = new MockReaperBridge();
  const context = await buildSessionContext(bridge);
  const render = await bridge.renderProject({ outputPath: 'C:\\Users\\someone\\Music\\Song' });
  const stems = await bridge.renderStems({ outputPath: 'C:\\Users\\someone\\Music\\Stems' });
  context.recentActions = [
    { kind: 'execution', type: 'renderProject', result: render, ok: true },
    { kind: 'execution', type: 'renderStems', result: stems, ok: true },
    { kind: 'execution', type: 'setRecordPath', result: { ok: true, data: { recordingPath: '/Users/someone/Rec', trackName: 'Lead Vocal' } }, ok: true }
  ];
  assert.match(JSON.stringify(context.recentActions), /someone/, 'the mock reports the paths');

  const out = sessionStateForAgent(context);
  const json = JSON.stringify(out.recentActions);
  assert.ok(!json.includes('someone'), json);
  assert.strictEqual(out.recentActions.length, 3);
  assert.strictEqual(out.recentActions[0].type, 'renderProject');
  assert.match(json, /Lead Vocal/, 'other fields are kept');
  // The input context is not changed.
  assert.match(JSON.stringify(context.recentActions), /someone/);
});

test('get_session_state leaves out paths inside error text', async () => {
  const MockReaperBridge = require('../server/bridge/MockReaperBridge');
  const { buildSessionContext } = require('../server/services/contextBuilder');
  const context = await buildSessionContext(new MockReaperBridge());
  const luaError = 'C:/Users/someone/AppData/Roaming/REAPER/Scripts/SessionPilotBridge.lua:1588: attempt to index a nil value';
  context.warnings = [`markers: ${luaError}`];
  context.recentActions = [{ kind: 'execution', type: 'armTrack', ok: false, error: luaError }];
  const json = JSON.stringify(sessionStateForAgent(context));
  assert.ok(!json.includes('someone'), json);
  assert.match(json, /markers: <path>:1588: attempt to index a nil value/);
});

test('the get_session_state tool runs the filter', async () => {
  const MockReaperBridge = require('../server/bridge/MockReaperBridge');
  const { byName } = buildTools();
  const out = await byName.get_session_state.execute(new MockReaperBridge(), {});
  assert.ok(out.session && !('projectPath' in out.session));
  assert.ok(!('userProfile' in out));
});
