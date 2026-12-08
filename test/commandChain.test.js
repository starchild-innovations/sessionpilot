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

test('one typed command still shows its own proposed action', async () => {
  await type('Hit play');
  assert.deepStrictEqual(store.pendingActions.actions.map((a) => a.type), ['play']);
  assert.strictEqual(SP.PendingActions.isStepPlan(store.pendingActions), false);
  assert.deepStrictEqual(executed, []);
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
