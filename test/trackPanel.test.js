const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const MockBridge = require('../server/bridge/MockReaperBridge');

// The track panel and the track list, drawn from what the server really sends for a
// track. (They once read other field names and showed "Not Armed" for every track.)
const elements = {};
function element(id) {
  if (!elements[id]) {
    elements[id] = { id, innerHTML: '', style: { display: 'none' }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  }
  return elements[id];
}
global.document = {
  getElementById: element,
  addEventListener() {},
  createElement: () => ({ set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }, innerHTML: '' })
};
const store = {};
const listeners = {};
global.window = { SessionPilot: {
  State: {
    get: (k) => store[k],
    set: (k, v) => { store[k] = v; (listeners[k] || []).forEach((fn) => fn(v)); },
    on: (k, fn) => { (listeners[k] = listeners[k] || []).push(fn); },
    emit() {},
    addChatMessage() {}
  }
} };
for (const file of ['trackPanel', 'sidebar']) {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, `../public/components/${file}.js`), 'utf8'));
}
const { State, TrackPanel, Sidebar } = window.SessionPilot;
TrackPanel.init();
Sidebar.init();

const asSent = (data) => JSON.parse(JSON.stringify(data));
const panel = () => element('selected-track-panel').innerHTML;

test('the panel and the list show the state and plugins the server reports', async () => {
  const bridge = new MockBridge();
  bridge._simulateLatency = async () => {};
  const lead = (await bridge.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  await bridge.selectTrack({ trackId: lead.id });
  await bridge.armTrack({ trackId: lead.id });
  await bridge.toggleMonitoring({ trackId: lead.id, enabled: true });
  await bridge.muteTrack({ trackId: lead.id, enabled: true });
  await bridge.soloTrack({ trackId: lead.id, enabled: true });
  State.set('selectedTrack', asSent((await bridge.getSelectedTrack()).data));
  State.set('tracks', asSent((await bridge.listTracks()).data));

  assert.match(panel(), /"track-badge armed">Armed</);
  assert.match(panel(), />Monitor On</);
  assert.match(panel(), />Muted</);
  assert.match(panel(), />Solo</);
  assert.match(panel(), /Input 1 \(Mic\)/);
  for (const fx of lead.fxNames) assert.match(panel(), new RegExp(`>${fx}</div>`));
  const row = element('track-list').innerHTML.split('class="track-row').find((html) => html.includes('Lead Vocal'));
  assert.strictEqual((row.match(/track-dot \w+ visible/g) || []).length, 4);

  await bridge.disarmTrack({ trackId: lead.id });
  await bridge.toggleMonitoring({ trackId: lead.id, enabled: false });
  await bridge.muteTrack({ trackId: lead.id, enabled: false });
  await bridge.soloTrack({ trackId: lead.id, enabled: false });
  State.set('selectedTrack', asSent((await bridge.getSelectedTrack()).data));
  assert.match(panel(), />Not Armed</);
  assert.match(panel(), />Monitor Off</);
  assert.ok(!/>Muted<|>Solo</.test(panel()));
});

test('an update that changes nothing on the panel leaves it alone', async () => {
  const bridge = new MockBridge();
  const track = asSent((await bridge.getSelectedTrack()).data);
  State.set('selectedTrack', { ...track, peakL: 0.1 });
  element('selected-track-panel').innerHTML = 'untouched';
  State.set('selectedTrack', { ...track, peakL: 0.7 });
  assert.strictEqual(panel(), 'untouched');
  State.set('selectedTrack', { ...track, isMuted: true });
  assert.match(panel(), />Muted</);
});

test('until the server says what is connected, the header says "Connecting…", not "REAPER Connected"', () => {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, '../public/components/connectionStatus.js'), 'utf8'));
  const show = (connection) => { window.SessionPilot.ConnectionStatus.renderConnection(connection); return element('connection-status').innerHTML; };
  assert.match(show({ connected: true, bridgeType: 'connecting' }), /Connecting…/);
  assert.doesNotMatch(show({ connected: true, bridgeType: 'connecting' }), /REAPER Connected|bridge-type/);
  assert.match(show({ connected: true, bridgeType: 'mock' }), /Simulated session \(no REAPER\)/);
  assert.match(show({ connected: true, bridgeType: 'json_queue' }), /REAPER Connected/);
  const ws = fs.readFileSync(path.join(__dirname, '../public/modules/websocket.js'), 'utf8');
  assert.match(ws, /State\(\)\.set\('connection', \{ connected: true, bridgeType: 'connecting' \}\)/);
});

test('a project name is shown as text, never as markup', () => {
  // eslint-disable-next-line no-eval
  eval(fs.readFileSync(path.join(__dirname, '../public/components/connectionStatus.js'), 'utf8'));
  const session = { projectName: '<img src=x onerror=alert(1)>" onclick="x', bpm: 120, trackCount: 1 };
  State.set('session', session);
  window.SessionPilot.ConnectionStatus.renderTransport(session);
  for (const id of ['session-summary', 'transport-display']) {
    assert.doesNotMatch(element(id).innerHTML, /<img/, id);
    assert.match(element(id).innerHTML, /&lt;img/, id);
  }
  assert.doesNotMatch(element('transport-display').innerHTML, /" onclick="/);
});

test('a MIDI track is not shown as having no input', async () => {
  const bridge = new MockBridge();
  const track = asSent((await bridge.createMidiTrack({ name: 'Keys' })).data);
  State.set('selectedTrack', track);
  assert.doesNotMatch(panel(), /Not set/);
  assert.match(panel(), />MIDI</);
  assert.match(panel(), /All Channels/);
});
