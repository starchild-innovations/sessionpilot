const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Load the page's own modules with a small stand-in for the browser, then click
// "Confirm plan" and look at what the page sends to the server.
const elements = {};
function element(id) {
  if (!elements[id]) {
    elements[id] = {
      id,
      innerHTML: '',
      disabled: false,
      textContent: '',
      handlers: {},
      addEventListener(type, fn) { this.handlers[type] = fn; }
    };
  }
  return elements[id];
}
global.document = {
  getElementById: (id) => {
    // Buttons exist only while the plan that drew them is on screen.
    const area = elements['action-cards-area'];
    if (id === 'action-cards-area') return element(id);
    return area && area.innerHTML.includes(`id="${id}"`) ? element(id) : null;
  },
  createElement: () => ({ set textContent(v) { this.innerHTML = String(v); }, innerHTML: '' })
};
global.window = global.window || {};
window.SessionPilot = window.SessionPilot || {};

const sent = [];
const chat = [];
const store = { pendingActions: [] };
const listeners = {};
let refreshed = 0;
let nextResults = [];
window.SessionPilot.State = {
  get: (k) => store[k],
  set: (k, v) => { store[k] = v; if (listeners[k]) listeners[k](v); },
  on: (k, fn) => { listeners[k] = fn; },
  addChatMessage: (role, text) => chat.push(text),
  addActionLogEntry: () => {}
};
window.SessionPilot.API = {
  executeAction: async (payload) => { sent.push(payload); return nextResults.shift() || { ok: true, data: { summary: 'ok' } }; }
};
window.SessionPilot.WS = { refresh: () => { refreshed += 1; } };

for (const file of ['modules/pendingActions.js', 'modules/actionQueue.js', 'components/actionCards.js']) {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, '../public', file), 'utf8'));
}
window.SessionPilot.ActionCards.init();

function reset() {
  sent.length = 0;
  chat.length = 0;
  refreshed = 0;
  nextResults = [];
}

async function confirmPlan(pending) {
  window.SessionPilot.State.set('pendingActions', pending);
  const button = document.getElementById('action-plan-confirm');
  assert.ok(button, 'a multi-step plan shows a Confirm plan button');
  await button.handlers.click();
}

test('steps that have not run show no tick or cross', () => {
  const step = (label) => ({ type: 'muteTrack', label, description: 'About it.', args: {} });
  for (const actions of [[step('One')], [step('One'), step('Two')], [{ ...step('One'), riskLevel: 'high' }]]) {
    window.SessionPilot.State.set('pendingActions', { actions, requiresConfirmation: true, context: {} });
    const html = document.getElementById('action-cards-area').innerHTML;
    assert.match(html, /One/);
    assert.doesNotMatch(html, /[\u2713\u2717]/);
  }
  window.SessionPilot.State.set('pendingActions', []);
});

// What the server returns for "rough mix": six preview steps and the workflow's name.
const roughMixPending = () => ({
  actions: [
    { type: 'setTrackVolume', label: 'Set Lead Vocal to 0dB', args: { trackName: 'Lead Vocal', volume: 1 } },
    { type: 'setTrackPan', label: 'Pan Double L', args: { trackName: 'Double L', pan: -0.6 } },
    { type: 'setTrackPan', label: 'Pan Double R', args: { trackName: 'Double R', pan: 0.6 } },
    { type: 'setTrackVolume', label: 'Set Adlibs to -3dB', args: { trackName: 'Adlibs', volume: 0.7 } },
    { type: 'createTrack', label: 'Create "Vocal Bus"', args: { name: 'Vocal Bus' } },
    { type: 'createSend', label: 'Route vocals to Vocal Bus', args: {} }
  ],
  context: { workflow: 'roughMix', args: { doublePan: 0.6 } },
  requiresConfirmation: true,
  isPlan: true
});

test('confirming a workflow plan runs the workflow once, not its preview steps one by one', async () => {
  reset();
  nextResults = [{ ok: true, data: { summary: 'Quick rough mix done.' } }];
  await confirmPlan(roughMixPending());
  assert.deepStrictEqual(sent, [{ workflow: 'roughMix', args: { doublePan: 0.6 }, confirmed: true }]);
  assert.deepStrictEqual(chat, ['Done! Quick rough mix done.']);
  assert.strictEqual(refreshed, 1);
  assert.deepStrictEqual(store.pendingActions, []);
});

test('a workflow that failed is reported with the server\'s reason', async () => {
  reset();
  nextResults = [{ ok: false, error: "REAPER isn't connected, so nothing was changed." }];
  await confirmPlan(roughMixPending());
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(chat, ["Something went wrong: REAPER isn't connected, so nothing was changed."]);
});

test('a plan of direct actions runs each step in order and then refreshes, with no false failure line', async () => {
  reset();
  await confirmPlan({
    actions: [
      { type: 'createMidiTrack', label: 'Create MIDI track', args: { name: 'Chords' } },
      { type: 'insertMidiNotes', label: 'Write chords', args: { notes: [{ pitch: 60 }] } }
    ],
    context: {},
    requiresConfirmation: false,
    isPlan: true
  });
  assert.deepStrictEqual(sent.map((p) => p.actionType), ['createMidiTrack', 'insertMidiNotes']);
  assert.deepStrictEqual(chat, ['Done! Completed all 2 steps of the plan.']);
  assert.strictEqual(refreshed, 1);
});

test('a workflow inside a longer plan is sent as a workflow', async () => {
  reset();
  await confirmPlan({
    actions: [
      { type: 'createTrack', label: 'Create track', args: { name: 'Harmony' } },
      { type: 'runWorkflow', workflow: 'roughMix', args: { doublePan: 1 }, label: 'Run workflow: roughMix' }
    ],
    context: {},
    requiresConfirmation: true,
    isPlan: true
  });
  assert.deepStrictEqual(sent, [
    { actionType: 'createTrack', args: { name: 'Harmony' }, confirmed: true },
    { workflow: 'roughMix', args: { doublePan: 1 }, confirmed: true }
  ]);
});

test('a plan stops at the step that failed and says which', async () => {
  reset();
  nextResults = [{ ok: true }, { ok: false, error: 'Track not found' }];
  await confirmPlan({
    actions: [
      { type: 'createTrack', label: 'a', args: {} },
      { type: 'armTrack', label: 'b', args: {} },
      { type: 'record', label: 'c', args: {} }
    ],
    context: {},
    isPlan: true
  });
  assert.strictEqual(sent.length, 2);
  assert.deepStrictEqual(chat, ['Plan stopped at step 2 of 3: Track not found']);
});
