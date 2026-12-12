const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// A key press goes down through the capture listeners, then up through the others,
// in the order they were added, until one stops it.
const listeners = { capture: [], bubble: [] };
const elements = {};
function element(id, hidden = true) {
  const classes = new Set(hidden ? ['hidden'] : []);
  return {
    id,
    innerHTML: '',
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    addEventListener() {},
    querySelector: () => ({ addEventListener() {} })
  };
}
elements['confirm-modal'] = element('confirm-modal');
global.document = {
  activeElement: null,
  addEventListener: (type, fn, capture) => { if (type === 'keydown') listeners[capture ? 'capture' : 'bubble'].push(fn); },
  getElementById: (id) => elements[id] || null,
  createElement: () => element('help'),
  body: { appendChild() {} }
};
const sent = [];
global.window = { SessionPilot: {
  State: { get: () => ({ transportState: 'recording' }), set() {}, on() {}, addActionLogEntry() {} },
  API: { executeAction: async (payload) => { sent.push(payload.actionType); return { ok: true }; } }
} };
for (const file of ['confirmModal', 'keyboardShortcuts', 'helpOverlay']) {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, `../public/components/${file}.js`), 'utf8'));
}
const { ConfirmModal, KeyboardShortcuts, HelpOverlay } = window.SessionPilot;
// The order app.js starts them in.
ConfirmModal.init();
KeyboardShortcuts.init();
HelpOverlay.init();

function press(key) {
  sent.length = 0;
  let stopped = false;
  const event = { key, preventDefault() {}, stopImmediatePropagation() { stopped = true; } };
  for (const fn of [...listeners.capture, ...listeners.bubble]) {
    if (stopped) break;
    fn(event);
  }
  return [...sent];
}

test('Escape closes Help without stopping the recording; pressed again, it stops', () => {
  HelpOverlay.show();
  assert.deepStrictEqual(press('Escape'), []);
  assert.deepStrictEqual(press('Escape'), ['stop']);
});

test('Escape closes the confirm dialog without stopping the recording', () => {
  elements['confirm-modal'].classList.remove('hidden');
  assert.deepStrictEqual(press('Escape'), []);
  assert.ok(elements['confirm-modal'].classList.contains('hidden'));
  assert.deepStrictEqual(press('Escape'), ['stop']);
});
