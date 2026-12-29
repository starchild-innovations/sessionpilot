const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const serverLog = require('../server/services/actionLog');

// The action log panel, drawn from the server's own log entries and from the page's.
// (It once read only the page's field, and showed a red cross for every server entry.)
const panel = { innerHTML: '', querySelector: () => null };
global.document = {
  getElementById: () => panel,
  createElement: () => ({ set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }, innerHTML: '' })
};
global.setInterval = () => 0;
let draw;
let log = [];
global.window = { SessionPilot: { State: { get: () => log, set() {}, on: (_k, fn) => { draw = fn; } } } };
// eslint-disable-next-line no-eval
eval(fs.readFileSync(path.join(__dirname, '../public/components/actionLog.js'), 'utf8'));
window.SessionPilot.ActionLog.init();
const show = (entries) => { log = JSON.parse(JSON.stringify(entries)); draw(log); return panel.innerHTML; };

test('entries from the server show whether they worked', () => {
  serverLog.clear();
  serverLog.logExecution({ type: 'muteTrack', label: 'muteTrack', ok: true });
  let html = show(serverLog.getRecent());
  assert.match(html, /action-log-status success">\u2713/);
  assert.match(html, /Mute track/);
  assert.match(html, /badge execution">execution/);
  serverLog.clear();
  serverLog.logExecution({ type: 'muteTrack', label: 'muteTrack', ok: false });
  html = show(serverLog.getRecent());
  assert.match(html, /action-log-status failure">\u2717/);
});

test('a proposal is neither a success nor a failure, and has a name', () => {
  serverLog.clear();
  serverLog.logProposal({ actions: [], source: 'roughMix' });
  const html = show(serverLog.getRecent());
  assert.match(html, /Rough mix/);
  assert.match(html, /badge proposal">proposal/);
  assert.doesNotMatch(html, /status (success|failure)/);
});

test("the page's own entries still show their status and label", () => {
  assert.match(show([{ label: 'Undo', status: 'success', type: 'execution' }]), /status success[\s\S]*>Undo</);
  assert.match(show([{ label: 'Undo', status: 'failure', type: 'execution' }]), /status failure[\s\S]*>Undo</);
});
