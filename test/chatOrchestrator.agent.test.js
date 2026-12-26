const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
process.env.USER_PROFILE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sp-')), 'p.json');
// Templates go to a temp folder too, never the project's own templates folder.
process.env.SESSIONPILOT_TEMPLATES_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sp-tpl-')), 'templates');

const MockBridge = require('../server/bridge/MockReaperBridge');
const userProfile = require('../server/services/userProfile');
const sessionMemory = require('../server/services/sessionMemory');
const orchestrator = require('../server/services/chatOrchestrator');

// Intake runs on the first message of a new session unless the message is
// already a recognized command. These tests use non-command phrasing on
// purpose (to exercise the agent path), so pre-mark intake complete for the
// session the same way the orchestrator itself would once intake finishes.
function markIntakeComplete(sessionId) {
  sessionMemory.updateIntake(sessionId, {
    started: true,
    complete: true,
    answers: {},
    currentQuestion: null
  });
}

test('AI mode routes a non-trivial message to the agent', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s1');
  const bridge = new MockBridge();
  const fakeAgent = async () => ({
    message: 'Planned it.',
    proposedActions: [{ type: 'createTrack', args: { name: 'Harmony' } }],
    requiresConfirmation: true
  });
  const res = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook',
    { sessionId: 's1', __agentOverride: fakeAgent });
  assert.strictEqual(res.context.route, 'agent');
  assert.strictEqual(res.proposedActions[0].type, 'createTrack');
});

test('AI mode keeps trivial commands deterministic', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  const bridge = new MockBridge();
  let agentCalled = false;
  const fakeAgent = async () => { agentCalled = true; return { message: '', proposedActions: [] }; };
  const res = await orchestrator.processMessage(bridge, 'stop',
    { sessionId: 's2', __agentOverride: fakeAgent });
  assert.strictEqual(agentCalled, false);
  assert.notStrictEqual(res.context.route, 'agent');
});

test('default mode does not call the agent', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s3');
  const bridge = new MockBridge();
  let agentCalled = false;
  const fakeAgent = async () => { agentCalled = true; return { message: '', proposedActions: [] }; };
  const res = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook',
    { sessionId: 's3', __agentOverride: fakeAgent });
  assert.strictEqual(agentCalled, false);
});

test('AI mode expands a __workflow__ proposed action into a real workflow preview', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s4');
  const bridge = new MockBridge();
  const fakeAgent = async () => ({
    message: 'Setting up the lead vocal.',
    proposedActions: [{ type: '__workflow__', workflow: 'setupLeadVocal', args: {} }],
    requiresConfirmation: true
  });
  const res = await orchestrator.processMessage(bridge, 'set me up for vocals however you think is best',
    { sessionId: 's4', __agentOverride: fakeAgent });
  assert.strictEqual(res.context.route, 'agent');
  assert.ok(res.proposedActions.length > 0);
  assert.notStrictEqual(res.proposedActions[0].type, '__workflow__');
});

test('AI mode falls back to Default mode when the agent throws (no credits, bad key)', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-err');
  const bridge = new MockBridge();
  const failingAgent = async () => { throw new Error('400 credit balance too low'); };
  const res = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook',
    { sessionId: 's-err', __agentOverride: failingAgent });
  assert.ok(res, 'a response comes back');
  assert.notStrictEqual(res.context && res.context.route, 'agent');
  assert.match(res.message, /AI Engineer mode is unavailable: the Anthropic account has no credits/);

  // Shown once per session for the same problem.
  const again = await orchestrator.processMessage(bridge, 'build me a harmony stack over the bridge',
    { sessionId: 's-err', __agentOverride: failingAgent });
  assert.doesNotMatch(again.message || '', /AI Engineer mode is unavailable/);
});

test('AI mode without a key says it needs ANTHROPIC_API_KEY, once per session', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await userProfile.updateField('assistantMode', 'ai');
    markIntakeComplete('s-nokey');
    const bridge = new MockBridge();
    const first = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook', { sessionId: 's-nokey' });
    assert.match(first.message, /needs ANTHROPIC_API_KEY/);
    assert.doesNotMatch(first.message, /declined/);
    const second = await orchestrator.processMessage(bridge, 'build me a harmony stack over the bridge', { sessionId: 's-nokey' });
    assert.doesNotMatch(second.message || '', /needs ANTHROPIC_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('a wrong model name points to ANTHROPIC_MODEL', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-404');
  const bridge = new MockBridge();
  const notFound = async () => { const e = new Error('model not found'); e.status = 404; throw e; };
  const res = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook', { sessionId: 's-404', __agentOverride: notFound });
  assert.match(res.message, /Check ANTHROPIC_MODEL/);
});

test('a question about vocal setup does not run the setup workflow', () => {
  const ai = require('../server/services/aiOrchestrator');
  const q = ai.classifyIntent('how should I set up a vocal chain for this song');
  assert.ok(!q || !q.workflow, 'a question must not match a workflow intent');
  const cmd = ai.classifyIntent('set up a lead vocal track');
  assert.strictEqual(cmd && cmd.intent, 'setup_lead_vocal');
  const polite = ai.classifyIntent('can you set up a lead vocal');
  assert.strictEqual(polite && polite.intent, 'setup_lead_vocal');
});

test('an outage is described as an outage, not as unreachable', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-529');
  const bridge = new MockBridge();
  const overloaded = async () => { const e = new Error('overloaded'); e.status = 529; throw e; };
  const res = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook', { sessionId: 's-529', __agentOverride: overloaded });
  assert.match(res.message, /overloaded or having an outage/);
});

test('an outage in AI Engineer mode never switches to the Default-mode wording', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-529b');
  const bridge = new MockBridge();
  const planner = require('../server/services/llmPlanner');
  const realPlan = planner.plan;
  const realTake = planner.takeLastLlmError;
  const overloaded = () => { const e = new Error('overloaded'); e.status = 529; return e; };
  // Default mode's planner fails the same way, as it does when Claude is overloaded.
  planner.plan = async () => null;
  planner.takeLastLlmError = () => overloaded();
  try {
    const agent = async () => { throw overloaded(); };
    const first = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook',
      { sessionId: 's-529b', __agentOverride: agent });
    assert.match(first.message, /AI Engineer mode is unavailable: Claude is overloaded/);
    for (const msg of ['build me a harmony stack over the bridge', 'build me a harmony stack over the intro']) {
      const res = await orchestrator.processMessage(bridge, msg, { sessionId: 's-529b', __agentOverride: agent });
      assert.doesNotMatch(res.message, /SessionPilot used its built-in rules/);
      assert.doesNotMatch(res.message, /AI Engineer mode is unavailable/, 'shown once per session');
    }
  } finally {
    planner.plan = realPlan;
    planner.takeLastLlmError = realTake;
  }
});

test('typed questions never map to actions; advice questions still work', () => {
  const ai = require('../server/services/aiOrchestrator');
  for (const q of ['How do I mute the drums?', 'Should I arm the vocal track?', 'When should I start recording?',
                   'How do I undo that?', 'Where should I drop a marker?', 'should I solo the bass?']) {
    const m = ai.classifyIntent(q);
    assert.ok(!m || m.actionType === 'advice', `"${q}" must not map to an action (got ${m && m.intent})`);
  }
  const diag = ai.classifyIntent("why can't I hear my voice");
  assert.strictEqual(diag && diag.intent, 'diagnose_monitoring');
  assert.strictEqual(ai.classifyIntent('do a punch in at bar 5').intent, 'prepare_punch_in');
});

test('a named track is used instead of the selected one', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-named');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const drums = tracks.find((t) => /drum/i.test(t.name));
  assert.ok(drums, 'mock session has a drums track');
  const res = await orchestrator.processMessage(bridge, 'mute the drums', { sessionId: 's-named' });
  const action = (res.proposedActions || []).find((a) => a.type === 'muteTrack');
  assert.ok(action, 'a mute action is proposed');
  assert.strictEqual(action.args.trackIndex, drums.index);
});

test('questions with fillers or "do you think" never map to actions', () => {
  const ai = require('../server/services/aiOrchestrator');
  for (const q of ['okay should I hit record', 'um should I hit record', 'and should I hit record',
                   'do you think I should hit record', 'would you say I should record now',
                   'so do I need to arm the vocal', 'Okay, should I solo the bass?']) {
    assert.ok(ai.isQuestion(q), `"${q}" is a question`);
    const m = ai.classifyIntent(q);
    assert.ok(!m || m.actionType === 'advice', `"${q}" must not map to an action (got ${m && m.intent})`);
  }
  assert.ok(!ai.isQuestion('can you mute the drums'));
  assert.ok(!ai.isQuestion('record'));
});

test('volume numbers are percentages and never jump the fader', () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.deepStrictEqual(ai.extractArgs('volume 80', 'set_volume'), { volume: 0.8 });
  assert.deepStrictEqual(ai.extractArgs('set the bass volume to 50 percent', 'set_volume'), { volume: 0.5 });
  assert.deepStrictEqual(ai.extractArgs('volume 0.5', 'set_volume'), { volume: 0.5 });
  assert.deepStrictEqual(ai.extractArgs('volume 900%', 'set_volume'), { volume: 2 });
  assert.deepStrictEqual(ai.extractArgs('pan 50', 'set_pan'), { pan: 0.5 });
});

test('"this track" means the selected track; ambiguous names ask; plurals match', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-this');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const selected = tracks.find((t) => t.isSelected);
  const res = await orchestrator.processMessage(bridge, 'mute this track', { sessionId: 's-this' });
  const mute = (res.proposedActions || []).find((a) => a.type === 'muteTrack');
  assert.strictEqual(mute.args.trackIndex, selected.index);
  const status = await orchestrator.processMessage(bridge, 'Is the lead vocal armed?', { sessionId: 's-this' });
  assert.match(status.message, /"Lead Vocal" is (armed|not armed)/);
  assert.strictEqual((status.proposedActions || []).length, 0);
});

test('"it" is a pronoun: a named track still wins', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-it');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const drums = tracks.find((t) => /drum/i.test(t.name));
  const bass = tracks.find((t) => /bass/i.test(t.name));
  const mute = await orchestrator.processMessage(bridge, "mute the drums, it's too loud", { sessionId: 's-it' });
  assert.strictEqual((mute.proposedActions || []).find((a) => a.type === 'muteTrack').args.trackIndex, drums.index);
  const vol = await orchestrator.processMessage(bridge, "turn the bass down, it's too loud", { sessionId: 's-it' });
  const set = (vol.proposedActions || []).find((a) => /Volume/i.test(a.type));
  assert.ok(set, 'a volume action is proposed');
  assert.ok(set.args.trackIndex === bass.index || set.args.trackId === bass.id, 'acts on the bass');
});

test('decibels are read as decibels', () => {
  const ai = require('../server/services/aiOrchestrator');
  const near = (a, b) => Math.abs(a - b) < 0.01;
  assert.ok(near(ai.extractArgs('vocal volume 3 dB', 'set_volume').volume, 1.413));
  assert.ok(near(ai.extractArgs('set the vocal volume to -6 dB', 'set_volume').volume, 0.501));
  assert.ok(near(ai.extractArgs('volume minus 6 decibels', 'set_volume').volume, 0.501));
});

test('"arm the lead vocal" works typed', () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.strictEqual(ai.classifyIntent('arm the lead vocal').intent, 'arm_track');
  assert.strictEqual(ai.classifyIntent('disarm the lead vocal').intent, 'disarm_track');
});

test('"down 3 dB" lowers, "up 3 dB" raises and waits for a click, "to -6 dB" sets', async () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.deepStrictEqual(ai.extractArgs('turn the vocal down 3 dB', 'set_volume'), { volumeDeltaDb: -3 });
  assert.deepStrictEqual(ai.extractArgs('boost the bass 2 dB', 'set_volume'), { volumeDeltaDb: 2 });
  assert.ok(Math.abs(ai.extractArgs('set the vocal to -6 dB', 'set_volume').volume - 0.501) < 0.01);
  assert.strictEqual(ai.classifyIntent('drop the lead vocal 3 dB').intent, 'set_volume');
  assert.strictEqual(ai.classifyIntent('turn the lead vocal up 2 dB').intent, 'set_volume');
  assert.deepStrictEqual(ai.extractArgs('pan the bass 150% left', 'set_pan'), { pan: -1 });

  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-db');
  const bridge = new MockBridge();
  const down = await orchestrator.processMessage(bridge, 'turn the bass down 6 dB', { sessionId: 's-db' });
  const dAct = (down.proposedActions || []).find((a) => a.type === 'setTrackVolume');
  assert.ok(dAct.args.volume < 0.6, `down 6 dB lowers (got ${dAct.args.volume})`);
  assert.strictEqual(dAct.requiresConfirmation, false);
  const up = await orchestrator.processMessage(bridge, 'turn the bass up 6 dB', { sessionId: 's-db' });
  const uAct = (up.proposedActions || []).find((a) => a.type === 'setTrackVolume');
  assert.ok(uAct.args.volume > 1.5, `up 6 dB raises (got ${uAct.args.volume})`);
  assert.strictEqual(uAct.requiresConfirmation, true);
  assert.strictEqual(up.requiresConfirmation, true);
});

test('a name that is not a track is not applied to the selected track', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-unknown');
  const bridge = new MockBridge();
  for (const msg of ['turn the click up', 'turn the master up 2 dB', 'mute the click']) {
    const res = await orchestrator.processMessage(bridge, msg, { sessionId: 's-unknown' });
    assert.ok(!(res.proposedActions || []).length, `"${msg}" proposes nothing (got ${JSON.stringify(res.proposedActions)})`);
    assert.match(res.message, /don't see a track called|REAPER's metronome/);
  }
  const ok = await orchestrator.processMessage(bridge, 'turn the volume up', { sessionId: 's-unknown' });
  assert.ok((ok.proposedActions || []).some((a) => a.type === 'setTrackVolume'), 'generic "the volume" still acts on the selected track');
});

test('"dip" lowers; a big boost is worded as a question', async () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.deepStrictEqual(ai.extractArgs('dip the vocal volume 2 dB', 'set_volume'), { volumeDeltaDb: -2 });
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-word');
  const bridge = new MockBridge();
  const up = await orchestrator.processMessage(bridge, 'turn the bass up 6 dB', { sessionId: 's-word' });
  assert.match(up.message, /^Raise "[^"]+" from \d+% to \d+% \(\+6 dB\)\? Click Confirm to apply\./);
});

test('"track 3" is the third track, and its number is not an amount', async () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.deepStrictEqual(ai.extractArgs('pan track 2 left', 'set_pan'), { pan: -1 });
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-num');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const third = tracks.find((t) => t.index === 2);
  const mute = await orchestrator.processMessage(bridge, 'mute track 3', { sessionId: 's-num' });
  assert.strictEqual((mute.proposedActions || []).find((a) => a.type === 'muteTrack').args.trackIndex, third.index);
  const pan = await orchestrator.processMessage(bridge, 'pan track 2 left', { sessionId: 's-num' });
  const pAct = (pan.proposedActions || []).find((a) => a.type === 'setTrackPan');
  assert.strictEqual(pAct.args.trackIndex, 1);
  assert.strictEqual(pAct.args.pan, -1);
  const none = await orchestrator.processMessage(bridge, 'mute track 99', { sessionId: 's-num' });
  assert.ok(!(none.proposedActions || []).length);
  assert.match(none.message, /There is no track 99/);
});

test('"dip", "tame" and "trim ... dB" are volume moves', () => {
  const ai = require('../server/services/aiOrchestrator');
  for (const said of ['dip the adlibs 3 dB', 'trim the bass by 2 dB', 'tame the drums']) {
    assert.strictEqual(ai.classifyIntent(said) && ai.classifyIntent(said).intent, 'set_volume', said);
  }
  assert.deepStrictEqual(ai.extractArgs('dip the adlibs 3 dB', 'set_volume'), { volumeDeltaDb: -3 });
  assert.deepStrictEqual(ai.extractArgs('tame the drums', 'set_volume'), { volumeDelta: -0.1 });
});

test('track numbers as words ("track two", "track to left") and selecting by number', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-words');
  const bridge = new MockBridge();
  const act = async (said, type) => {
    const res = await orchestrator.processMessage(bridge, said, { sessionId: 's-words' });
    return { res, action: (res.proposedActions || []).find((a) => a.type === type) };
  };
  assert.strictEqual((await act('mute track two', 'muteTrack')).action.args.trackIndex, 1);
  const pan = (await act('pan track one right', 'setTrackPan')).action;
  assert.strictEqual(pan.args.trackIndex, 0);
  assert.strictEqual(pan.args.pan, 1);
  assert.strictEqual((await act('pan track to left', 'setTrackPan')).action.args.trackIndex, 1);
  assert.strictEqual((await act('mute track to', 'muteTrack')).action.args.trackIndex, 1);
  const multi = await act('mute tracks 3 and 4', 'muteTrack');
  assert.ok(!multi.action);
  assert.match(multi.res.message, /one track at a time/);
  assert.strictEqual((await act('select track 3', 'selectTrack')).action.args.trackIndex, 2);
});

test('"make the bass quieter" is a volume change', () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.strictEqual(ai.classifyIntent('make the bass quieter').intent, 'set_volume');
  assert.strictEqual(ai.classifyIntent('the vocal is too quiet').intent, 'diagnose_low_input');
});

test('a named track wins over sound-alike numbers; amounts after "to" stay amounts', async () => {
  const ai = require('../server/services/aiOrchestrator');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-homo');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const drums = tracks.find((t) => /drum/i.test(t.name));
  const bass = tracks.find((t) => /bass/i.test(t.name));
  const first = async (said, type) => ((await orchestrator.processMessage(bridge, said, { sessionId: 's-homo' })).proposedActions || []).find((a) => a.type === type);
  assert.strictEqual((await first('mute the drums track too', 'muteTrack')).args.trackIndex, drums.index);
  assert.strictEqual((await first('mute the drums track for', 'muteTrack')).args.trackIndex, drums.index);
  const pan = await first('pan the bass track to 50 left', 'setTrackPan');
  assert.strictEqual(pan.args.trackIndex, bass.index);
  assert.strictEqual(pan.args.pan, -0.5);
  const multi = await orchestrator.processMessage(bridge, 'mute tracks three and four', { sessionId: 's-homo' });
  assert.ok(!(multi.proposedActions || []).length);
  assert.match(multi.message, /one track at a time/);
  assert.strictEqual((await first('mute track to', 'muteTrack')).args.trackIndex, 1);
  assert.strictEqual((await first('pan track to left', 'setTrackPan')).args.trackIndex, 1);
  assert.strictEqual(ai.classifyIntent('arm the track for recording').intent, 'arm_track');
});

test('a number and a different name ask which; ranges and lists are several tracks', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-conf');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-conf' });
  for (const m of ['mute track 3 but not the bass', 'turn up track 1 to match the lead vocal', 'solo track 4 with the drums']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, `${m}: nothing proposed`);
    assert.match(r.message, /but you also said .* Which one should I change\?/, m);
  }
  // the number and the name agree: act
  const agree = await say(`mute track 3, the ${tracks[2].name.split(' ')[0].toLowerCase()}`);
  assert.strictEqual(agree.proposedActions.find((a) => a.type === 'muteTrack').args.trackIndex, 2);
  for (const m of ['mute tracks 3 to 5', 'mute tracks 3 through 5', 'mute track 3, 4']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, m);
    assert.match(r.message, /one track at a time/, m);
  }
  const pan = await say('pan track 2 to 30% left');
  const p = pan.proposedActions.find((a) => a.type === 'setTrackPan');
  assert.strictEqual(p.args.trackIndex, 1);
  assert.strictEqual(p.args.pan, -0.3);
  assert.match((await say('mute track twenty one')).message, /There is no track 21/);
});

test('rename acts on the track named before "to"', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-ren');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const bass = tracks.find((t) => /bass/i.test(t.name));
  const ren = async (m) => (await orchestrator.processMessage(bridge, m, { sessionId: 's-ren' }));
  const a = (await ren('rename track 2 to bass')).proposedActions.find((x) => x.type === 'renameTrack');
  assert.deepStrictEqual([a.args.trackIndex, a.args.name], [1, 'bass']);
  const b = (await ren('rename the bass to sub')).proposedActions.find((x) => x.type === 'renameTrack');
  assert.deepStrictEqual([b.args.trackIndex, b.args.name], [bass.index, 'sub']);
  const sel = tracks.find((t) => t.isSelected);
  const c = (await ren('rename this track to Lead')).proposedActions.find((x) => x.type === 'renameTrack');
  assert.strictEqual(c.args.trackIndex, sel.index);
  assert.match((await ren('rename the kazoo to flute')).message, /don't see a track called "kazoo"/);
});

test('ranges with - & +, "mute all", "mute 3", bare negative volume', async () => {
  const ai = require('../server/services/aiOrchestrator');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-rng');
  const bridge = new MockBridge();
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-rng' });
  for (const m of ['solo tracks 1-3', 'mute track 3 & 4', 'mute tracks 3 + 4', 'mute all', 'unmute everything']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, m);
    assert.match(r.message, /one track at a time/, m);
  }
  assert.strictEqual((await say('mute 3')).proposedActions.find((a) => a.type === 'muteTrack').args.trackIndex, 2);
  assert.ok(Math.abs(ai.extractArgs('set track 4 volume to -6', 'set_volume').volume - 0.501) < 0.01);
  const boost = ai.extractArgs('turn track 2 up +3 dB', 'set_volume');
  assert.deepStrictEqual(boost, { volumeDeltaDb: 3 });
  assert.strictEqual((await say('turn track 2 down -12 dB')).proposedActions.find((a) => a.type === 'setTrackVolume').args.trackIndex, 1);
});

test('word-number ranges, rename without "to", set ... to -6 dB, "everything" as object only', async () => {
  const ai = require('../server/services/aiOrchestrator');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r54');
  const bridge = new MockBridge();
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-r54' });
  const first = async (m, type) => ((await say(m)).proposedActions || []).find((a) => a.type === type);
  for (const m of ['mute tracks one through three', 'mute tracks one to three', 'mute tracks 3 4', 'mute tracks one, two', 'turn everything down']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, m);
    assert.match(r.message, /one track at a time/, m);
  }
  assert.strictEqual((await first('mute track 2 so everything else is clearer', 'muteTrack')).args.trackIndex, 1);
  const q = await first('rename track 2 "to the moon"', 'renameTrack');
  assert.deepStrictEqual([q.args.trackIndex, q.args.name], [1, 'to the moon']);
  for (const m of ['rename track 2 bass', 'rename track 2 into bass', 'rename track 2 as bass']) {
    const a = await first(m, 'renameTrack');
    assert.deepStrictEqual([a.args.trackIndex, a.args.name], [1, 'bass'], m);
  }
  assert.strictEqual(ai.classifyIntent('set track 4 to -6 dB').intent, 'set_volume');
  assert.strictEqual(ai.classifyIntent('set the lead vocal to -3 dB').intent, 'set_volume');
  assert.strictEqual(ai.classifyIntent('set track 4 to -6').intent, 'set_volume');
  assert.ok(Math.abs((await first('set track 4 to -6 dB', 'setTrackVolume')).args.volume - 0.501) < 0.01);
  assert.match((await say('set track 4 volume to 6')).message, /Did you mean 6% or 6 dB\?/);
  assert.strictEqual((await first('arm 4', 'armTrack')).args.trackIndex, 3);
  assert.strictEqual((await first('mute three', 'muteTrack')).args.trackIndex, 2);
});

test('bare-number ranges, "everything else", rename with no name, set ... to N', async () => {
  const ai = require('../server/services/aiOrchestrator');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r55');
  const bridge = new MockBridge();
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-r55' });
  const first = async (m, type) => ((await say(m)).proposedActions || []).find((a) => a.type === type);
  for (const m of ['mute 2 and 3', 'mute 2, 3', 'mute 2 3', 'mute 2-4', 'mute 2 to 4', 'mute 2 through 4', 'mute 2 & 3',
                   'mute 2 + 3', 'mute two and three', 'please mute two and three', 'solo 2 and 3', 'unmute 2 and 3',
                   'arm tracks 1 and 2', 'arm 1 and 2', 'solo the vocals and mute everything else']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, `${m}: ${JSON.stringify(r.proposedActions)}`);
    assert.match(r.message, /one track at a time/, m);
  }
  assert.strictEqual((await first('mute 2', 'muteTrack')).args.trackIndex, 1);
  const noName = await say('rename track 2 to');
  assert.ok(!(noName.proposedActions || []).length);
  assert.match(noName.message, /What do you want to call it/);
  assert.match((await say('set track 2 to 6')).message, /Did you mean 6% or 6 dB\?/);
  assert.ok(Math.abs((await first('set track two to minus six', 'setTrackVolume')).args.volume - 0.501) < 0.01);
  assert.ok(Math.abs((await first('set adlibs to -10', 'setTrackVolume')).args.volume - 0.316) < 0.01);
  assert.strictEqual((await first('set track 2 to 80', 'setTrackVolume')).args.volume, 0.8);
  assert.notStrictEqual((ai.classifyIntent('set the tempo to 120') || {}).intent, 'set_volume');
});

test('unknown names never fall back to the selected track; ordinals; two names; plurals; negation', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r56');
  const bridge = new MockBridge();
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-r56' });
  const first = async (m, type) => ((await say(m)).proposedActions || []).find((a) => a.type === type);
  for (const m of ['mute kick', 'mute keys', 'mute kick drum', 'solo snare', 'turn up kick', 'pan kick left']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, `${m}: ${JSON.stringify(r.proposedActions)}`);
    assert.match(r.message, /don't see a track called/, m);
  }
  assert.strictEqual((await first('mute second track', 'muteTrack')).args.trackIndex, 1);
  assert.strictEqual((await first('mute the 3rd track', 'muteTrack')).args.trackIndex, 2);
  for (const m of ['solo bass and drums', 'mute adlibs and doubles', 'disarm all']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).length, m);
    assert.match(r.message, /one track at a time/, m);
  }
  const vocals = await say('mute the vocals');
  assert.ok(!(vocals.proposedActions || []).length);
  assert.match(vocals.message, /Which track do you mean/);
  assert.ok(!((await say("don't mute the bass")).proposedActions || []).length);
  // still fine
  assert.strictEqual((await first('mute it', 'muteTrack')).args.trackIndex, 4);
  assert.strictEqual((await first('turn it up a little', 'setTrackVolume')).args.trackIndex, 4);
  assert.strictEqual((await first('mute the drums', 'muteTrack')).args.trackIndex, 0);
  assert.strictEqual((await first('set bass to 50', 'setTrackVolume')).args.volume, 0.5);
  assert.ok((await first('bass down 3 db', 'setTrackVolume')).args.volume < 0.75);
  assert.strictEqual((await first('arm the lead vocal for recording', 'armTrack')).args.trackIndex, 4);
});

test('"slightly left" is a small move; nicknames typed; "<name> to N percent"', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r57');
  const bridge = new MockBridge();
  const first = async (m, type) => ((await orchestrator.processMessage(bridge, m, { sessionId: 's-r57' })).proposedActions || []).find((a) => a.type === type);
  const slight = await first('pan the bass slightly left', 'setTrackPan');
  assert.strictEqual(slight.args.trackIndex, 1);
  assert.strictEqual(slight.args.pan, -0.2);
  assert.strictEqual((await first('pan the bass a little right', 'setTrackPan')).args.pan, 0.2);
  assert.strictEqual((await first('pan the bass left', 'setTrackPan')).args.pan, -1);
  assert.strictEqual((await first('mute vox', 'muteTrack')).args.trackIndex, 4);
  assert.strictEqual((await first('mute ad libs', 'muteTrack')).args.trackIndex, 7);
  assert.strictEqual((await first('lead vocal to 80 percent', 'setTrackVolume')).args.volume, 0.8);
});

test('cue mix / headphones commands act on that track; setup only when asked', async () => {
  const ai = require('../server/services/aiOrchestrator');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-cue');
  const bridge = new MockBridge();
  const cue = { ...bridge._tracks[0], id: 'track_cue', index: 8, name: 'Cue Mix', isSelected: false, volume: 1.0, pan: 0 };
  bridge._tracks.push(cue);
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-cue' });
  const first = async (m, type) => ((await say(m)).proposedActions || []).find((a) => a.type === type);
  assert.strictEqual((await first('mute the cue mix', 'muteTrack')).args.trackIndex, 8);
  assert.strictEqual((await first('headphones louder', 'setTrackVolume')).args.trackIndex, 8);
  assert.strictEqual((await first('headphones to 50%', 'setTrackVolume')).args.volume, 0.5);
  assert.strictEqual((await first('turn the headphones down', 'setTrackVolume')).args.trackIndex, 8);
  assert.strictEqual(ai.classifyIntent('set up a headphone mix').intent, 'setup_headphone_mix');
  assert.strictEqual(ai.classifyIntent('more reverb in my headphones').intent, 'setup_headphone_mix');
  bridge._tracks.pop();
  assert.match((await say('mute the cue mix')).message, /no headphone cue mix track yet/);
});

test('pan "left 30%" and "nudge ... a bit left"', async () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.deepStrictEqual(ai.extractArgs('pan the bass slightly left 30%', 'set_pan'), { pan: -0.3 });
  assert.strictEqual(ai.classifyIntent('nudge the bass a bit left').intent, 'set_pan');
  assert.deepStrictEqual(ai.extractArgs('nudge the bass left', 'set_pan'), { panDelta: -0.2 });
  assert.strictEqual(ai.classifyIntent('move the bass a bit to the right').intent, 'set_pan');
});

test('headphone phrasings with a Cue Mix track; existing cue mix; sends; moderate move', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-cue2');
  const bridge = new MockBridge();
  bridge._tracks.push({ ...bridge._tracks[0], id: 'track_cue', index: 8, name: 'Cue Mix', isSelected: false, volume: 1.0, pan: 0 });
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-cue2' });
  const first = async (m, type) => ((await say(m)).proposedActions || []).find((a) => a.type === type);
  for (const m of ['lower the headphones', 'the headphones are too loud', 'I want the headphones louder', 'I need the headphones louder']) {
    const a = await first(m, 'setTrackVolume');
    assert.ok(a, `${m}: a volume change`);
    assert.strictEqual(a.args.trackIndex, 8, m);
  }
  const dup = await say('set up a headphone mix');
  assert.ok(!(dup.proposedActions || []).some((a) => a.type === 'createTrack'), 'no duplicate cue mix');
  assert.match(dup.message, /already have a cue mix track/);
  assert.ok((await say('set up a new headphone mix')).proposedActions.some((a) => a.type === 'createTrack'));
  const send = await say('turn up the vocal in my headphones');
  assert.ok(!(send.proposedActions || []).length);
  assert.match(send.message, /only in your headphones/);
  assert.strictEqual((await first('move the adlibs to the right', 'setTrackPan')).args.pan, 0.5);
  assert.strictEqual((await first('move the adlibs hard right', 'setTrackPan')).args.pan, 1);
});

test('effect and tone requests never move the fader; the click is the metronome', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-fx');
  const bridge = new MockBridge();
  const say = (m) => orchestrator.processMessage(bridge, m, { sessionId: 's-fx' });
  for (const m of ['lower the reverb on the vocal', 'the vocal reverb is too loud', 'reduce the noise on the vocal',
                   'reduce the delay on the adlibs', 'lower the compression on the bass', 'lower the vocal pitch',
                   'boost the highs on the vocal', 'boost the low end on the bass', 'raise the bass an octave',
                   'raise the input gain on the vocal', 'turn down the reverb on the vocal']) {
    const r = await say(m);
    assert.ok(!(r.proposedActions || []).some((a) => a.type === 'setTrackVolume'), `${m}: ${JSON.stringify(r.proposedActions)}`);
  }
  assert.match((await say('lower the reverb on the vocal')).message, /effect or tone setting/);
  assert.match((await say('the click is too loud')).message, /REAPER's metronome/);
  // levels still work
  const lower = ((await say('lower the bass')).proposedActions || []).find((a) => a.type === 'setTrackVolume');
  assert.strictEqual(lower.args.trackIndex, 1);
});

test('a track named for an effect is still a track ("Reverb Return")', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-fxname');
  const bridge = new MockBridge();
  bridge._tracks.push({ ...bridge._tracks[0], id: 'track_rv', index: 8, name: 'Reverb Return', isSelected: false, volume: 1.0, pan: 0 });
  const r = await orchestrator.processMessage(bridge, 'turn down the reverb return', { sessionId: 's-fxname' });
  assert.strictEqual((r.proposedActions || []).find((a) => a.type === 'setTrackVolume').args.trackIndex, 8);
});

test('"set threshold to -20 on the compressor" is a plugin setting, and a dB figure is not passed off as done', async () => {
  const ai = require('../server/services/aiOrchestrator');
  assert.strictEqual(ai.classifyIntent('set threshold to -20 on the compressor').intent, 'set_fx_parameter');
  assert.strictEqual(ai.classifyIntent('set the ratio to 4').intent, 'set_fx_parameter');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-fxp');
  const bridge = new MockBridge();
  // The mock's ReaComp takes Threshold from 0 to 1, as most plugins do in REAPER.
  for (const said of ['set threshold to -20 on the compressor', 'set the ratio to 4']) {
    const r = await orchestrator.processMessage(bridge, said, { sessionId: 's-fxp' });
    assert.deepStrictEqual(r.proposedActions || [], [], said);
    assert.match(r.message, /haven't changed anything/, said);
    assert.match(r.message, /ReaComp's "(Threshold|Ratio)"/, said);
    assert.match(r.message, /0 to 1/, said);
  }
  assert.match((await orchestrator.processMessage(bridge, 'lower the reverb on the vocal', { sessionId: 's-fxp' })).message, /set mix to 0\.5 on the delay/);
});

test('a plugin setting in range is resolved to the plugin and parameter indexes the bridge needs', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-fxp2');
  const bridge = new MockBridge();
  const r = await orchestrator.processMessage(bridge, 'set mix to 0.5 on the delay', { sessionId: 's-fxp2' });
  const action = (r.proposedActions || []).find((a) => a.type === 'setFxParameter');
  assert.ok(action, JSON.stringify(r.proposedActions));
  // Lead Vocal (index 4) has ReaEQ, ReaComp, ReaDelay; Mix is ReaDelay's third setting.
  assert.deepStrictEqual(
    { trackIndex: action.args.trackIndex, fxIndex: action.args.fxIndex, paramIndex: action.args.paramIndex, value: action.args.value },
    { trackIndex: 4, fxIndex: 2, paramIndex: 2, value: 0.5 }
  );
  const done = await bridge.setFxParameter({ trackId: bridge._tracks[4].id, fxIndex: 2, paramIndex: 2, value: 0.5 });
  assert.strictEqual(done.ok, true);
  assert.strictEqual(done.data.paramName, 'Mix');
});

test('a plugin or setting that is not there, or is ambiguous, gets a plain reply and no action', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-fxp3');
  const bridge = new MockBridge();
  const cases = [
    ['set threshold to 0.4 on the limiter', /couldn't find a plugin matching "limiter"/],
    ['set the drive to 0.4 on the compressor', /couldn't find a "drive" setting on ReaComp/],
    ['set the gain to 0.5', /More than one setting matches "gain"/],
    // "gain" contains "in" and "resonance" contains "on": neither names a plugin.
    ['set the resonance to 0.5', /couldn't find a "resonance" setting on the plugins on "Lead Vocal"/]
  ];
  for (const [said, reply] of cases) {
    const r = await orchestrator.processMessage(bridge, said, { sessionId: 's-fxp3' });
    assert.deepStrictEqual(r.proposedActions || [], [], said);
    assert.match(r.message, reply, said);
  }
});

test('the mock bridge refuses a setFxParameter the REAPER script would refuse', async () => {
  const bridge = new MockBridge();
  const trackId = bridge._tracks[4].id;
  const noIndex = await bridge.setFxParameter({ trackId, value: -20 });
  assert.strictEqual(noIndex.ok, false);
  assert.match(noIndex.errors[0], /paramIndex is required/);
  assert.strictEqual((await bridge.setFxParameter({ trackId, fxIndex: 9, paramIndex: 0, value: 0.5 })).ok, false);
});

test('preferences from the README are saved, not run as commands', async () => {
  const ai = require('../server/services/aiOrchestrator');
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-pref');
  const bridge = new MockBridge();
  const wet = await orchestrator.processMessage(bridge, 'I prefer tracking wet', { sessionId: 's-pref' });
  assert.deepStrictEqual(wet.proposedActions || [], []);
  assert.match(wet.message, /track style: "wet"/);
  const hook = await orchestrator.processMessage(bridge, 'My hook workflow is comp then tune', { sessionId: 's-pref' });
  assert.deepStrictEqual(hook.proposedActions || [], []);
  assert.match(hook.message, /hook workflow: "comp then tune"/);
  const profile = await userProfile.load();
  assert.strictEqual(profile.preferredTrackStyle, 'wet');
  assert.strictEqual(profile.hookWorkflow, 'comp then tune');
  // The commands those words belong to still run.
  assert.strictEqual(ai.classifyIntent('comp takes').intent, 'comp_takes');
  assert.strictEqual(ai.classifyIntent('comp the takes then tune').intent, 'comp_takes');
  // "Remember that ..." is a note to save even when it contains a command word.
  const note = await orchestrator.processMessage(bridge, 'Remember that I comp then tune', { sessionId: 's-pref' });
  assert.deepStrictEqual(note.proposedActions || [], []);
  assert.match(note.message, /I'll remember: "I comp then tune"/);
});

test('chords, scales and notes go on a new MIDI track unless a MIDI or instrument track is selected', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-midi');
  for (const said of ['chord progression with C, Am, F, G', 'play a C major scale', 'write midi notes C4 E4 G4 B4']) {
    // Lead Vocal, an audio track, is selected.
    const bridge = new MockBridge();
    const r = await orchestrator.processMessage(bridge, said, { sessionId: 's-midi' });
    const types = (r.proposedActions || []).map((a) => a.type);
    assert.deepStrictEqual(types, ['createMidiTrack', 'insertMidiNotes'], said);
    assert.match(r.message, /on a new MIDI track/, said);
    assert.doesNotMatch(r.message, /Lead Vocal/, said);

    // Run the plan the way the app does: the notes follow the newly created track.
    const vocalItems = bridge._tracks[4].itemCount;
    const made = await bridge.createMidiTrack(r.proposedActions[0].args);
    const selected = await bridge.getSelectedTrack();
    assert.strictEqual(selected.data.id, made.data.id, said);
    const written = await bridge.insertMidiNotes({ trackId: selected.data.id, notes: r.proposedActions[1].args.notes });
    assert.strictEqual(written.data.trackId, made.data.id, said);
    assert.strictEqual(bridge._tracks[4].itemCount, vocalItems, said);

    // With the instrument track (Bass Synth) selected, the notes go there.
    const synthBridge = new MockBridge();
    synthBridge._tracks.forEach((t) => { t.isSelected = t.index === 1; });
    const onSynth = await orchestrator.processMessage(synthBridge, said, { sessionId: 's-midi' });
    assert.deepStrictEqual((onSynth.proposedActions || []).map((a) => a.type), ['insertMidiNotes'], said);
    assert.match(onSynth.message, /on "Bass Synth"/, said);
  }
});

test('with REAPER disconnected, commands explain instead of claiming success', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-off');
  const bridge = new MockBridge();
  bridge._connected = false;
  const r = await orchestrator.processMessage(bridge, 'hit play', { sessionId: 's-off' });
  assert.ok(!(r.proposedActions || []).length, JSON.stringify(r.proposedActions));
  assert.match(r.message, /REAPER isn't connected/);
  const q = await orchestrator.processMessage(bridge, 'how should I set up a vocal chain?', { sessionId: 's-off' });
  assert.doesNotMatch(q.message, /REAPER isn't connected, so I can't do that/);
});


test('typed commands act on the track that was named, not the selected one', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r64');
  const bridge = new MockBridge();
  const tracks = (await bridge.listTracks()).data;
  const index = (name) => tracks.find((t) => t.name === name).index;
  const first = async (said) => {
    const r = await orchestrator.processMessage(bridge, said, { sessionId: 's-r64' });
    return { r, a: (r.proposedActions || [])[0] };
  };

  let got = await first('duplicate the adlibs');
  assert.strictEqual(got.a.type, 'duplicateTrack');
  assert.strictEqual(got.a.args.trackIndex, index('Adlibs'));
  got = await first('duplicate this track');
  assert.strictEqual(got.a.args.trackIndex, index('Lead Vocal'));
  got = await first('duplicate the kick');
  assert.ok(!got.a, 'no action for a track that does not exist');
  assert.match(got.r.message, /don't see a track called "kick"/);

  got = await first('turn off monitoring on the adlibs');
  assert.strictEqual(got.a.type, 'toggleMonitoring');
  assert.strictEqual(got.a.args.trackIndex, index('Adlibs'));
  assert.strictEqual(got.a.args.enabled, false);
  // The step says which track it was shown for, so the action route can check it.
  assert.ok(got.a.args.trackId);
  assert.deepStrictEqual(got.a.args.expect, { trackName: 'Adlibs', unique: true });
  got = await first('turn on monitoring');
  assert.strictEqual(got.a.args.trackIndex, index('Lead Vocal'));
  assert.strictEqual(got.a.args.enabled, true);

  // A level change for a track that exists is not a request for a new vocal stack.
  got = await first('make the adlibs quieter');
  assert.strictEqual(got.a.type, 'setTrackVolume');
  assert.strictEqual(got.a.args.trackIndex, index('Adlibs'));
  assert.ok(Math.abs(got.a.args.volume - 0.9) < 1e-9);
  got = await first('set up doubles and adlibs');
  assert.strictEqual(got.r.context.workflow, 'setupLeadDoubleAdlib');

  got = await first('pan the adlibs 30 percent right');
  assert.strictEqual(got.a.args.trackIndex, index('Adlibs'));
  assert.strictEqual(got.a.args.pan, 0.3);

  // One track's pan is not a rough mix; the whole-mix phrases still are.
  got = await first('pan the double l left');
  assert.strictEqual(got.a.type, 'setTrackPan');
  assert.strictEqual(got.a.args.trackIndex, index('Vocal Double L'));
  got = await first('rough mix');
  assert.strictEqual(got.r.context.workflow, 'roughMix');
  got = await first('pan the doubles wide');
  assert.strictEqual(got.r.context.workflow, 'roughMix');

  got = await first('Arm adlibs');
  assert.strictEqual(got.a.type, 'armTrack');
  assert.strictEqual(got.a.args.trackIndex, index('Adlibs'));
});

test('a typed marker request names a marker, whatever track or command words the name holds', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r75a');
  const bridge = new MockBridge();
  const say = (said) => orchestrator.processMessage(bridge, said, { sessionId: 's-r75a' });
  const cases = [
    ['add marker guitar solo', { name: 'guitar solo' }],
    ['add marker Lead Vocal Solo', { name: 'Lead Vocal Solo' }],
    ['insert marker drums solo', { name: 'drums solo' }],
    ['add a marker called mute the bass', { name: 'mute the bass' }],
    ['drop a marker called solo the lead vocal', { name: 'solo the lead vocal' }],
    ['create a marker named record vocals', { name: 'record vocals' }],
    ['set a marker called arm the lead', { name: 'arm the lead' }],
    ['place marker pan the bass left', { name: 'pan the bass left' }],
    ['place a marker here called mute the click', { name: 'mute the click' }],
    ['marker here called guitar solo', { name: 'guitar solo' }],
    ['add marker punch in', { name: 'punch in' }],
    ['add marker reverb tail', { name: 'reverb tail' }],
    ['add marker play it back', { name: 'play it back' }],
    ['add marker "mute the bass"', { name: 'mute the bass' }],
    ['can you add a marker called guitar solo', { name: 'guitar solo' }],
    ['add a marker at bar 17 named solo the lead vocal', { name: 'solo the lead vocal', bar: 17 }]
  ];
  for (const [said, args] of cases) {
    const r = await say(said);
    assert.strictEqual(r.proposedActions.length, 1, said);
    assert.strictEqual(r.proposedActions[0].type, 'insertMarker', said);
    assert.deepStrictEqual(r.proposedActions[0].args, args, said);
    assert.notStrictEqual(r.context && r.context.instant, true, said);
  }
  // Classified by the opening words only.
  const aiOrchestrator = require('../server/services/aiOrchestrator');
  const intent = (said) => (aiOrchestrator.classifyIntent(said) || {}).intent;
  assert.strictEqual(intent('go to marker punch in'), 'goto_marker');
  assert.strictEqual(intent('jump to marker mute the bass'), 'goto_marker');
  // A region, or a marker's new name: nothing the rules can do, and never a track command.
  for (const said of ['add a region called mute the bass', 'add region drums solo',
    'name the marker solo the lead vocal', 'call the region arm the lead vocal']) {
    assert.strictEqual(aiOrchestrator.classifyIntent(said), null, said);
    assert.strictEqual(((await say(said)).proposedActions || []).length, 0, said);
  }
  assert.strictEqual(intent('rename marker 2 to mute the bass'), 'marker_edit');
  // Untouched: track commands, a question, a negative, a track really called "Marker".
  assert.strictEqual(intent('solo the guitar'), 'solo_track');
  assert.strictEqual(intent('mute the marker track'), 'mute_track');
  assert.strictEqual(intent('rename marker track to Cues'), 'rename_track');
  assert.strictEqual(intent('delete marker 3'), 'marker_edit');
  assert.strictEqual(aiOrchestrator.classifyIntent("don't add a marker called solo"), null);
  assert.notStrictEqual(intent('should I add a marker called solo?'), 'insert_marker');
  assert.strictEqual((await say('solo the lead vocal')).proposedActions[0].type, 'soloTrack');
});

test('a typed change to an existing marker never adds a marker; adding words still do', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r76a');
  const bridge = new MockBridge();
  const before = (await bridge.getMarkersAndRegions()).data.markers.length;
  const say = (said) => orchestrator.processMessage(bridge, said, { sessionId: 's-r76a' });
  for (const said of ['delete marker 3', 'remove the last marker', 'delete the chorus marker', 'move marker 2 to bar 40',
    'move the chorus marker to bar 40', 'make marker 2 red', 'set marker 3 to chorus', 'clear all markers',
    'remove all the markers', 'delete every marker', 'rename marker 2 to outro', 'change marker 2 to bridge',
    'color marker 1 blue', 'please get rid of that marker']) {
    const r = await say(said);
    assert.strictEqual((r.proposedActions || []).length, 0, said);
    assert.match(r.message, /can't move, rename, recolour or delete markers yet/, said);
  }
  // "add a marker track" and "move to marker 2" add no marker either.
  for (const said of ['add a marker track', 'move to marker 2']) {
    assert.ok(!((await say(said)).proposedActions || []).some((a) => a.type === 'insertMarker'), said);
  }
  for (const [said, args] of [['add a marker', { name: 'Marker' }], ['drop a marker', { name: 'Marker' }],
    ['marker here', { name: 'Marker' }], ["let's drop a marker here", { name: 'Marker' }],
    ['i want a marker here', { name: 'Marker' }], ['new marker', { name: 'Marker' }], ['marker', { name: 'Marker' }],
    ['make a new marker', { name: 'Marker' }], ['set a marker at bar 5', { name: 'Marker', bar: 5 }],
    ['make a marker called hook', { name: 'hook' }]]) {
    const r = await say(said);
    assert.strictEqual(r.proposedActions[0].type, 'insertMarker', said);
    assert.deepStrictEqual(r.proposedActions[0].args, args, said);
  }
  assert.strictEqual((await bridge.getMarkersAndRegions()).data.markers.length, before);
});

test('a track command while REAPER is not answering says so at once, not "select a track first"', async () => {
  const aiOrchestrator = require('../server/services/aiOrchestrator');
  const bridge = new MockBridge();
  let selectedReads = 0;
  bridge.listTracks = async () => ({ ok: false, data: null, warnings: [], errors: ['Command timed out after 5000ms: listTracks.'] });
  bridge.getSelectedTrack = async () => { selectedReads += 1; return { ok: false, data: null, errors: ['Command timed out after 5000ms: getSelectedTrack.'] }; };
  for (const said of ['mute the drums bus', 'solo the bass synth', 'arm the lead vocal', 'turn up the adlibs',
    'pan the bass synth left', 'duplicate guitar l', 'rename guitar l to Rhythm']) {
    const r = await aiOrchestrator.processMessage(bridge, said);
    assert.strictEqual((r.proposedActions || []).length, 0, said);
    assert.match(r.message, /^REAPER isn't answering, so nothing was changed\./, said);
  }
  assert.strictEqual(selectedReads, 0);
  // A list REAPER answered but with no tracks still gets the usual reply.
  bridge.listTracks = async () => ({ ok: true, data: [] });
  bridge.getSelectedTrack = async () => ({ ok: true, data: null });
  assert.match((await aiOrchestrator.processMessage(bridge, 'mute')).message, /^Select the track you want to mute/);
});

test('a marker at a bar is a marker there; a loop with no bars asks for them', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r64b');
  const bridge = new MockBridge();
  const say = (said) => orchestrator.processMessage(bridge, said, { sessionId: 's-r64b' });

  const marker = await say('add a marker at bar 12');
  assert.strictEqual(marker.proposedActions[0].type, 'insertMarker');
  assert.deepStrictEqual(marker.proposedActions[0].args, { name: 'Marker', bar: 12 });
  assert.match(marker.message, /at bar 12/);
  const named = await say('drop a marker called Hook at bar 9');
  assert.deepStrictEqual(named.proposedActions[0].args, { name: 'Hook', bar: 9 });
  const here = await say('drop a marker Verse 2');
  assert.deepStrictEqual(here.proposedActions[0].args, { name: 'Verse 2' });
  const go = await say('go to bar 12');
  assert.strictEqual(go.proposedActions[0].type, 'goToPosition');

  const loop = await say('start a loop record');
  assert.strictEqual((loop.proposedActions || []).length, 0);
  assert.match(loop.message, /Which bars should I loop\?/);
  assert.doesNotMatch(loop.message, /undefined/);
  const ranged = await say('punch loop bars 8 to 16');
  assert.strictEqual(ranged.context.workflow, 'quickPunchLoop');
  assert.deepStrictEqual(ranged.context.args, { startBar: 8, endBar: 16 });
});

test('the README chord example with "in octave 3" resolves', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r64c');
  const ai = require('../server/services/aiOrchestrator');
  const args = ai.extractArgs('chords using F sharp minor and B flat major in octave 3', 'create_chord_progression');
  assert.deepStrictEqual(args.chordNames, ['F sharp minor', 'B flat major']);
  assert.strictEqual(args.octave, 3);
  const r = await orchestrator.processMessage(new MockBridge(), 'chords using F sharp minor and B flat major in octave 3', { sessionId: 's-r64c' });
  assert.deepStrictEqual((r.proposedActions || []).map((a) => a.type), ['createMidiTrack', 'insertMidiNotes']);
  assert.doesNotMatch(r.message, /Couldn't resolve/);
});

test('templates from chat: a save is proposed, a missing one is not loaded', async () => {
  await userProfile.updateField('assistantMode', 'default');
  markIntakeComplete('s-r64d');
  const bridge = new MockBridge();
  const save = await orchestrator.processMessage(bridge, 'Save template as My Session', { sessionId: 's-r64d' });
  assert.strictEqual(save.proposedActions[0].type, 'saveSessionTemplate');
  assert.deepStrictEqual(save.proposedActions[0].args, { name: 'My Session' });
  // The action route knows both template actions.
  const { DIRECT_ACTION_NAMES } = require('../server/routes/actions');
  assert.ok(DIRECT_ACTION_NAMES.includes('saveSessionTemplate'));
  assert.ok(DIRECT_ACTION_NAMES.includes('loadSessionTemplate'));
  const load = await orchestrator.processMessage(bridge, 'load template Definitely Not Saved', { sessionId: 's-r64d' });
  assert.strictEqual((load.proposedActions || []).length, 0);
  assert.match(load.message, /don't see a saved template called "Definitely Not Saved"/);
});

test('AI mode: one workflow runs as that workflow; in a longer plan it stays one step', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-r64e');
  const bridge = new MockBridge();
  const single = await orchestrator.processMessage(bridge, 'give me a rough balance however you think is best', {
    sessionId: 's-r64e',
    __agentOverride: async () => ({
      message: 'Rough mix coming up.',
      proposedActions: [{ type: '__workflow__', workflow: 'roughMix', args: {} }],
      requiresConfirmation: true
    })
  });
  // The page runs context.workflow as a whole; the steps are only shown.
  assert.strictEqual(single.context.workflow, 'roughMix');
  assert.ok(single.proposedActions.length > 1);

  const mixed = await orchestrator.processMessage(bridge, 'add a harmony track then give me a rough balance', {
    sessionId: 's-r64e',
    __agentOverride: async () => ({
      message: 'Two steps.',
      proposedActions: [
        { type: 'createTrack', args: { name: 'Harmony' } },
        { type: '__workflow__', workflow: 'roughMix', args: { doublePan: 1 } }
      ],
      requiresConfirmation: true
    })
  });
  assert.ok(!mixed.context.workflow);
  assert.deepStrictEqual(mixed.proposedActions.map((a) => a.type), ['createTrack', 'runWorkflow']);
  assert.strictEqual(mixed.proposedActions[1].workflow, 'roughMix');
  assert.deepStrictEqual(mixed.proposedActions[1].args, { doublePan: 1 });
  // None of a workflow's preview-only step types leak into the plan.
  assert.ok(!mixed.proposedActions.some((a) => a.type === 'createSend'));
  await userProfile.updateField('assistantMode', 'default');
});

test('a cut-off or unreadable Claude reply is not called "could not be reached"', () => {
  const { claudeFailureCause } = orchestrator;
  assert.strictEqual(claudeFailureCause(new SyntaxError('Unexpected end of JSON input')), 'Claude\'s reply could not be read. Try again shortly');
  assert.strictEqual(claudeFailureCause(new Error('Could not parse response JSON')), 'Claude\'s reply could not be read. Try again shortly');
  assert.strictEqual(claudeFailureCause(new Error('getaddrinfo ENOTFOUND api.anthropic.com')), 'Claude could not be reached');
  assert.strictEqual(claudeFailureCause(Object.assign(new Error('overloaded'), { status: 529 })), 'Claude is overloaded or having an outage. Try again shortly');
});

test('Claude requests time out after 150 seconds with one retry', () => {
  const { CLAUDE_CLIENT_OPTIONS } = require('../server/services/claudeModel');
  assert.strictEqual(CLAUDE_CLIENT_OPTIONS.timeout, 150000);
  assert.strictEqual(CLAUDE_CLIENT_OPTIONS.maxRetries, 1);
});

test('AI mode that timed out does not wait on Claude again in Default mode', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-timeout');
  const bridge = new MockBridge();
  const planner = require('../server/services/llmPlanner');
  const realPlan = planner.plan;
  let plannerCalled = false;
  planner.plan = async () => { plannerCalled = true; return null; };
  try {
    const timedOut = async () => {
      const err = new Error('Request timed out.');
      err.name = 'APIConnectionTimeoutError';
      throw err;
    };
    const res = await orchestrator.processMessage(bridge, 'build me a harmony stack over the hook',
      { sessionId: 's-timeout', __agentOverride: timedOut });
    assert.ok(res, 'a response comes back');
    assert.strictEqual(plannerCalled, false);
    assert.match(res.message, /AI Engineer mode is unavailable: Claude did not answer in time/);
  } finally {
    planner.plan = realPlan;
  }
});

test('AI mode: a check Claude asks for is answered with what it found', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  markIntakeComplete('s-r81');
  try {
    const bridge = new MockBridge();
    const ask = () => orchestrator.processMessage(bridge, 'is everything set for the take, give it a once-over', {
      sessionId: 's-r81',
      __agentOverride: async () => ({ message: 'I will run the check.', proposedActions: [{ type: '__workflow__', workflow: 'preflightCheck', args: {} }], requiresConfirmation: true })
    });
    const fine = await ask();
    assert.match(fine.message, /^Pre-flight check: /);
    assert.strictEqual(fine.requiresConfirmation, false);
    assert.deepStrictEqual(fine.proposedActions, []);
    const lead = (await bridge.listTracks()).data.find((t) => t.name === 'Lead Vocal');
    await bridge.disarmTrack({ trackId: lead.id });
    const offered = await ask();
    assert.match(offered.message, /No tracks are armed/);
    assert.strictEqual(offered.requiresConfirmation, true);
    assert.ok(!offered.context.workflow, 'confirming arms the track instead of checking again');
    assert.strictEqual(offered.proposedActions[0].type, 'armTrack');
  } finally {
    await userProfile.updateField('assistantMode', 'default');
  }
});
