const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// The page's buttons, keys and API client, with a stand-in for the server: what is sent,
// in which order, and what the page says when REAPER refuses.
const elements = {};
function button(index) {
  return { dataset: { actionIndex: String(index) }, handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn; } };
}
let buttons = [];
global.document = {
  activeElement: null,
  handlers: {},
  addEventListener(type, fn) { this.handlers[type] = fn; },
  getElementById: (id) => (elements[id] = elements[id] || {
    id,
    set innerHTML(html) { buttons = [...html.matchAll(/data-action-index="(\d+)"[^>]*title="([^"]*)"/g)].map((m) => Object.assign(button(m[1]), { title: m[2] })); },
    querySelectorAll: () => buttons
  })
};
const store = { selectedTrack: null, session: { transportState: 'stopped' } };
const chat = [];
const sent = [];
let respond = async () => ({ ok: true });
global.window = { SessionPilot: {
  State: { get: (k) => store[k], set: (k, v) => { store[k] = v; }, on() {}, addChatMessage: (role, text) => chat.push(text), addActionLogEntry() {} },
  WS: { refresh() {} }
} };
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  sent.push(body);
  const result = await respond(body);
  return { ok: true, json: async () => result };
};
for (const file of ['modules/api.js', 'components/connectionStatus.js', 'components/keyboardShortcuts.js', 'components/quickActions.js']) {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, '../public', file), 'utf8'));
}
const { API, KeyboardShortcuts, QuickActions } = window.SessionPilot;
KeyboardShortcuts.init();
QuickActions.init();
const press = (title) => buttons.find((b) => b.title === title).handlers.click();

test.beforeEach(() => { chat.length = 0; sent.length = 0; respond = async () => ({ ok: true }); });

test('what is asked for right after clicking a track waits until it is selected; stop does not', async () => {
  let finish;
  respond = (body) => (body.actionType === 'selectTrack' ? new Promise((resolve) => { finish = () => resolve({ ok: true }); }) : Promise.resolve({ ok: true }));
  const select = API.executeAction({ actionType: 'selectTrack', args: { trackId: 't2' } });
  const arm = API.executeAction({ actionType: 'armTrack', args: {} });
  const said = API.sendChat('mute it');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await API.executeAction({ actionType: 'stop', args: {} });
  assert.deepStrictEqual(sent.map((b) => b.actionType || b.message), ['selectTrack', 'stop']);
  finish();
  await Promise.all([select, arm, said]);
  assert.deepStrictEqual(sent.map((b) => b.actionType || b.message), ['selectTrack', 'stop', 'armTrack', 'mute it']);
});

test('a track that could not be selected does not block what follows', async () => {
  respond = async (body) => { if (body.actionType === 'selectTrack') throw new Error('offline'); return { ok: true }; };
  await assert.rejects(API.executeAction({ actionType: 'selectTrack', args: {} }));
  assert.deepStrictEqual(await API.executeAction({ actionType: 'play', args: {} }), { ok: true });
});

test('"Arm Selected" sends the track on the panel and names it', async () => {
  store.selectedTrack = { id: 't2', index: 1, name: 'Bass Synth' };
  await press('Arm Selected');
  assert.deepStrictEqual(sent[0].args, { trackId: 't2', expect: { trackName: 'Bass Synth' } });
  assert.match(chat.at(-1), /"Bass Synth" is armed for recording/);
  await press('Monitor Off');
  assert.deepStrictEqual(sent[1].args, { enabled: false, trackId: 't2', expect: { trackName: 'Bass Synth' } });
  store.selectedTrack = null;
  await press('Arm Selected');
  assert.strictEqual(sent.length, 2, 'nothing is sent without a track');
  assert.match(chat.at(-1), /select a track first/);
});

test('the R key says why recording did not start', async () => {
  respond = async () => ({ ok: false, error: 'No tracks are armed for recording.' });
  document.handlers.keydown({ key: 'r', preventDefault() {} });
  for (let i = 0; i < 50 && !chat.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepStrictEqual(chat, ['**Record** did not work: No tracks are armed for recording.']);
});

test('Song Map shows its layout and waits; a preview with nothing to do says why', async () => {
  respond = async () => ({ ok: true, data: { summary: 'x', proposedActions: [{ type: 'insertMarker' }] } });
  await press('Song Map');
  assert.deepStrictEqual(sent, [{ workflow: 'markSongStructure', args: {} }], 'only the preview is asked for');
  assert.strictEqual(store.pendingActions.requiresConfirmation, true);
  respond = async () => ({ ok: true, data: { summary: 'This session has none.', proposedActions: [] } });
  await press('Rough Mix');
  assert.strictEqual(chat.at(-1), '**Rough Mix** -- This session has none.');
});
