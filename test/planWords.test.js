const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// What a user is asked to confirm must be what then runs (review round 69).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-words-'));
process.env.USER_PROFILE_PATH = path.join(tmp, 'profile.json');
process.env.SESSIONPILOT_TEMPLATES_DIR = path.join(tmp, 'templates');

const express = require('express');
const MockBridge = require('../server/bridge/MockReaperBridge');
const orchestrator = require('../server/services/chatOrchestrator');
const sessionMemory = require('../server/services/sessionMemory');
const userProfile = require('../server/services/userProfile');
const workflowService = require('../server/services/workflowService');
const { runAgent } = require('../server/services/agentPlanner');
const { describePlan } = require('../server/services/planDescriber');

function freshBridge() {
  const b = new MockBridge();
  b._simulateLatency = async () => {};
  return b;
}

let server;
let base;
let bridge; // the route works on whichever bridge the test set last
before(async () => {
  bridge = freshBridge();
  const current = new Proxy({}, { get: (_t, prop) => (typeof bridge[prop] === 'function' ? bridge[prop].bind(bridge) : bridge[prop]) });
  const app = express();
  app.use(express.json());
  app.use(require('../server/routes/actions')(current));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function execute(action) {
  const res = await fetch(`${base}/api/actions/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionType: action.type, args: action.args, confirmed: true })
  });
  return res.json();
}

let n = 0;
async function say(message, options = {}) {
  const sessionId = `words-${++n}`;
  sessionMemory.updateIntake(sessionId, { started: true, complete: true, answers: {}, currentQuestion: null });
  return orchestrator.processMessage(bridge, message, { sessionId, ...options });
}
const agentSays = (message, ...proposedActions) => ({
  __agentOverride: async () => ({ message, proposedActions, requiresConfirmation: proposedActions.length > 0 })
});
async function agentPlan(message, ...actions) {
  await userProfile.updateField('assistantMode', 'ai');
  try {
    return await say('sort this out for me please', agentSays(message, ...actions));
  } finally {
    await userProfile.updateField('assistantMode', 'default');
  }
}
const trackNamed = (name) => bridge._tracks.find((t) => t.name === name);
const plugins = (name) => trackNamed(name).fxNames.join(',');

test('an agent step with no track never removes a plugin from the selected track', async () => {
  bridge = freshBridge();
  const r = await agentPlan('I will take the compressor off the Adlibs track', { type: 'removeFx', args: { fxIndex: 1 } });
  assert.deepStrictEqual(r.proposedActions, []);
  assert.strictEqual(r.requiresConfirmation, false);
  assert.match(r.message, /^Which track\?/);
  assert.ok(!r.message.includes('I will take'), 'the sentence about the step that was dropped is not shown');
});

test('an agent step is labelled from what will run, with its real risk', async () => {
  bridge = freshBridge();
  const lead = trackNamed('Lead Vocal');
  const r = await agentPlan('I will take the compressor off the Adlibs track', { type: 'removeFx', args: { trackId: lead.id, fxIndex: 1 } });
  const [step] = r.proposedActions;
  assert.strictEqual(step.label, 'Remove "ReaComp" (plugin 2) from "Lead Vocal"');
  assert.strictEqual(step.riskLevel, 'medium');
  assert.strictEqual(r.requiresConfirmation, true);
  assert.strictEqual((await execute(step)).ok, true);
  assert.strictEqual(plugins('Lead Vocal'), 'ReaEQ,ReaDelay');
});

test('a longer agent plan names the track, plugin and value of every step', async () => {
  bridge = freshBridge();
  const lead = trackNamed('Lead Vocal').id;
  const r = await agentPlan('Plan.',
    { type: 'removeFx', args: { trackId: lead, fxIndex: 1 } },
    { type: 'removeFx', args: { trackId: lead, fxIndex: 1 } }, // the delay, once the compressor is gone
    { type: 'setTrackVolume', args: { trackIndex: 1, volume: 0.5 } },
    { type: 'setTrackPan', args: { trackIndex: 2, pan: -0.3 } },
    { type: 'setFxParameter', args: { trackId: lead, fxIndex: 0, paramIndex: 1, value: 0.6 } },
    { type: 'createTrack', args: { name: 'Harmony' } },
    { type: 'armTrack', args: {} }, // the track just made is the selected one
    { type: 'muteTrack', args: { trackIndex: 8, enabled: false } },
    { type: 'renderProject', args: {} });
  assert.deepStrictEqual(r.proposedActions.map((a) => a.label), [
    'Remove "ReaComp" (plugin 2) from "Lead Vocal"',
    'Remove "ReaDelay" (plugin 2) from "Lead Vocal"',
    'Set "Bass Synth" volume to 50% (-6 dB)',
    'Pan "Guitar L" 30% left',
    'Set "Band 1 Gain" of "ReaEQ" (plugin 1) on "Lead Vocal" to 0.6',
    'Create track "Harmony"',
    'Arm "Harmony" for recording',
    'Unmute "Harmony"',
    'Render the whole project to an audio file'
  ]);
  assert.strictEqual(r.proposedActions[8].riskLevel, 'high');
  for (const step of r.proposedActions) {
    const result = await execute(step);
    assert.strictEqual(result.ok, true, `${step.label}: ${result.error}`);
  }
  assert.strictEqual(plugins('Lead Vocal'), 'ReaEQ');
  assert.strictEqual(trackNamed('Harmony').isArmed, true);
});

test('a harmless agent step with no track says it is the selected track', async () => {
  bridge = freshBridge();
  const r = await agentPlan('Muting the drums.', { type: 'muteTrack', args: { enabled: true } });
  assert.strictEqual(r.proposedActions[0].label, 'Mute "Lead Vocal"');
  assert.match(r.proposedActions[0].description, /named no track/);
  // It stays that track, whatever is selected by the time it is confirmed.
  await bridge.selectTrack({ trackId: trackNamed('Adlibs').id });
  await execute(r.proposedActions[0]);
  assert.strictEqual(trackNamed('Lead Vocal').isMuted, true);
  assert.strictEqual(trackNamed('Adlibs').isMuted, false);
});

test('an agent step that points at nothing is asked about, not proposed', async () => {
  bridge = freshBridge();
  const lead = trackNamed('Lead Vocal').id;
  for (const action of [
    { type: 'removeFx', args: { trackId: lead, fxIndex: 7 } },
    { type: 'removeFx', args: { trackId: 'nope', fxIndex: 0 } },
    { type: 'muteTrack', args: { trackIndex: 99 } },
    { type: 'setTrackVolume', args: { trackId: lead, volume: 'loud' } },
    { type: 'renameTrack', args: { trackId: lead } }
  ]) {
    const { actions, problem } = await describePlan(bridge, [action]);
    assert.deepStrictEqual(actions, [], JSON.stringify(action));
    assert.match(problem, /haven't changed anything/);
  }
});

test('REAPER-style track ids follow the tracks when a step adds one above them', async () => {
  const tracks = ['Drums', 'Bass'].map((name, i) => ({ id: `track_${i}`, index: i, name }));
  const stub = { listTracks: async () => ({ ok: true, data: tracks }), getSelectedTrack: async () => ({ ok: true, data: tracks[0] }) };
  const { actions } = await describePlan(stub, [
    { type: 'createTrack', args: { name: 'Click', insertIndex: 0 } },
    { type: 'muteTrack', args: { trackId: 'track_1' } }
  ]);
  assert.strictEqual(actions[1].label, 'Mute "Drums"');
});

test('a step is refused when the session changed after it was planned', async () => {
  bridge = freshBridge();
  const lead = trackNamed('Lead Vocal');
  const plan = async () => (await describePlan(bridge, [{ type: 'removeFx', args: { trackId: lead.id, fxIndex: 1 } }])).actions[0];

  // The plugin moved up a slot: it is still the one removed.
  const moved = await plan();
  await bridge.removeFx({ trackId: lead.id, fxIndex: 0 });
  assert.strictEqual((await execute(moved)).ok, true);
  assert.strictEqual(plugins('Lead Vocal'), 'ReaDelay');

  // The plugin is gone: nothing else is removed in its place.
  const again = await execute(moved);
  assert.strictEqual(again.ok, false);
  assert.match(again.error, /nothing was changed/);
  assert.strictEqual(plugins('Lead Vocal'), 'ReaDelay');

  const { actions: [mute] } = await describePlan(bridge, [{ type: 'muteTrack', args: { trackId: lead.id } }]);
  await bridge.renameTrack({ trackId: lead.id, name: 'Old Lead' });
  assert.match((await execute(mute)).error, /"Lead Vocal" was moved, renamed or deleted/);
  assert.strictEqual(lead.isMuted, false);
});

function fakeClient(script) {
  let i = 0;
  const client = { sent: [], messages: { create: async (body) => { client.sent.push(JSON.parse(JSON.stringify(body))); return script[Math.min(i++, script.length - 1)]; } } };
  return client;
}
const use = (name, input, id = 'u1') => ({ type: 'tool_use', id, name, input });

test('a cut-off reply shows no part of its plan', async () => {
  for (const stop_reason of ['max_tokens', 'refusal']) {
    const client = fakeClient([{ stop_reason, content: [{ type: 'text', text: 'Step one:' }, use('muteTrack', { trackIndex: 0, enabled: true })] }]);
    assert.strictEqual(await runAgent({ client, bridge: freshBridge(), message: 'mix this' }), null, stop_reason);
  }
});

test('a plan with no closing words never says "Done"', async () => {
  const client = fakeClient([
    { stop_reason: 'tool_use', content: [use('muteTrack', { trackIndex: 0, enabled: true })] },
    { stop_reason: 'end_turn', content: [] }
  ]);
  const r = await runAgent({ client, bridge: freshBridge(), message: 'mix this' });
  assert.strictEqual(r.proposedActions.length, 1);
  assert.strictEqual(r.message, 'Here is the plan. Nothing has run yet.');
});

test('Claude is told to name the track of a plugin step before the user is asked', async () => {
  bridge = freshBridge();
  const lead = trackNamed('Lead Vocal').id;
  const fixes = fakeClient([
    { stop_reason: 'tool_use', content: [use('removeFx', { fxIndex: 1 })] },
    { stop_reason: 'tool_use', content: [use('removeFx', { trackId: lead, fxIndex: 1 }, 'u2')] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Plan ready.' }] }
  ]);
  const r = await runAgent({ client: fixes, bridge, message: 'less compression' });
  assert.deepStrictEqual(r.proposedActions, [{ type: 'removeFx', args: { trackId: lead, fxIndex: 1 } }]);
  const answer = fixes.sent[1].messages.at(-1).content[0];
  assert.strictEqual(answer.is_error, true);
  assert.match(answer.content, /needs the trackId/);

  // It never does: the step is kept, so the description asks which track.
  const doesNot = fakeClient([
    { stop_reason: 'tool_use', content: [use('removeFx', { fxIndex: 1 })] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Removing it.' }] }
  ]);
  const left = await runAgent({ client: doesNot, bridge, message: 'less compression' });
  assert.match((await describePlan(bridge, left.proposedActions)).problem, /^Which track\?/);
});

test('"remove the delay from lead vocal" removes the delay, and says so first', async () => {
  for (const [said, label, left] of [
    ['remove the delay from lead vocal', 'Remove "ReaDelay" (plugin 3) from "Lead Vocal"', 'ReaEQ,ReaComp'],
    ['take the compressor off the lead vocal', 'Remove "ReaComp" (plugin 2) from "Lead Vocal"', 'ReaEQ,ReaDelay'],
    ['remove plugin 1 from track 5', 'Remove "ReaEQ" (plugin 1) from "Lead Vocal"', 'ReaComp,ReaDelay'],
    ["remove the lead vocal's delay", 'Remove "ReaDelay" (plugin 3) from "Lead Vocal"', 'ReaEQ,ReaComp']
  ]) {
    bridge = freshBridge();
    await bridge.selectTrack({ trackId: trackNamed('Bass Synth').id });
    const r = await say(said);
    assert.deepStrictEqual(r.proposedActions.map((a) => a.label), [label], said);
    assert.strictEqual(r.requiresConfirmation, true);
    assert.strictEqual((await execute(r.proposedActions[0])).ok, true);
    assert.strictEqual(plugins('Lead Vocal'), left, said);
    assert.strictEqual(plugins('Bass Synth'), 'ReaSynth');
  }
});

test('bypass and enable change the named plugin, and the list shows it', async () => {
  bridge = freshBridge();
  const off = await say('bypass the compressor on lead vocal');
  await execute(off.proposedActions[0]);
  assert.match((await say('what plugins are on the lead vocal?')).message, /2\. ReaComp \(bypassed\)/);
  assert.match((await say('bypass the compressor on lead vocal')).message, /^Already bypassed/);
  // "un-bypass" contains "bypass"; it must not bypass.
  const on = await say('un-bypass the compressor on lead vocal');
  assert.strictEqual(on.proposedActions[0].args.bypassed, false);
});

test('removing every plugin lists and runs each one', async () => {
  bridge = freshBridge();
  const r = await say('remove all the plugins from lead vocal');
  assert.strictEqual(r.proposedActions.length, 3);
  assert.ok(!r.context.workflow);
  for (const step of r.proposedActions) assert.strictEqual((await execute(step)).ok, true, step.label);
  assert.strictEqual(plugins('Lead Vocal'), '');
});

test('a plugin or track that is not there changes nothing and proposes nothing', async () => {
  for (const [said, reply] of [
    ['remove the delay from adlibs', /"Adlibs" has no plugins/],
    ['remove the reverb from lead vocal', /don't see a plugin matching "reverb" on "Lead Vocal"/],
    ['remove the delay from the kick', /don't see a track called "kick"/],
    ['remove the delay from the mix', /don't see a track called "the mix"/],
    ['remove the delay from lead vocal and adlibs', /one track at a time/],
    ['delete the reverb track', /sounds like a track/],
    ['remove the plugin from lead vocal', /^Which plugin/],
    ['add a compressor to the bass', /can't add a plugin yet/],
    ['show the plugins on adlibs', /"Adlibs" has no plugins/]
  ]) {
    bridge = freshBridge();
    const r = await say(said);
    assert.deepStrictEqual(r.proposedActions, [], said);
    assert.strictEqual(r.requiresConfirmation, false, said);
    assert.match(r.message, reply, said);
  }
});

test('the FX chain workflow previews only what it runs, on the track it names', async () => {
  bridge = freshBridge();
  const lead = trackNamed('Lead Vocal').id;
  await bridge.selectTrack({ trackId: trackNamed('Adlibs').id });

  const list = await workflowService.previewWorkflow(bridge, 'manageFxChain', {});
  assert.deepStrictEqual(list.data.proposedActions.map((a) => a.label), ['List the plugins on "Adlibs"']);
  const listed = await workflowService.executeWorkflow(bridge, 'manageFxChain', {});
  assert.strictEqual(listed.data.summary, '"Adlibs" has no plugins. Nothing was changed.');
  assert.strictEqual(plugins('Adlibs'), '', 'no chain is loaded unasked');

  const args = { trackId: lead, removeFxIndex: 2 };
  const preview = await workflowService.previewWorkflow(bridge, 'manageFxChain', args);
  assert.deepStrictEqual(preview.data.proposedActions.map((a) => a.label), ['Remove "ReaDelay" (plugin 3) from "Lead Vocal"']);
  const done = await workflowService.executeWorkflow(bridge, 'manageFxChain', args);
  assert.match(done.data.summary, /^Remove "ReaDelay".*Plugins on "Lead Vocal": 1\. ReaEQ, 2\. ReaComp\.$/);

  // No track named for a removal, or a plugin that isn't there: refused.
  await assert.rejects(workflowService.executeWorkflow(bridge, 'manageFxChain', { removeFxIndex: 0 }), /Which track/);
  await assert.rejects(workflowService.executeWorkflow(bridge, 'manageFxChain', args), /no plugin number 3/);
});

test('undo in the simulated session takes back the last change, or says there is none', async () => {
  bridge = freshBridge();
  const none = await execute({ type: 'undo', args: {} });
  assert.strictEqual(none.ok, false);
  assert.match(none.error, /nothing to undo/);

  const lead = trackNamed('Lead Vocal').id;
  await bridge.muteTrack({ trackId: lead, enabled: true });
  await bridge.removeFx({ trackId: lead, fxIndex: 2 });
  await bridge.muteTrack({ trackId: 'nope', enabled: true }); // failed: not an undo step
  const undone = await execute({ type: 'undo', args: {} });
  assert.strictEqual(undone.data.summary, 'Undid: remove plugin.');
  assert.strictEqual(plugins('Lead Vocal'), 'ReaEQ,ReaComp,ReaDelay');
  assert.strictEqual(trackNamed('Lead Vocal').isMuted, true);
  await execute({ type: 'undo', args: {} });
  assert.strictEqual(trackNamed('Lead Vocal').isMuted, false);
  assert.strictEqual((await execute({ type: 'redo', args: {} })).data.summary, 'Redid: mute or unmute.');
  assert.strictEqual(trackNamed('Lead Vocal').isMuted, true);
});

test('changing the plugins of a copied track leaves the original alone', async () => {
  bridge = freshBridge();
  const copy = (await bridge.duplicateTrack({ trackId: trackNamed('Lead Vocal').id })).data;
  await bridge.removeFx({ trackId: copy.id, fxIndex: 0 });
  assert.strictEqual(plugins('Lead Vocal'), 'ReaEQ,ReaComp,ReaDelay');
});

test('the preferred octave is used for scales and chords that name none', async () => {
  bridge = freshBridge();
  const firstNote = (r) => r.proposedActions.find((a) => a.type === 'insertMidiNotes').args.notes[0].pitch;
  try {
    assert.strictEqual(firstNote(await say('play a C major scale')), 60);
    assert.match((await say('preferred octave 3')).message, /Scales and chords will use it/);
    assert.strictEqual(firstNote(await say('play a C major scale')), 48);
    assert.strictEqual(firstNote(await say('chord progression with C, F')), 48);
    assert.strictEqual(firstNote(await say('play a C major scale in octave 5')), 72);
  } finally {
    await userProfile.updateField('preferredOctave', null);
  }
});

test('a saved preference does not promise more than it does', async () => {
  bridge = freshBridge();
  try {
    assert.match((await say('my genre is jazz')).message, /built-in rules don't use it yet/);
  } finally {
    await userProfile.updateField('genre', null);
  }
});

test('"create track Harmony" names the track; "create a track for the bass" does not', async () => {
  bridge = freshBridge();
  for (const [said, name] of [
    ['create track Harmony', 'Harmony'], ['add a new track Tambourine please', 'Tambourine'],
    ['create a track called Foo', 'Foo'], ['create a track for the bass', 'New Track'], ['create a track', 'New Track']
  ]) {
    assert.strictEqual((await say(said)).proposedActions[0].args.name, name, said);
  }
});
