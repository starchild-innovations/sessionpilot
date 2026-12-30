const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

// "Arm track then hit record": the page's own chat, voice and plan modules, talking
// to a real SessionPilot server on the simulated session. Typed, a chain becomes
// one plan whose steps all run on confirm; spoken, each part runs in order.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-chain-'));
process.env.USER_PROFILE_PATH = path.join(tmp, 'profile.json');
process.env.SESSIONPILOT_TEMPLATES_DIR = path.join(tmp, 'templates');
delete process.env.ANTHROPIC_API_KEY;

const express = require('express');
const MockBridge = require('../server/bridge/MockReaperBridge');
const userProfile = require('../server/services/userProfile');
const sessionMemory = require('../server/services/sessionMemory');

let server;
let wsSetup;
let bridge;
let base;
let sessionId = 'chain-0';
let sessionCount = 0;
const executed = [];
const chatSent = [];

// ── A small stand-in for the browser ────────────────────────────────────────
const elements = {};
function element(id) {
  if (!elements[id]) {
    elements[id] = { id, value: '', innerHTML: '', handlers: {}, focus() {}, addEventListener(type, fn) { this.handlers[type] = fn; } };
  }
  return elements[id];
}
let recognizer = null;
class FakeRecognition {
  constructor() { recognizer = this; }
  start() {}
  stop() {}
}
global.document = {
  getElementById: (id) => (id === 'chat-input' || id === 'chat-send' ? element(id) : null),
  createElement: () => ({ set textContent(v) { this.innerHTML = String(v); }, innerHTML: '' })
};
global.window = { SessionPilot: {}, SpeechRecognition: FakeRecognition };

const store = {
  pendingActions: [],
  chatMessages: [],
  tracks: [],
  selectedTrack: null,
  session: null,
  connection: { connected: true },
  voice: { supported: true, enabled: true, listening: true, speaking: false, transcript: '', error: '', speakReplies: false }
};
const listeners = {};
window.SessionPilot.State = {
  get: (k) => (k ? store[k] : store),
  getState: () => store,
  state: store,
  set: (k, v) => { store[k] = v; (listeners[k] || []).forEach((fn) => fn(v)); },
  on: (k, fn) => { (listeners[k] = listeners[k] || []).push(fn); },
  addChatMessage: (role, content) => { store.chatMessages.push({ role, content }); },
  addActionLogEntry: () => {}
};

async function request(method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: `sessionpilot.sid=${sessionId}` },
    body: body ? JSON.stringify(body) : undefined
  });
  return res.json();
}
window.SessionPilot.API = {
  sendChat: (message, metadata = {}) => { chatSent.push(message); return request('POST', '/api/chat', { message, ...metadata }); },
  executeAction: (payload) => { executed.push(payload); return request('POST', '/api/actions/execute', payload); },
  getTransport: () => request('GET', '/api/transport'),
  previewAction: (workflow, args) => request('POST', '/api/actions/preview', { workflow, args })
};
window.SessionPilot.WS = { refresh: () => {} };

for (const file of [
  'modules/pendingActions.js',
  'modules/actionQueue.js',
  'modules/voiceRouter.js',
  'components/chat.js',
  'components/voiceControl.js'
]) {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, '../public', file), 'utf8'));
}
const SP = window.SessionPilot;

async function syncTracks() {
  const tracks = (await bridge.listTracks()).data;
  store.tracks = tracks;
  store.session = { tracks };
  store.selectedTrack = tracks.find((t) => t.isSelected) || null;
}

// Type a message and press Send, then wait until the page has finished with it.
async function type(message) {
  element('chat-input').value = message;
  element('chat-send').handlers.click();
  await SP.Chat.sendMessage('');
}

// Hand the page a finished speech result, then wait until it has dealt with it.
async function say(transcript) {
  const result = [{ transcript }];
  result.isFinal = true;
  recognizer.onresult({ resultIndex: 0, results: [result] });
  for (let i = 0; i < 400 && store.voice.transcript !== ''; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.strictEqual(store.voice.transcript, '', `the page finished handling "${transcript}"`);
  await SP.Chat.sendMessage('');
}

const replies = () => store.chatMessages.filter((m) => m.role === 'assistant').map((m) => m.content);
const transport = async () => (await bridge.getTransportState()).data;
const selected = async () => (await bridge.listTracks()).data.find((t) => t.isSelected);

before(async () => {
  await userProfile.updateField('assistantMode', 'default');
  const app = express();
  app.use(express.json());
  // The routes share one bridge object; each test swaps in a fresh session.
  bridge = new MockBridge();
  const live = new Proxy({}, { get: (_, prop) => (typeof bridge[prop] === 'function' ? bridge[prop].bind(bridge) : bridge[prop]) });
  app.use(require('../server/routes/session')(live));
  app.use(require('../server/routes/actions')(live));
  app.use(require('../server/routes/chat')(live));
  server = http.createServer(app);
  wsSetup = require('../server/websocket')(server, live);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  SP.Chat.init();
  SP.VoiceControl.init();
  assert.ok(recognizer, 'voice control created its recognizer');
});

after(async () => {
  for (const client of wsSetup.wss.clients) client.terminate();
  await new Promise((resolve) => wsSetup.wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  bridge = new MockBridge();
  bridge._simulateLatency = async () => {};
  sessionCount += 1;
  sessionId = `chain-${sessionCount}`;
  // Skip the two opening questions, as the page does once they are answered.
  sessionMemory.updateIntake(sessionId, { started: true, complete: true, answers: {}, currentQuestion: null });
  executed.length = 0;
  chatSent.length = 0;
  store.chatMessages = [];
  store.pendingActions = [];
  await syncTracks();
});

test('"then" splits whole words only, and a lead-in or a stated preference is not a chain', () => {
  const split = SP.Chat.splitChainedCommands;
  assert.deepStrictEqual(split('Arm track then hit record'), ['Arm track', 'hit record']);
  assert.deepStrictEqual(split('stop, and then go to start'), ['stop', 'go to start']);
  assert.deepStrictEqual(split('lengthen the loop'), ['lengthen the loop']);
  assert.deepStrictEqual(split('okay then, mute the drums'), ['mute the drums']);
  assert.deepStrictEqual(split('my hook workflow is comp then tune'), ['my hook workflow is comp then tune']);
  assert.deepStrictEqual(split('please remember that I comp then tune'), ['please remember that I comp then tune']);
  // A question is answered whole; a polite command is still a chain.
  assert.deepStrictEqual(split('should I arm the track then hit record?'), ['should I arm the track then hit record?']);
  assert.deepStrictEqual(split('can you stop then go to start'), ['can you stop', 'go to start']);
});

test('a typed question with "then" in it is sent whole and runs nothing', async () => {
  await type('what happens if I punch in then undo?');
  assert.deepStrictEqual(chatSent, ['what happens if I punch in then undo?']);
  assert.deepStrictEqual(executed, []);
});

test('typed "Arm track then hit record" becomes one plan; confirming arms, then records', async () => {
  const before = await selected();
  await bridge.disarmTrack(before.id);
  await type('Arm track then hit record');

  assert.deepStrictEqual(chatSent, ['Arm track', 'hit record']);
  assert.deepStrictEqual(executed, [], 'nothing runs before the plan is confirmed');
  const pending = store.pendingActions;
  assert.deepStrictEqual(pending.actions.map((a) => a.type), ['armTrack', 'record']);
  assert.strictEqual(SP.PendingActions.isStepPlan(pending), true);

  await SP.PendingActions.execute(pending);
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['armTrack', 'record']);
  assert.strictEqual((await selected()).isArmed, true);
  assert.strictEqual((await transport()).state, 'recording');
  assert.strictEqual(replies().at(-1), 'Done! Completed all 2 steps of the plan.');
  assert.deepStrictEqual(store.pendingActions, []);
});

test('typed "Go to bar 8 then hit play" keeps both steps, in order', async () => {
  await type('Go to bar 8 then hit play');
  const pending = store.pendingActions;
  assert.deepStrictEqual(pending.actions.map((a) => a.type), ['goToPosition', 'play']);
  assert.strictEqual(pending.actions[0].args.bar, 8);
  await SP.PendingActions.execute(pending);
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['goToPosition', 'play']);
  assert.strictEqual((await transport()).state, 'playing');
});

test('typed "Stop then go to start" keeps both steps', async () => {
  await type('Stop then go to start');
  assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.type), ['stop', 'goToStart']);
});

test('a typed chain stops at a part that proposes nothing, and says what it left out', async () => {
  await type('Arm the kazoo then hit record');
  assert.deepStrictEqual(chatSent, ['Arm the kazoo'], 'the second part is never sent');
  assert.deepStrictEqual(store.pendingActions, []);
  assert.match(replies().at(-1), /^I stopped the chain at "Arm the kazoo", so I did not go on to "hit record"\.$/);
});

test('a workflow in a typed chain runs as that workflow, and the plan needs confirming', async () => {
  await type('rough mix then hit play');
  const pending = store.pendingActions;
  assert.strictEqual(pending.actions.length, 2);
  assert.strictEqual(pending.actions[0].workflow, 'roughMix');
  assert.strictEqual(pending.actions[1].type, 'play');
  assert.strictEqual(pending.requiresConfirmation, true);
  await SP.PendingActions.execute(pending);
  assert.strictEqual(executed[0].workflow, 'roughMix');
  assert.strictEqual(executed[1].actionType, 'play');
});

test('a typed transport, arm, mute, solo or undo command runs at once and says what happened', async () => {
  await type('arm the lead vocal');
  assert.strictEqual(replies().at(-1), 'Done! "Lead Vocal" is armed for recording.');
  await type('record');
  assert.strictEqual((await transport()).state, 'recording');
  assert.strictEqual(replies().at(-1), 'Done! Recording started.');
  await type('stop');
  assert.strictEqual((await transport()).state, 'stopped');
  assert.strictEqual(replies().at(-1), 'Done! Transport stopped.');
  await type('mute the bass');
  assert.strictEqual((await bridge.listTracks()).data.find((t) => t.name === 'Bass Synth').isMuted, true);
  await type('undo');
  assert.strictEqual((await bridge.listTracks()).data.find((t) => t.name === 'Bass Synth').isMuted, false);
  assert.match(replies().at(-1), /Undid: mute or unmute/);
  assert.strictEqual(replies().length, 5, 'one reply each, after it ran');
  assert.deepStrictEqual(store.pendingActions, []);
});

test('a typed command that fails says why, and never that it was done', async () => {
  for (const t of (await bridge.listTracks()).data) await bridge.disarmTrack({ trackId: t.id });
  await type('hit record');
  assert.strictEqual((await transport()).state, 'stopped');
  assert.match(replies().join('\n'), /^Something went wrong: No tracks are armed/);
});

test('other typed commands wait, and the reply says nothing has run', async () => {
  for (const message of ['turn the bass down', 'create a track called Harmony', 'pan the bass left', 'stop muting the drums', 'mute the bass when the chorus starts',
    'mute the bass and play', 'save template as Demo', 'rough mix', 'loop bars 8 to 16']) {
    store.chatMessages = [];
    store.pendingActions = [];
    await type(message);
    assert.deepStrictEqual(executed, [], message);
    assert.ok(store.pendingActions.actions.length > 0, message);
    assert.match(replies().at(-1), /Nothing has run yet\./, message);
  }
});

test('typed "yes" runs what is waiting, "cancel" drops it', async () => {
  for (const yes of ['yes', 'Yes please!', 'ok', 'ok, do it', 'run it', 'y']) {
    executed.length = 0;
    chatSent.length = 0;
    await type('create a track called Harmony');
    await type(yes);
    assert.deepStrictEqual(executed.map((p) => p.actionType), ['createTrack'], yes);
    assert.deepStrictEqual(chatSent, ['create a track called Harmony'], `"${yes}" is an answer, not a message`);
    assert.match(replies().at(-1), /^Done! /);
    assert.deepStrictEqual(store.pendingActions, []);
  }
  for (const no of ['cancel', 'no thanks', 'Never mind.', 'stop']) {
    executed.length = 0;
    await type('create a track called Harmony');
    await type(no);
    assert.deepStrictEqual(executed, [], no);
    assert.strictEqual(replies().at(-1), 'Okay, cancelled.', no);
    assert.deepStrictEqual(store.pendingActions, []);
  }
});

test('a thank-you or another message is not taken for a "yes"', () => {
  const reply = (m) => SP.VoiceRouter.interpretPendingReply(m, { typed: true });
  for (const m of ['thanks', 'ok thanks', 'please', 'ok what does that do', 'yes but quieter', 'no idea what that is', 'run a preflight check', 'cancel the solo']) assert.strictEqual(reply(m), 'none', m);
  for (const m of ['yes thanks', 'sure', 'yes, go ahead please']) assert.strictEqual(reply(m), 'confirm', m);
  // Spoken answers stay stricter: an "okay" in the room is not an answer.
  assert.strictEqual(SP.VoiceRouter.interpretPendingReply('okay'), 'none');
});

test('"yes" runs a typed chain in order, and only once', async () => {
  await type('Go to bar 8 then hit play');
  assert.match(replies().at(-1), /Nothing has run yet\./);
  const pending = store.pendingActions;
  const [first, second] = await Promise.all([SP.PendingActions.execute(pending), SP.PendingActions.execute(pending)]);
  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.alreadyRunning, true);
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['goToPosition', 'play']);
});

test('"stop" stops a recording, typed or spoken, even with something waiting for an answer', async () => {
  await type('arm the lead vocal');
  for (const send of [type, say]) {
    await type('record');
    await type('rough mix');
    const waiting = store.pendingActions;
    assert.ok(waiting.actions.length > 1);
    await send('stop');
    assert.strictEqual((await transport()).state, 'stopped');
    assert.strictEqual(replies().at(-1), 'Done! Transport stopped.');
    assert.strictEqual(store.pendingActions, waiting, 'the plan is still there');
    store.pendingActions = [];
  }
});

test('in AI Engineer mode the same commands run at once, with no Claude call', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  try {
    await type('hit play');
    assert.strictEqual((await transport()).state, 'playing');
    await type('stop');
    assert.strictEqual((await transport()).state, 'stopped');
    assert.deepStrictEqual(replies(), ['Done! Playback started.', 'Done! Transport stopped.']);
  } finally {
    await userProfile.updateField('assistantMode', 'default');
  }
});

test('only the whole message counts as an instant command', () => {
  const { isInstantCommand } = require('../server/services/instantCommands');
  const ai = require('../server/services/aiOrchestrator');
  const instant = (m) => { const c = ai.classifyIntent(m); return Boolean(c && isInstantCommand(m, c.intent)); };
  for (const m of ['stop', 'STOP!!', 'stop stop', 'please stop', 'can you stop the recording', 'ok stop now', 'stop it', 'hit stop', 'play', 'play it back', 'pause',
    'record', "let's record", 'go to bar 12', 'go to the chorus', 'go to verse 2', 'from the top', 'undo that', 'redo', 'arm it', 'arm track 3', 'disarm the vocal',
    'unmute the drums', 'mute the bass, please', 'ok, stop', 'stop, stop', 'un-mute the bass', 'solo bass', 'monitor on', 'turn off monitoring on the adlibs']) assert.ok(instant(m), m);
  for (const m of ['mute the bass, not the drums', 'unmute the bass, mute the drums', 'solo bass & drums', 'mute the adlibs / arm the lead vocal',
    'mute the bass no wait the drums', 'mute the drums instead of the bass', 'stop muting the drums', 'play the chorus louder', 'undo the mute on the bass', 'mute the drums in the chorus', 'mute the drums on the chorus', 'mute the bass and solo the drums',
    'mute the vocal at bar 8', "don't stop", 'should I stop?', 'play from the top', 'I want to solo over the bridge', 'turn the bass down', 'create a track called Stop']) assert.ok(!instant(m), m);
});

test('comping names the track, and "on the ..." picks it', async () => {
  const lead = (await bridge.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  await bridge.selectTrack({ trackId: (await bridge.listTracks()).data.find((t) => t.name === 'Bass Synth').id });
  await type('comp the takes on lead vocal');
  const shownText = replies().at(-1);
  assert.match(shownText, /3 takes found on "Lead Vocal": 1\. "Take 1" \(playing now\)/);
  assert.ok(!shownText.includes(lead.id), shownText);
  await type('comp the takes on the kazoo');
  assert.deepStrictEqual(store.pendingActions, []);
  assert.match(replies().at(-1), /don't see a track called "kazoo"/);
  await syncTracks();
  await say('comp the takes on lead vocal');
  assert.match(replies().at(-1), /found on "Lead Vocal"/);
});

test('workflow previews name a track by its name, never by its id', async () => {
  const lead = (await bridge.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  const { workflows } = require('../server/workflows');
  for (const name of ['compTakes', 'preparePunchIn', 'quickPunchLoop', 'setupHeadphoneMix', 'sessionNotes']) {
    const preview = await workflows[name].preview(bridge, { trackId: lead.id, startBar: 1, endBar: 4, note: 'x' });
    const words = [preview.summary, ...preview.proposedActions.flatMap((a) => [a.label, a.description]), ...(preview.checklist || [])].join('\n');
    assert.ok(!words.includes(lead.id), `${name}: ${words}`);
    assert.match(words, /"Lead Vocal"/, name);
  }
});

test('a template is saved under the name that was given', () => {
  const name = (m) => require('../server/services/aiOrchestrator').extractArgs(m, 'save_session_template').name;
  assert.strictEqual(name('save this session as a template called Demo'), 'Demo');
  assert.strictEqual(name('save this session as a template named Vocal Day'), 'Vocal Day');
  assert.strictEqual(name('save template as Demo'), 'Demo');
  assert.strictEqual(name('save template as My Template'), 'My Template');
  assert.strictEqual(name('save template as "A Song called Home"'), 'A Song called Home');
  assert.strictEqual(name('save template as Song called Home'), 'Song called Home');
  assert.strictEqual(name('save this session as a template'), undefined);
});

test('spoken "arm track then hit record" arms the selected track, then records', async () => {
  const before = await selected();
  await bridge.disarmTrack(before.id);
  await syncTracks();
  await say('arm track then hit record');
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['armTrack', 'record']);
  assert.strictEqual((await selected()).isArmed, true);
  assert.strictEqual((await transport()).state, 'recording');
});

test('spoken "go to bar 8 then hit play" and "stop then go to start" run both parts', async () => {
  await say('go to bar 8 then hit play');
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['goToPosition', 'play']);
  assert.strictEqual(executed[0].args.bar, 8);
  assert.strictEqual((await transport()).state, 'playing');

  executed.length = 0;
  await say('stop then go to start');
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['stop', 'goToStart']);
  assert.strictEqual((await transport()).state, 'stopped');
});

test('a spoken chain stops at a part that did not run', async () => {
  await say('mute the kazoo then hit record');
  assert.deepStrictEqual(executed, [], 'record is not sent after a part that failed');
  assert.match(replies().join('\n'), /I stopped at "mute the kazoo", so I did not go on to "hit record"\./);
  assert.notStrictEqual((await transport()).state, 'recording');
});

test('one spoken command is unchanged, and a spoken question is never split', async () => {
  await say('hit play');
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['play']);

  executed.length = 0;
  await say('should I arm the track then hit record');
  assert.deepStrictEqual(executed, []);
  assert.deepStrictEqual(chatSent.at(-1), 'should I arm the track then hit record');
});

test('saying "yes" to a plan of several steps runs every step, not just the first', async () => {
  store.pendingActions = {
    actions: [
      { type: 'goToPosition', label: 'Go to bar 8', args: { bar: 8 } },
      { type: 'play', label: 'Start playback', args: {} }
    ],
    context: {},
    requiresConfirmation: true,
    isPlan: true
  };
  await say('yes');
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['goToPosition', 'play']);
  assert.strictEqual(replies().at(-1), 'Done! Completed all 2 steps of the plan.');
});

const named = async (name) => (await bridge.listTracks()).data.find((t) => t.name === name);

test('typed: naming two tracks, a song section or a plugin changes nothing and says so', async () => {
  for (const [said, reply] of [
    ['mute the bass, not the drums', /"Drums Bus" and "Bass Synth".*one track at a time/],
    ['unmute the bass, mute the drums', /one track at a time/],
    ['solo bass & drums', /one track at a time/],
    ['mute the adlibs / arm the lead vocal', /one track at a time/],
    ['make the adlibs quieter than the lead vocal', /one track at a time/],
    ['mute the chorus', /"chorus" isn't a track/],
    ['solo the beat', /"beat" isn't a track/],
    ['mute the rest', /"rest" isn't a track/],
    ['turn the mix down', /"mix" isn't a track/],
    ['mute the delay on the vocal', /all of "Lead Vocal", not only the delay/],
    ['undo the last two', /one step at a time/]
  ]) {
    store.pendingActions = [];
    await type(said);
    assert.deepStrictEqual(executed, [], said);
    assert.deepStrictEqual(store.pendingActions, [], said);
    assert.match(replies().at(-1), reply, said);
  }
});

test('typed "solo off", "take the bass off mute" and "stop monitoring" turn it off', async () => {
  const lead = await named('Lead Vocal');
  await bridge.soloTrack({ trackId: lead.id, enabled: true });
  await type('solo off');
  assert.strictEqual((await named('Lead Vocal')).isSolo, false);
  assert.strictEqual(replies().at(-1), 'Done! Unsoloed "Lead Vocal".');

  await type('mute the bass');
  assert.strictEqual((await named('Bass Synth')).isMuted, true);
  await type('take the bass off mute');
  assert.strictEqual(store.pendingActions.actions[0].args.enabled, false);
  store.pendingActions = [];
  await type('stop monitoring the vocal');
  assert.strictEqual(store.pendingActions.actions[0].args.enabled, false);
});

test('"solo off" or "unmute" with no track named, when the selected track is not soloed or muted, changes nothing and says which is', async () => {
  const bass = await named('Bass Synth');
  await bridge.soloTrack({ trackId: bass.id, enabled: true });
  await syncTracks();
  await type('solo off');
  assert.deepStrictEqual(executed, []);
  assert.strictEqual((await named('Bass Synth')).isSolo, true);
  assert.strictEqual(replies().at(-1), '"Lead Vocal" isn\'t soloed; "Bass Synth" is. Nothing was changed. Say "unsolo Bass Synth" to change it.');

  await say('solo off');
  assert.deepStrictEqual(executed, []);
  assert.strictEqual((await named('Bass Synth')).isSolo, true);
  assert.match(replies().at(-1), /"Lead Vocal" isn't soloed; "Bass Synth" is\./);

  await type('unmute');
  assert.strictEqual(replies().at(-1), 'Nothing is muted, so nothing was changed.');
  await say('unmute it');
  assert.deepStrictEqual(executed, []);
  assert.strictEqual(replies().at(-1), 'Nothing is muted, so nothing was changed.');

  // Named, or the selected track really is soloed: it runs as before.
  await type('unsolo the bass');
  assert.strictEqual((await named('Bass Synth')).isSolo, false);
  const lead = await named('Lead Vocal');
  await bridge.soloTrack({ trackId: lead.id, enabled: true });
  await syncTracks();
  await say('solo off');
  assert.strictEqual((await named('Lead Vocal')).isSolo, false);
});

test('in a chain, "it" is the track of the step before, typed and spoken', async () => {
  await type('select the bass then mute it');
  assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.label), ['Select "Bass Synth"', 'Mute "Bass Synth"']);
  await type('yes');
  assert.strictEqual((await named('Bass Synth')).isMuted, true);
  assert.strictEqual((await named('Lead Vocal')).isMuted, false);

  await say('select the drums then mute it');
  assert.strictEqual((await named('Drums Bus')).isMuted, true);
  assert.strictEqual((await named('Lead Vocal')).isMuted, false);

  const armedBefore = (await named('Lead Vocal')).isArmed;
  await bridge.disarmTrack({ trackId: (await named('Lead Vocal')).id });
  for (const [send, name] of [[type, 'Harmony'], [say, 'Whisper']]) {
    await send(`create a track called ${name} then arm it`);
    if (send === type) {
      assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.label), [`Create track "${name}"`, `Arm "${name}"`]);
      await type('yes');
    }
    assert.strictEqual((await named(name)).isArmed, true, name);
    assert.strictEqual((await named('Lead Vocal')).isArmed, false, `${name}: not the old selection (${armedBefore})`);
  }
});

test('a step follows its track when tracks above it were added, and never runs on another', async () => {
  // REAPER's ids are positions: after a duplicate, every id below belongs to another track.
  const real = bridge;
  const byPosition = async () => (await real.listTracks()).data.map((t, i) => ({ ...t, id: `track_${i}`, index: i }));
  const realId = async (id) => (await real.listTracks()).data[parseInt(String(id).split('_')[1], 10)].id;
  bridge = new Proxy(real, { get(target, prop) {
    if (prop === 'listTracks') return async () => ({ ok: true, data: await byPosition() });
    if (prop === 'getSelectedTrack') return async () => ({ ok: true, data: (await byPosition()).find((t) => t.isSelected) || null });
    const value = target[prop];
    if (['muteTrack', 'duplicateTrack', 'renameTrack'].includes(prop)) return async (a) => value.call(target, { ...a, trackId: await realId(a.trackId) });
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  await syncTracks();

  await type('duplicate the bass then mute the adlibs');
  await type('yes');
  assert.deepStrictEqual((await byPosition()).filter((t) => t.isMuted).map((t) => t.name), ['Adlibs']);

  // Another tab adds a track between the proposal and the "yes".
  await type('rename guitar l to Gtr');
  await real.duplicateTrack({ trackId: (await real.listTracks()).data[0].id });
  await type('yes');
  const after = (await byPosition()).map((t) => t.name);
  assert.ok(after.includes('Gtr') && !after.includes('Guitar L'), after.join());
  assert.ok(after.includes('Bass Synth'), after.join());

  // The track is gone: nothing else takes its place.
  await type('rename the adlibs to Ads');
  await real.renameTrack({ trackId: (await real.listTracks()).data.find((t) => t.name === 'Adlibs').id, name: 'Other' });
  await type('yes');
  assert.match(replies().at(-1), /"Adlibs" was moved, renamed or deleted/);
  assert.ok(!(await byPosition()).some((t) => t.name === 'Ads'));
});

test('typed "cancel" or "yes" while a confirmed proposal is running is answered at once', async () => {
  await type('organize my tracks');
  assert.strictEqual(store.pendingActions.context.workflow, 'organizeSessionTracks');
  const realMove = bridge.moveTrackToFolder.bind(bridge);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  bridge.moveTrackToFolder = async (args) => { await gate; return realMove(args); };
  element('chat-input').value = 'yes';
  element('chat-send').handlers.click();
  for (let i = 0; i < 200 && !SP.PendingActions.isRunning(store.pendingActions); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(SP.PendingActions.isRunning(store.pendingActions), 'the organize run has started');
  for (const [said, reply] of [['cancel', 'That is already running, so it can\'t be cancelled here.'], ['yes', 'That is already running.']]) {
    element('chat-input').value = said;
    element('chat-send').handlers.click();
    assert.strictEqual(replies().at(-1), reply, said);
  }
  release();
  await SP.Chat.sendMessage('');
  assert.deepStrictEqual(executed.filter((p) => p.workflow === 'organizeSessionTracks').length, 1, 'organize ran once');
  assert.match(replies().at(-1), /Moved .* into "Vocals"/);
});

test('"stop" does not wait behind a reply that is still on its way', async () => {
  await type('arm the lead vocal');
  await type('record');
  assert.strictEqual((await transport()).state, 'recording');
  const { sendChat } = SP.API;
  let answer;
  SP.API.sendChat = (message) => { chatSent.push(message); return new Promise((resolve) => { answer = resolve; }); };
  try {
    element('chat-input').value = 'what would you do with this vocal?';
    element('chat-send').handlers.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    element('chat-input').value = 'stop';
    element('chat-send').handlers.click();
    assert.strictEqual(store.chatMessages.at(-1).content, 'stop', 'the message shows at once');
    for (let i = 0; i < 100 && (await transport()).state === 'recording'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual((await transport()).state, 'stopped');
    answer({ ok: true, message: 'Late reply.', proposedActions: [] });
    await SP.Chat.sendMessage('');
    assert.strictEqual(replies().at(-1), 'Late reply.');
  } finally {
    SP.API.sendChat = sendChat;
  }
});

test('commands spoken quickly one after the other run in that order', async () => {
  const speak = (transcript) => { const r = [{ transcript }]; r.isFinal = true; recognizer.onresult({ resultIndex: 0, results: [r] }); };
  const { executeAction } = SP.API;
  let first = true;
  SP.API.executeAction = async (payload) => {
    if (first) { first = false; await new Promise((resolve) => setTimeout(resolve, 60)); } // the first one is slow
    return executeAction(payload);
  };
  try {
    speak('mute the drums');
    speak('unmute the drums');
    for (let i = 0; i < 100 && executed.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual(executed.map((p) => p.args.enabled), [true, false]);
    assert.strictEqual((await named('Drums Bus')).isMuted, false);
  } finally {
    SP.API.executeAction = executeAction;
  }
});

test('a message that is too long is refused at once', async () => {
  const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'lead double '.repeat(5000) }) });
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).error, /too long/);
  await type('lead double '.repeat(5000));
  assert.deepStrictEqual(chatSent, []);
  assert.match(replies().at(-1), /too long to send/);
});

test('Pre-flight says what is wrong, and the change it offers is the one that runs', async () => {
  const lead = await named('Lead Vocal');
  await bridge.disarmTrack({ trackId: lead.id });
  await type('preflight check');
  assert.match(replies().at(-1), /1 problem\.\nProblem: No tracks are armed for recording/);
  assert.match(replies().at(-1), /Nothing has been changed\. To make the change below/);
  assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.label), ['Arm "Lead Vocal" for recording']);
  await type('yes');
  assert.deepStrictEqual(executed.map((p) => p.actionType || p.workflow), ['armTrack']);
  assert.strictEqual((await named('Lead Vocal')).isArmed, true);
  assert.strictEqual(replies().at(-1), 'Done! Arm "Lead Vocal" for recording.');
});

test('a spoken check changes nothing until the offer is accepted', async () => {
  const lead = await named('Lead Vocal');
  await bridge.disarmTrack({ trackId: lead.id });
  await say('preflight check');
  assert.deepStrictEqual(executed, []);
  assert.strictEqual((await named('Lead Vocal')).isArmed, false);
  assert.match(replies().at(-1), /Problem: No tracks are armed/);
  await say('yes');
  assert.deepStrictEqual(executed.map((p) => p.actionType), ['armTrack']);
  assert.strictEqual((await named('Lead Vocal')).isArmed, true);
});

test('"I can\'t hear myself" and "my input level is low" are answered with what was found', async () => {
  const lead = await named('Lead Vocal');
  await bridge.toggleMonitoring({ trackId: lead.id, enabled: false });
  await type("I can't hear myself");
  assert.match(replies().at(-1), /^Monitoring check: 1 problem found\.\nProblem: None of the armed tracks have monitoring enabled/);
  await type('yes');
  assert.strictEqual((await named('Lead Vocal')).monitoringOn, true);

  executed.length = 0;
  await bridge.setTrackVolume({ trackId: lead.id, volume: 0.05 });
  await type('my input level is low');
  assert.match(replies().at(-1), /^Low input check: 1 problem found\.\nProblem: "Lead Vocal" volume is very low \(5%\)/);
  assert.doesNotMatch(replies().at(-1), /Nothing has run yet/);
  assert.deepStrictEqual(executed, []);
  assert.deepStrictEqual(store.pendingActions, []);
});

test('"do that again" after a check runs the check again, not the change it offered', async () => {
  await bridge.disarmTrack({ trackId: (await named('Lead Vocal')).id });
  await type('preflight check');
  await type('cancel');
  await type('do that again');
  assert.match(replies().at(-1), /^Pre-flight check: /);
  assert.deepStrictEqual(executed, []);
});

test('"go to chorus" goes to the Chorus, not the Pre-Chorus before it, and names where it went', async () => {
  bridge._markers = [{ id: 'a', name: 'Pre-Chorus', position: 32 }, { id: 'b', name: 'Chorus', position: 48 }, { id: 'c', name: 'Verse 1', position: 16 }];
  bridge._regions = [];
  const cursor = async () => (await bridge.getTransportState()).data.playCursor;
  await type('go to chorus');
  assert.strictEqual(await cursor(), 48);
  assert.strictEqual(replies().at(-1), 'Done! Went to "Chorus".');
  await type('go to verse');
  assert.strictEqual(replies().at(-1), 'Done! Went to "Verse 1".');
  await type('go to the pre chorus');
  assert.strictEqual(replies().at(-1), 'Done! Went to "Pre-Chorus".');
  await say('go to the pre-chorus');
  assert.strictEqual(await cursor(), 32);
  assert.strictEqual(replies().at(-1), 'Done! Went to "Pre-Chorus".');
  bridge._markers = [{ id: 'a', name: 'Pre-Chorus', position: 32 }];
  await say('go to chorus');
  assert.strictEqual(replies().at(-1), 'Done! Went to "Pre-Chorus".', 'the nearest name is said, not the one asked for');
});

test('typed setup words pick the right thing: a vocal stack, and the plugin for a MIDI track', async () => {
  const { processMessage } = require('../server/services/chatOrchestrator');
  const ask = async (text) => processMessage(bridge, text, { sessionId: 'setup-words' });
  for (const text of ['set up a vocal stack', 'set up a full vocal stack', 'set up my vocals with doubles and adlibs']) {
    assert.strictEqual((await ask(text)).context.workflow, 'setupLeadDoubleAdlib', text);
  }
  assert.strictEqual((await ask('set up my vocal')).context.workflow, 'setupLeadVocal');
  const midi = async (text) => (await ask(text)).proposedActions[0].args;
  assert.deepStrictEqual(await midi('create a midi track with serum'), { name: 'serum', instrument: 'serum' });
  assert.deepStrictEqual(await midi('create a midi track with Vital on it'), { name: 'Vital', instrument: 'Vital' });
  assert.deepStrictEqual(await midi('create a midi track called Keys with Kontakt 7'), { name: 'Keys', instrument: 'Kontakt 7' });
  for (const text of ['create a midi track', 'create a midi track with C major chords', 'create a midi track with my keyboard', 'new midi track with a synth']) {
    assert.deepStrictEqual(await midi(text), { name: 'MIDI Track' }, text);
  }
  const marks = (await ask('mark verse at bar 9, pre chorus at 17, chorus at 25')).proposedActions.filter((a) => a.type === 'insertMarker');
  assert.deepStrictEqual(marks.map((a) => a.args.name), ['verse', 'pre chorus', 'chorus']);
});

test('a song layout nobody described waits for a yes, also when spoken', async () => {
  const count = async () => (await bridge.getMarkersAndRegions()).data.markers.length;
  const before = await count();
  await say('mark the song structure');
  assert.match(replies().at(-1), /^You gave no bar numbers, so this is a common song layout\./);
  assert.strictEqual(await count(), before);
  assert.strictEqual(store.pendingActions.requiresConfirmation, true);
  await say('cancel');
  await say('mark verse at bar 9, chorus at bar 25');
  assert.strictEqual(await count(), before + 2, 'sections that were named are added at once');
});

// ── Sections, places and quick follow-ups ───────────────────────────────────
const barSeconds = (bar) => (bar - 1) * 4 * 60 / bridge._bpm;
const barAt = (seconds) => Math.round(seconds * bridge._bpm / 240) + 1;
function songMap(...list) {
  bridge._markers = list.map(([name, bar], i) => ({ id: `m${i}`, name, position: barSeconds(bar) }));
  bridge._regions = [];
}
const calls = () => executed.map((p) => p.workflow || p.actionType);

test('"mark verse 1 at bar 9" marks bar 9, typed and spoken, and keeps the section\'s number', async () => {
  bridge._markers = [];
  bridge._regions = [];
  await say('mark verse 1 at bar 9 and chorus 1 at bar 25');
  const { markers, regions } = (await bridge.getMarkersAndRegions()).data;
  assert.deepStrictEqual(markers.map((m) => [m.name, barAt(m.position)]), [['verse 1', 9], ['chorus 1', 25]]);
  assert.deepStrictEqual(regions.map((r) => [barAt(r.start), barAt(r.end)]), [[9, 25]]);

  const { extractArgs } = require('../server/services/aiOrchestrator');
  const read = (text) => (extractArgs(text, 'mark_song_structure').sections || []).map((s) => `${s.name}@${s.startBar}`).join();
  assert.strictEqual(read('mark verse two at bar 41'), 'verse 2@41');
  assert.strictEqual(read('mark the second chorus at bar 57'), 'chorus 2@57');
  assert.strictEqual(read('intro bar 1, verse 1 bar 9, chorus 1 bar 25, verse 2 bar 41'), 'intro@1,verse 1@9,chorus 1@25,verse 2@41');
  assert.strictEqual(read('mark verse 9, chorus 25, bridge 33'), 'verse@9,chorus@25,bridge@33');
  assert.strictEqual(read('mark verse 1, chorus 1, verse 2, chorus 2'), '');
  await type('mark verse 2');
  assert.strictEqual(replies().at(-1), 'Which bar does verse 2 start at? Say it like "mark verse 2 at bar 41", or "drop a marker called verse 2" to put one at the cursor.');
  await type('mark the chorus');
  assert.match(replies().at(-1), /^Which bar does the chorus start at\? .*"mark chorus at bar 41"/);
  await type('mark the verse and the chorus');
  assert.strictEqual(replies().at(-1), 'Which bars do they start at? Say it like "mark verse at bar 9 and chorus at bar 25".');
});

test('"redo the chorus" sets up a punch-in there and does not redo the last undone change', async () => {
  songMap(['Verse 1', 9], ['Chorus', 25], ['Verse 2', 41], ['Outro', 57]);
  const { classifyIntent } = require('../server/services/aiOrchestrator');
  const intentOf = (text) => (classifyIntent(text) || {}).intent;
  for (const text of ['redo the chorus', 'redo verse 2', 'redo the last chorus', 'redo the chorus vocals']) assert.notStrictEqual(intentOf(text), 'redo', text);
  for (const text of ['redo', 'redo that', 'redo the last change', 'redo the chorus marker', 'redo the solo', 'redo it twice']) assert.strictEqual(intentOf(text), 'redo', text);
  await say('redo the chorus');
  assert.deepStrictEqual([executed.at(-1).workflow, executed.at(-1).args], ['preparePunchIn', { startBar: 25, endBar: 41 }]);
  await say('redo verse 2');
  assert.deepStrictEqual([executed.at(-1).workflow, executed.at(-1).args], ['preparePunchIn', { startBar: 41, endBar: 57 }]);
});

test('a punch on a numbered section uses that section, and a second punch keeps its length', async () => {
  songMap(['Verse 1', 9], ['Chorus', 25], ['Verse 2', 41], ['Bridge', 57], ['Outro', 73]);
  await say('loop verse 2');
  assert.deepStrictEqual(executed.at(-1).args, { startBar: 41, endBar: 57 });
  await say('punch in on the bridge');
  assert.deepStrictEqual([executed.at(-1).workflow, executed.at(-1).args], ['preparePunchIn', { startBar: 57, endBar: 73 }]);
  await say('loop the bridge');
  assert.deepStrictEqual(executed.at(-1).args, { startBar: 57, endBar: 73 }, 'the "Punch Start" marker does not end the bridge');
  const ran = executed.length;
  await say('loop verse 3');
  assert.match(replies().at(-1), /couldn't match "verse 3"/);
  assert.strictEqual(executed.length, ran);
});

test('"play from the chorus" and "start recording at bar 9" go there first, and say so', async () => {
  songMap(['Verse 1', 9], ['Chorus', 25]);
  const cursor = async () => (await transport()).playCursor;
  await say('play from the chorus');
  assert.deepStrictEqual(calls(), ['goToMarker', 'play']);
  assert.strictEqual(await cursor(), barSeconds(25));
  assert.strictEqual(replies().at(-1), 'Done! Went to "Chorus". Playback started there.');
  await say('stop');
  executed.length = 0;

  await type('start recording at bar 9');
  assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.label), ['Go to bar 9', 'Start recording']);
  await type('yes');
  assert.strictEqual(await cursor(), barSeconds(9));
  assert.strictEqual((await transport()).state, 'recording');
  assert.strictEqual(replies().at(-1), 'Done! Recording started from bar 9.');
  await say('stop');
  executed.length = 0;

  await say('play from the bridge');
  assert.deepStrictEqual(calls(), ['goToMarker'], 'no Bridge is marked, so nothing plays');
  assert.match(replies().at(-1), /No marker or region found matching "bridge"/);
  await say('play from the second to last bit');
  assert.match(replies().at(-1), /^I didn't catch where to start, so nothing was started\./);
  assert.strictEqual((await transport()).state, 'stopped');
  await type('play from here');
  assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.type), ['play']);
});

test('"go to verse two" is Verse 2, typed and spoken', async () => {
  songMap(['Verse 1', 9], ['Chorus', 25], ['Verse Two', 41]);
  for (const go of [say, type]) {
    await go('go to verse two');
    assert.strictEqual(replies().at(-1), 'Done! Went to "Verse Two".');
    await go('go to chorus one');
    assert.strictEqual(replies().at(-1), 'Done! Went to "Chorus".');
    await go('go to verse 3');
    assert.match(replies().at(-1), /No marker or region found matching "verse 3"/);
  }
});

test('a spoken "mute it" follows a select, a new track or a copy said just before', async () => {
  const mutedNames = async () => (await bridge.listTracks()).data.filter((t) => t.isMuted).map((t) => t.name);
  // The page is told nothing new in between: no syncTracks() here.
  recognizer.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: 'select the bass' }], { isFinal: true })] });
  await say('mute it');
  assert.deepStrictEqual(await mutedNames(), ['Bass Synth']);
  await say('create a new audio track called Harmony');
  await say('arm it');
  assert.strictEqual((await selected()).name, 'Harmony');
  assert.strictEqual((await selected()).isArmed, true);
  await say('duplicate the drums');
  await say('mute it');
  assert.deepStrictEqual(await mutedNames(), ['Drums Bus (Copy)', 'Bass Synth']);
});

test('an update that is a moment old does not undo what a command just changed', async () => {
  const old = { tracks: store.tracks, selectedTrack: store.selectedTrack };
  await say('select the bass');
  await say('turn up the bass');
  await say('turn up the bass');
  const seen = SP.PendingActions.withHeld(old);
  assert.strictEqual(seen.selectedTrack.name, 'Bass Synth');
  assert.strictEqual(Math.round(seen.tracks.find((t) => t.name === 'Bass Synth').volume * 100), 120, 'each step counts from the last');
  // Once REAPER agrees, its later updates are followed again.
  const now = (await bridge.listTracks()).data;
  SP.PendingActions.withHeld({ selectedTrack: now.find((t) => t.isSelected) });
  assert.strictEqual(SP.PendingActions.withHeld(old).selectedTrack.name, old.selectedTrack.name);
});

test('spoken "louder" reads a fader at 0 as 0, asks before a big jump, and never turns a track down', async () => {
  const lead = store.selectedTrack;
  const level = async () => (await selected()).volume;
  await bridge.setTrackVolume({ trackId: lead.id, volume: 0 });
  await syncTracks();
  await say('louder');
  assert.strictEqual(await level(), 0);
  assert.match(replies().at(-1), /^Raise "Lead Vocal" from 0% to 10%\?/);
  await say('cancel');
  await bridge.setTrackVolume({ trackId: lead.id, volume: 3 });
  await syncTracks();
  for (const ask of [say, type]) {
    await ask('turn it up');
    assert.match(replies().at(-1), /already at 300%/);
    assert.strictEqual(await level(), 3);
  }
});

test('mute and solo for one part of the song change nothing and say why; a track with that name still works', async () => {
  for (const ask of [say, type]) {
    await ask('mute the bass for the chorus');
    assert.match(replies().at(-1), /^I can only mute a track for the whole song/);
  }
  assert.deepStrictEqual(executed, []);
  await bridge.createTrack({ name: 'Chorus Pad' });
  await syncTracks();
  await say('mute the chorus pad');
  assert.strictEqual((await bridge.listTracks()).data.find((t) => t.name === 'Chorus Pad').isMuted, true);
});

test('"pan the bass left 30" is 30%, typed and spoken', async () => {
  const pan = async () => (await bridge.listTracks()).data.find((t) => t.name === 'Bass Synth').pan;
  await say('pan the bass left 30');
  assert.strictEqual(await pan(), -0.3);
  await type('pan the bass right 40');
  await type('yes');
  assert.strictEqual(await pan(), 0.4);
});

test('a spoken command about one track leaves a typed proposal waiting', async () => {
  await type('rough mix');
  const waiting = store.pendingActions;
  assert.ok(waiting.actions.length > 1);
  await say('mute the bass');
  await say('turn the drums down 2 db');
  assert.strictEqual(store.pendingActions, waiting);
  await say('yes');
  assert.strictEqual(executed.at(-1).workflow, 'roughMix');
  assert.deepStrictEqual(store.pendingActions, []);
});
