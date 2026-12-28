const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

// Templates and the profile go to a temp folder, never the project's own.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-actions-'));
process.env.USER_PROFILE_PATH = process.env.USER_PROFILE_PATH || path.join(tmp, 'profile.json');
process.env.SESSIONPILOT_TEMPLATES_DIR = path.join(tmp, 'templates');

const express = require('express');
const WebSocket = require('ws');
const MockBridge = require('../server/bridge/MockReaperBridge');
const workflowService = require('../server/services/workflowService');

let server;
let wsSetup;
let bridge;
let base;

function freshBridge() {
  const b = new MockBridge();
  b._simulateLatency = async () => {};
  return b;
}

async function api(method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return res.json();
}

const trackNamed = async (name) => (await bridge.listTracks()).data.find((t) => t.name === name);

before(async () => {
  bridge = freshBridge();
  const app = express();
  app.use(express.json());
  app.use(require('../server/routes/session')(bridge));
  app.use(require('../server/routes/actions')(bridge));
  server = http.createServer(app);
  wsSetup = require('../server/websocket')(server, bridge);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const client of wsSetup.wss.clients) client.terminate();
  await new Promise((resolve) => wsSetup.wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a rough mix run as a workflow changes the doubles and adlibs, not the selected track', async () => {
  const before = await trackNamed('Lead Vocal');
  const result = await api('POST', '/api/actions/execute', { workflow: 'roughMix', args: {}, confirmed: true });
  assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 200));
  assert.strictEqual((await trackNamed('Vocal Double L')).pan, -0.6);
  assert.strictEqual((await trackNamed('Vocal Double R')).pan, 0.6);
  assert.strictEqual((await trackNamed('Adlibs')).volume, 0.7);
  assert.strictEqual((await trackNamed('Lead Vocal')).pan, before.pan);
  assert.ok(await trackNamed('Vocal Bus'));
});

test('a bar that is not a bar number is refused, not passed on', async () => {
  const markers = async () => (await bridge.getMarkersAndRegions()).data.markers.length;
  const count = await markers();
  for (const body of [
    { actionType: 'goToPosition', args: { bar: 'abc' } },
    { actionType: 'goToPosition', args: { bar: 0 } },
    { actionType: 'goToPosition', args: { position: -3 } },
    { actionType: 'insertMarker', args: { name: 'X', bar: -5 } },
    { actionType: 'insertMarker', args: { name: 'X', bar: 2.5 } }
  ]) {
    const r = await api('POST', '/api/actions/execute', body);
    assert.strictEqual(r.ok, false, JSON.stringify(body));
    assert.match(r.error, /needs a (?:bar number of 1 or more|position in seconds of 0 or more)\. Nothing was changed\./);
  }
  assert.strictEqual(await markers(), count);
  const go = await api('POST', '/api/actions/execute', { actionType: 'goToPosition', args: { bar: '9' } });
  assert.strictEqual(go.ok, true);
  const mark = await api('POST', '/api/actions/execute', { actionType: 'insertMarker', args: { name: 'Hook', bar: 12, position: null } });
  assert.strictEqual(mark.ok, true);
  assert.strictEqual(await markers(), count + 1);
});

test('a workflow that asks first is refused without confirmed:true', async () => {
  const names = async () => (await bridge.listTracks()).data.map((t) => `${t.name}:${t.parentTrackId || ''}`);
  const before = await names();
  const refused = await api('POST', '/api/actions/execute', { workflow: 'organizeSessionTracks', args: {} });
  assert.strictEqual(refused.ok, false);
  assert.match(refused.error, /requires confirmation/);
  assert.deepStrictEqual(await names(), before, 'nothing was organized');
  // A read-only workflow needs no confirmation.
  const check = await api('POST', '/api/actions/execute', { workflow: 'preflightCheck', args: {} });
  assert.doesNotMatch(String(check.error || ''), /requires confirmation/);
  const listed = workflowService.listWorkflows();
  assert.strictEqual(listed.find((w) => w.name === 'organizeSessionTracks').requiresConfirmation, true);
  assert.strictEqual(listed.find((w) => w.name === 'preflightCheck').requiresConfirmation, false);
});

test('an inherited name such as "constructor" is not an action or a workflow', async () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const action = await api('POST', '/api/actions/execute', { actionType: name });
    assert.strictEqual(action.ok, false, name);
    assert.match(action.error, /Unknown action type/);
    assert.ok(!JSON.stringify(action).includes('_projectPath'), 'bridge internals leaked');
    const wf = await api('POST', '/api/actions/execute', { workflow: name, confirmed: true });
    assert.strictEqual(wf.ok, false, name);
    assert.match(wf.error, /Unknown workflow/);
    const preview = await api('POST', '/api/actions/preview', { workflow: name });
    assert.strictEqual(preview.ok, false, name);
    assert.match(preview.error, /Unknown workflow/);
  }
});

test('a volume or pan that is not a number changes nothing', async () => {
  const lead = await trackNamed('Lead Vocal');
  for (const volume of ['loud', null, undefined, {}, NaN]) {
    const r = await api('POST', '/api/actions/execute', { actionType: 'setTrackVolume', args: { trackId: lead.id, volume } });
    assert.strictEqual(r.ok, false, String(volume));
    assert.match(r.error, /numeric volume/);
  }
  const pan = await api('POST', '/api/actions/execute', { actionType: 'setTrackPan', args: { trackId: lead.id, pan: 'left' } });
  assert.strictEqual(pan.ok, false);
  const after = await trackNamed('Lead Vocal');
  assert.strictEqual(after.volume, lead.volume);
  assert.strictEqual(after.pan, lead.pan);
  // A numeric string is still a number.
  const ok = await api('POST', '/api/actions/execute', { actionType: 'setTrackVolume', args: { trackId: lead.id, volume: '0.5' } });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual((await trackNamed('Lead Vocal')).volume, 0.5);
});

test('a failed action carries a plain "error" message for the page', async () => {
  const r = await api('POST', '/api/actions/execute', { actionType: 'goToMarker', args: { name: 'verse 9' } });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /No marker or region found matching "verse 9"/);
});

test('templates: save, list and load by name from the action route', async () => {
  const tracksBefore = (await bridge.listTracks()).data.length;
  const saved = await api('POST', '/api/actions/execute', { actionType: 'saveSessionTemplate', args: { name: 'My Session' } });
  assert.strictEqual(saved.ok, true, JSON.stringify(saved).slice(0, 200));
  assert.match(saved.data.summary, /Saved template "My Session"/);

  const list = await api('GET', '/api/session-templates');
  assert.deepStrictEqual(list.data.map((t) => t.name), ['My Session']);

  const loaded = await api('POST', '/api/actions/execute', { actionType: 'loadSessionTemplate', args: { name: 'my session' }, confirmed: true });
  assert.strictEqual(loaded.ok, true, JSON.stringify(loaded).slice(0, 200));
  assert.strictEqual(loaded.data.tracksCreated, tracksBefore);
  const all = (await bridge.listTracks()).data;
  assert.strictEqual(all.length, tracksBefore * 2);
  // The copies come back with the saved level and pan (set by the rough mix above).
  assert.deepStrictEqual(all.filter((t) => t.name === 'Vocal Double L').map((t) => t.pan), [-0.6, -0.6]);
  assert.deepStrictEqual(all.filter((t) => t.name === 'Adlibs').map((t) => t.volume), [0.7, 0.7]);

  const missing = await api('POST', '/api/actions/execute', { actionType: 'loadSessionTemplate', args: { name: 'nope' }, confirmed: true });
  assert.strictEqual(missing.ok, false);
  assert.match(missing.error, /no saved template called "nope"/);

  const unnamed = await api('POST', '/api/actions/execute', { actionType: 'saveSessionTemplate', args: {} });
  assert.strictEqual(unnamed.ok, false);
});

test('a template id cannot reach outside the templates folder or show a file path', async () => {
  const victim = path.join(tmp, 'victim.json');
  fs.writeFileSync(victim, '{"secret":true}');
  for (const id of ['..%2fvictim', '..%2f..%2fpackage', 'victim', '%2e%2e%2fvictim', 'a'.repeat(300)]) {
    const got = await api('GET', `/api/session-templates/${id}`);
    assert.strictEqual(got.ok, false, id);
    assert.strictEqual(got.error, 'Template not found.', id);
    const del = await api('DELETE', `/api/session-templates/${id}`);
    assert.strictEqual(del.ok, false, id);
    assert.strictEqual(del.error, 'Template not found.', id);
    const load = await api('POST', `/api/session-templates/${id}/load`);
    assert.strictEqual(load.ok, false, id);
  }
  assert.ok(fs.existsSync(victim), 'a file outside the templates folder was deleted');
  // A well-formed id that doesn't exist: no path in the message.
  const none = await api('GET', '/api/session-templates/00000000-0000-4000-8000-000000000000');
  assert.strictEqual(none.error, 'Template not found.');
});

test('with REAPER not connected, nothing is run and nothing is reported as done', async () => {
  bridge._connected = false;
  try {
    const wf = await api('POST', '/api/actions/execute', { workflow: 'setupLeadVocal', args: {}, confirmed: true });
    assert.strictEqual(wf.ok, false);
    assert.match(wf.error, /REAPER isn't connected, so nothing was changed/);
    const action = await api('POST', '/api/actions/execute', { actionType: 'play', args: {} });
    assert.strictEqual(action.ok, false);
    assert.match(action.error, /REAPER isn't connected/);
  } finally {
    bridge._connected = true;
  }
});

test('a workflow whose steps time out is reported as failed, and the later steps are not sent', async () => {
  const b = freshBridge();
  const sent = [];
  // A session without a "Lead Vocal", so the workflow has to create one.
  b.listTracks = async () => ({ ok: true, data: [], warnings: [], errors: [] });
  b.createTrack = async (args) => {
    sent.push('createTrack');
    return { ok: false, data: null, warnings: [], errors: ['Command timed out after 5000ms: createTrack'] };
  };
  const realArm = b.armTrack.bind(b);
  b.armTrack = async (args) => { sent.push('armTrack'); return realArm(args); };
  const result = await workflowService.executeWorkflow(b, 'setupLeadVocal', {});
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /REAPER stopped answering at "create track" .* the rest of "New Vocal Track" was not run/);
  assert.deepStrictEqual(sent, ['createTrack']);
});

test('a workflow step REAPER refuses makes the workflow "partly done", not done', async () => {
  const b = freshBridge();
  b.setTrackColor = async () => ({ ok: false, data: null, warnings: [], errors: ['Track not found'] });
  const result = await workflowService.executeWorkflow(b, 'colorCodeVocals', {});
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /only partly done/);
  assert.match(result.error, /^"Color Vocals" was only partly done: .*set track color: Track not found/);
});

test('every workflow still completes against the simulated session', async () => {
  const args = {
    preparePunchIn: { startBar: 8, endBar: 16 },
    quickPunchLoop: { startBar: 8, endBar: 16 },
    markSongStructure: { sections: [{ name: 'verse', bar: 9 }, { name: 'chorus', bar: 25 }] },
    sessionNotes: { note: 'check the second verse' },
    batchRecording: { songs: [{ name: 'One' }, { name: 'Two' }] },
    exportBounce: { mode: 'mix' }
  };
  for (const wf of workflowService.listWorkflows()) {
    const result = await workflowService.executeWorkflow(freshBridge(), wf.name, args[wf.name] || {});
    assert.strictEqual(result.ok, true, `${wf.name}: ${result.error}`);
  }
});

test('the headphone mix sends from the vocal track and says when the reverb was not added', async () => {
  const b = freshBridge();
  const sends = [];
  const realSend = b.createSend.bind(b);
  b.createSend = async (args) => { sends.push(args); return realSend(args); };
  const lead = (await b.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  const result = await workflowService.executeWorkflow(b, 'setupHeadphoneMix', {});
  assert.strictEqual(result.ok, true, result.error);
  const cue = (await b.listTracks()).data.find((t) => t.name === 'Cue Mix');
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].fromTrackId, lead.id);
  assert.strictEqual(sends[0].toTrackId, cue.id);
  // The simulated session has no "ReaVerbate" chain, so the reply must not claim one.
  assert.match(result.data.summary, /couldn't add ReaVerbate/);
  assert.deepStrictEqual(cue.fxNames, []);
});

test('a mix workflow leaves the track selected that was selected before', async () => {
  for (const name of ['roughMix', 'setupHeadphoneMix']) {
    const b = freshBridge();
    const before = (await b.getSelectedTrack()).data.name;
    const result = await workflowService.executeWorkflow(b, name, {});
    assert.strictEqual(result.ok, true, result.error);
    assert.strictEqual((await b.getSelectedTrack()).data.name, before, name);
  }
});

test('a rough mix names the tracks it left as they were', async () => {
  const b = freshBridge();
  await b.createTrack({ name: 'Adlib 2' });
  const result = await workflowService.executeWorkflow(b, 'roughMix', {});
  assert.match(result.data.summary, /"Adlibs" at 70%/);
  assert.match(result.data.summary, /Left as it is: "Adlib 2"\./);
});

test('a section of the simulated session is given in the bars it lies on', async () => {
  const contextBuilder = require('../server/services/contextBuilder');
  const b = freshBridge();
  const context = await contextBuilder.buildSessionContext(b);
  const chorus = context.sections.find((s) => s.name === 'Chorus' && s.source === 'region');
  const region = (await b.createRegion({ name: 'x', startBar: chorus.startBar, endBar: chorus.endBar })).data;
  const bar = (60 / context.session.bpm) * 4;
  assert.ok(Math.abs(region.start - chorus.start) <= bar / 2, `starts at ${region.start}, not ${chorus.start}`);
  assert.ok(Math.abs(region.end - chorus.end) <= bar / 2, `ends at ${region.end}, not ${chorus.end}`);
});

test('colour-coding vocals leaves the drum bus alone and tells left from right', async () => {
  const b = freshBridge();
  const drumsBefore = (await b.listTracks()).data.find((t) => t.name === 'Drums Bus').color;
  const result = await workflowService.executeWorkflow(b, 'colorCodeVocals', {});
  assert.strictEqual(result.ok, true);
  const tracks = (await b.listTracks()).data;
  const colour = (name) => tracks.find((t) => t.name === name).color;
  assert.strictEqual(colour('Drums Bus'), drumsBefore);
  assert.strictEqual(colour('Vocal Double L'), '#e67e22');
  assert.strictEqual(colour('Vocal Double R'), '#f39c12');
  assert.strictEqual(colour('Lead Vocal'), '#e74c3c');
});

test('the simulated session keeps a plugin setting and selects a new track, like REAPER', async () => {
  const b = freshBridge();
  const lead = (await b.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  const fxIndex = lead.fxNames.indexOf('ReaComp');
  assert.ok(fxIndex >= 0, 'the mock Lead Vocal has ReaComp');
  const set = await b.setFxParameter({ trackId: lead.id, fxIndex, paramIndex: 1, value: 0.9 });
  assert.strictEqual(set.ok, true);
  const params = (await b.getFxParameters({ trackId: lead.id, fxIndex })).data.params;
  assert.strictEqual(params[1].value, 0.9);
  assert.strictEqual(params[1].formattedValue, '90%');

  const made = await b.createTrack({ name: 'Scratch' });
  assert.strictEqual((await b.getSelectedTrack()).data.id, made.data.id);

  const marker = await b.insertMarker({ name: 'Hook', bar: 12 });
  assert.strictEqual(marker.data.bar, 12);
  assert.ok(marker.data.position > 0);
});

test('a malformed or oversized WebSocket frame drops that client and the server keeps running', async () => {
  const port = server.address().port;
  const sendRaw = (bytes) => new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write([
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '', ''
      ].join('\r\n'));
    });
    let upgraded = false;
    socket.on('data', (chunk) => {
      if (!upgraded && chunk.toString('latin1').includes('101')) {
        upgraded = true;
        socket.write(bytes);
      }
    });
    socket.on('error', () => resolve());
    socket.on('close', () => resolve());
    setTimeout(() => { socket.destroy(); resolve(); }, 1500);
  });

  // In the real server an error nobody listens for ends the process. Here it
  // would surface as an uncaught exception, so count those.
  const crashes = [];
  const onCrash = (err) => crashes.push(err && err.message);
  process.on('uncaughtException', onCrash);
  try {
    // Reserved bits set: not a valid frame.
    await sendRaw(Buffer.from('ffffffff001337', 'hex'));
    // A masked text frame that claims 120 MB.
    const big = Buffer.alloc(14);
    big[0] = 0x81; big[1] = 0xff;
    big.writeUInt32BE(0, 2); big.writeUInt32BE(120 * 1024 * 1024, 6);
    await sendRaw(big);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off('uncaughtException', onCrash);
  }
  assert.deepStrictEqual(crashes, [], 'a bad frame raised an error nobody handled');

  // The server still answers over HTTP and over a new WebSocket.
  const health = await api('GET', '/api/health');
  assert.strictEqual(health.ok, true);
  const first = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on('message', (raw) => { ws.close(); resolve(JSON.parse(raw)); });
    ws.on('error', reject);
  });
  assert.strictEqual(first.type, 'initial_state');
});

test('vocal setup arms and monitors an existing "Lead Vocal" instead of adding a second one', async () => {
  const b = freshBridge();
  const lead = (await b.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  lead.isArmed = false;
  lead.monitoringOn = false;
  const countBefore = (await b.listTracks()).data.length;
  const preview = await workflowService.previewWorkflow(b, 'setupLeadVocal', {});
  assert.ok(!preview.data.proposedActions.some((a) => a.type === 'createTrack'), 'no new track proposed');
  assert.match(preview.data.summary, /existing "Lead Vocal"/);
  const result = await workflowService.executeWorkflow(b, 'setupLeadVocal', {});
  assert.strictEqual(result.ok, true);
  const tracks = (await b.listTracks()).data;
  assert.strictEqual(tracks.length, countBefore);
  assert.strictEqual(tracks.filter((t) => t.name === 'Lead Vocal').length, 1);
  const after = tracks.find((t) => t.name === 'Lead Vocal');
  assert.strictEqual(after.isArmed, true);
  assert.strictEqual(after.monitoringOn, true);
});

test('vocal setup creates "Lead Vocal" when only similar names exist', async () => {
  const b = freshBridge();
  for (const t of (await b.listTracks()).data) {
    if (t.name === 'Lead Vocal') t.name = 'Lead Vocal Double';
  }
  const countBefore = (await b.listTracks()).data.length;
  const result = await workflowService.executeWorkflow(b, 'setupLeadVocal', {});
  assert.strictEqual(result.ok, true);
  const tracks = (await b.listTracks()).data;
  assert.strictEqual(tracks.length, countBefore + 1);
  const created = tracks.find((t) => t.name === 'Lead Vocal');
  assert.ok(created, 'a new "Lead Vocal" track');
  assert.strictEqual(created.isArmed, true);
  assert.strictEqual(created.monitoringOn, true);
});

test('a template is not saved when REAPER did not list the tracks', async () => {
  const { listTracks } = bridge;
  const before = (await api('GET', '/api/session-templates')).data.length;
  bridge.listTracks = async () => ({ ok: false, data: null, errors: ['Command timed out after 5000ms: listTracks'] });
  try {
    const result = await api('POST', '/api/actions/execute', { actionType: 'saveSessionTemplate', args: { name: 'Vox' }, confirmed: true });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /no template was saved/);
  } finally {
    bridge.listTracks = listTracks;
  }
  assert.strictEqual((await api('GET', '/api/session-templates')).data.length, before);
});

test('wrong-type arguments get a plain message and change nothing', async () => {
  const names = async () => (await bridge.listTracks()).data.map((t) => t.name);
  const before = await names();
  for (const body of [
    { workflow: 'markSongStructure', args: { sections: 'verse' }, confirmed: true },
    { workflow: 'markSongStructure', args: { sections: [null] }, confirmed: true },
    { workflow: 'batchRecording', args: { songs: { a: 1 } }, confirmed: true },
    { actionType: 'renameTrack', args: { trackIndex: 0 }, confirmed: true },
    { actionType: 'renameTrack', args: { trackIndex: 0, name: { a: 1 } }, confirmed: true }
  ]) {
    const result = await api('POST', '/api/actions/execute', body);
    assert.strictEqual(result.ok, false, JSON.stringify(body));
    assert.doesNotMatch(result.error, /not a function|undefined|Cannot read/, JSON.stringify(body));
  }
  assert.deepStrictEqual(await names(), before);
  const preview = await api('POST', '/api/actions/preview', { workflow: 'markSongStructure', args: { sections: 5 } });
  assert.match(preview.error, /must be a list/);
});

test('"mark the verse at bar 9" plans bar 9', async () => {
  const ai = require('../server/services/aiOrchestrator');
  const r = await ai.processMessage(bridge, 'mark the song: verse at bar 9, chorus at bar 25');
  const labels = r.proposedActions.map((a) => a.label).join(' | ');
  assert.match(labels, /"verse" at bar 9/);
  assert.doesNotMatch(labels, /undefined|NaN/);
});

test('the marker reply says what was added, not "markers and regions for 1 sections"', async () => {
  const ai = require('../server/services/aiOrchestrator');
  const workflows = require('../server/services/workflowService');
  const one = await ai.processMessage(bridge, 'mark the verse at bar 9');
  assert.strictEqual(one.message, 'Add a marker "verse" at bar 9.');
  const done = await workflows.executeWorkflow(bridge, 'markSongStructure', one.context.args);
  assert.strictEqual(done.data.summary, 'Added a marker "verse" at bar 9.');
  const two = await workflows.executeWorkflow(bridge, 'markSongStructure', { sections: [{ name: 'verse', startBar: 9 }, { name: 'chorus', startBar: 25 }] });
  assert.strictEqual(two.data.summary, 'Added 2 markers and 1 region.');
  // A marker REAPER refuses is reported, not counted.
  const refusing = freshBridge();
  refusing.insertMarker = async () => ({ ok: false, error: 'no project' });
  const failed = await workflows.executeWorkflow(refusing, 'markSongStructure', one.context.args);
  assert.strictEqual(failed.data.summary, 'Added 0 markers. 1 step failed.');
});

test('"organize tracks" really moves and colours the tracks, and says what it did', async () => {
  const b = freshBridge();
  const done = await workflowService.executeWorkflow(b, 'organizeSessionTracks', {});
  assert.strictEqual(done.ok, true);
  assert.strictEqual(done.data.summary, 'Moved 4 tracks into "Vocals" and 4 tracks into "Instruments" and color-coded them.');
  const list = (await b.listTracks()).data;
  const vocals = list.find((t) => t.name === 'Vocals');
  const instruments = list.find((t) => t.name === 'Instruments');
  assert.strictEqual(vocals.trackType, 'folder');
  assert.strictEqual(instruments.trackType, 'folder');
  for (const name of ['Lead Vocal', 'Vocal Double L', 'Vocal Double R', 'Adlibs']) {
    const t = list.find((x) => x.name === name);
    assert.strictEqual(t.parentTrackId, vocals.id, name);
    assert.strictEqual(t.color, '#2ecc71', name);
  }
  for (const name of ['Drums Bus', 'Bass Synth', 'Guitar L', 'Guitar R']) {
    const t = list.find((x) => x.name === name);
    assert.strictEqual(t.parentTrackId, instruments.id, name);
    assert.strictEqual(t.color, '#3498db', name);
  }
  // Each folder is followed by its own tracks, as in REAPER.
  assert.deepStrictEqual(list.map((t) => t.name), ['Vocals', 'Lead Vocal', 'Vocal Double L', 'Vocal Double R', 'Adlibs',
    'Instruments', 'Drums Bus', 'Bass Synth', 'Guitar L', 'Guitar R']);
  assert.deepStrictEqual(list.map((t) => t.index), list.map((_t, i) => i));

  // A track that could not be moved is named, not counted as moved.
  const partly = freshBridge();
  const realMove = partly.moveTrackToFolder.bind(partly);
  partly.moveTrackToFolder = async (args) => {
    const t = (await partly.listTracks()).data.find((x) => x.id === args.trackId);
    return t.name === 'Adlibs' ? { ok: false, errors: ['Track or folder not found'] } : realMove(args);
  };
  const some = await workflowService.executeWorkflow(partly, 'organizeSessionTracks', {});
  assert.strictEqual(some.ok, false);
  assert.match(some.data.summary, /^Moved 3 tracks into "Vocals" and 4 tracks into "Instruments" and color-coded them\. Left where it was: "Adlibs"\.$/);

  // A bridge whose folders don't come back as folders (the old simulated session):
  // nothing can be moved, and the reply is not "done".
  const flat = freshBridge();
  const realList = flat.listTracks.bind(flat);
  flat.listTracks = async () => {
    const r = await realList();
    return { ...r, data: r.data.map((t) => ({ ...t, trackType: t.trackType === 'folder' ? undefined : t.trackType })) };
  };
  const none = await workflowService.executeWorkflow(flat, 'organizeSessionTracks', {});
  assert.strictEqual(none.ok, false);
  assert.match(none.error, /^No tracks were moved into folders\. Left where they were: "Lead Vocal"/);
  assert.ok((await realList()).data.every((t) => !t.parentTrackId));
});

test('a result file REAPER is still writing is read again, not taken as a failure', async () => {
  const JsonQueue = require('../server/bridge/JsonQueueReaperBridge');
  const dir = fs.mkdtempSync(path.join(tmp, 'q-'));
  const commandDir = path.join(dir, 'c');
  const resultDir = path.join(dir, 'r');
  const queue = new JsonQueue({ commandDir, resultDir, stateFile: path.join(dir, 's.json'), timeoutMs: 2000 });
  // A stand-in REAPER that writes its reply in two parts, 300 ms apart.
  const answer = (async () => {
    for (let i = 0; i < 100; i += 1) {
      const files = fs.existsSync(commandDir) ? fs.readdirSync(commandDir) : [];
      if (files.length) {
        // Read the moment it appears, as the REAPER script does: it is already whole.
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(commandDir, files[0]), 'utf8')).command, 'muteTrack');
        const out = path.join(resultDir, files[0]);
        const reply = JSON.stringify({ ok: true, data: { trackId: 'track_2', isMuted: true } });
        fs.writeFileSync(out, reply.slice(0, 20));
        await new Promise((r) => setTimeout(r, 300));
        fs.writeFileSync(out, reply);
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  })();
  const result = await queue._sendCommand('muteTrack', { trackId: 'track_2', enabled: true });
  await answer;
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.data.isMuted, true);

  // No reply at all: a change says it may still have happened; a read does not.
  const quiet = new JsonQueue({ commandDir: path.join(dir, 'c2'), resultDir: path.join(dir, 'r2'), stateFile: path.join(dir, 's.json'), timeoutMs: 150 });
  const change = await quiet._sendCommand('muteTrack', { trackId: 'track_2', enabled: true });
  assert.strictEqual(change.ok, false);
  assert.match(change.errors[0], /^Command timed out after 150ms: muteTrack\. REAPER may still have made the change/);
  // Commands are written beside the commands folder and moved in whole (see the
  // stand-in above, which reads each command the moment it appears); nothing is
  // left behind after a timeout.
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'outgoing')), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'c2')), []);
  const read = await quiet._sendCommand('listTracks', {});
  assert.strictEqual(read.errors[0], 'Command timed out after 150ms: listTracks.');
});

test('running Organize again reuses its folders, moves nothing twice and says so', async () => {
  const b = freshBridge();
  const first = await workflowService.executeWorkflow(b, 'organizeSessionTracks', {});
  assert.strictEqual(first.ok, true);
  const after = (await b.listTracks()).data.map((t) => t.name);
  // The second run (or a second tab answering "yes") creates and moves nothing.
  for (let i = 0; i < 2; i += 1) {
    const again = await workflowService.executeWorkflow(b, 'organizeSessionTracks', {});
    assert.strictEqual(again.ok, true);
    assert.strictEqual(again.data.summary, 'Your tracks are already organized; nothing was moved or created. Already in place: 4 tracks in "Vocals" and 4 tracks in "Instruments".');
    assert.deepStrictEqual(again.data.moved, []);
    assert.deepStrictEqual((await b.listTracks()).data.map((t) => t.name), after);
  }
  // The preview offers nothing to confirm.
  const preview = await workflowService.previewWorkflow(b, 'organizeSessionTracks', {});
  assert.strictEqual(preview.data.proposedActions.length, 0);
  assert.strictEqual(preview.data.requiresConfirmation, false);
  assert.match(preview.data.summary, /^Your tracks are already organized; there is nothing to move\./);

  // A new track joins the existing folder; nothing else moves and no folder is added.
  await b.createTrack({ name: 'Harmony Vocal' });
  const preview2 = await workflowService.previewWorkflow(b, 'organizeSessionTracks', {});
  assert.deepStrictEqual(preview2.data.proposedActions.map((a) => a.type), ['moveTrackToFolder', 'setTrackColor']);
  assert.ok(!preview2.data.proposedActions.some((a) => /"(?:Vocals|Instruments)"/.test(a.label)));
  const third = await workflowService.executeWorkflow(b, 'organizeSessionTracks', {});
  assert.strictEqual(third.data.summary, 'Moved 1 track into "Vocals" and color-coded them. Already in place: 4 tracks in "Vocals" and 4 tracks in "Instruments".');
  const list = (await b.listTracks()).data;
  assert.strictEqual(list.filter((t) => t.name === 'Vocals').length, 1);
  assert.strictEqual(list.filter((t) => t.name === 'Instruments').length, 1);
  assert.strictEqual(list.find((t) => t.name === 'Harmony Vocal').parentTrackId, list.find((t) => t.name === 'Vocals').id);
});

test('a second "yes" while Organize is still running starts nothing', async () => {
  const b = freshBridge();
  b._simulateLatency = () => new Promise((resolve) => setTimeout(resolve, 5));
  const [one, two] = await Promise.all([
    workflowService.executeWorkflow(b, 'organizeSessionTracks', {}),
    workflowService.executeWorkflow(b, 'organizeSessionTracks', {})
  ]);
  assert.strictEqual(one.ok, true);
  assert.strictEqual(two.ok, false);
  assert.strictEqual(two.alreadyRunning, true);
  assert.match(two.error, /is already running/);
  const list = (await b.listTracks()).data;
  assert.strictEqual(list.filter((t) => t.name === 'Vocals').length, 1);
  // Once it has finished, it can run again (and finds nothing to do).
  const again = await workflowService.executeWorkflow(b, 'organizeSessionTracks', {});
  assert.match(again.data.summary, /already organized/);
});

test('a different workflow is not started while another one is still running', async () => {
  const b = freshBridge();
  b._simulateLatency = () => new Promise((resolve) => setTimeout(resolve, 5));
  const [one, two] = await Promise.all([
    workflowService.executeWorkflow(b, 'organizeSessionTracks', {}),
    workflowService.executeWorkflow(b, 'colorCodeVocals', {})
  ]);
  assert.strictEqual(one.ok, true);
  assert.strictEqual(two.ok, false);
  assert.strictEqual(two.alreadyRunning, true);
  assert.match(two.error, /^"Organize" is still running .*"Color Vocals" was not started/);
  // Once the first has finished, the other one runs.
  const later = await workflowService.executeWorkflow(b, 'colorCodeVocals', {});
  assert.strictEqual(later.ok, true);
});

test('a workflow refused because another is running is not broadcast as done to the other tabs', async () => {
  const b = freshBridge();
  b._simulateLatency = () => new Promise((resolve) => setTimeout(resolve, 5));
  const sent = [];
  const app = express();
  app.use(express.json());
  app.set('wsBroadcast', (type, data) => sent.push({ type, data }));
  app.use(require('../server/routes/actions')(b));
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.address().port}/api/actions/execute`;
  const post = (workflow) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflow, args: {}, confirmed: true })
  }).then((r) => r.json());
  try {
    const first = post('organizeSessionTracks');
    // Wait until the first run has started before asking for the second.
    for (let i = 0; i < 200 && !sent.some((m) => m.type === 'workflow_progress'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const two = await post('colorCodeVocals');
    assert.strictEqual(two.ok, false);
    assert.match(two.error, /"Organize" is still running/);
    assert.ok(!sent.some((m) => m.type === 'action_executed'), 'the refusal must not be broadcast');
    const one = await first;
    assert.strictEqual(one.ok, true);
    const done = sent.filter((m) => m.type === 'action_executed');
    assert.strictEqual(done.length, 1);
    assert.strictEqual(done[0].data.workflow, 'organizeSessionTracks');
    assert.strictEqual(done[0].data.status, undefined);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('Organize reads folders the way the REAPER script reports them (folder depth only)', async () => {
  // REAPER gives no parent id: "Vocals" opens a folder (1), "Adlibs" closes it (-1).
  const tracks = [
    { id: 'track_0', index: 0, name: 'Vocals', trackType: 'folder', folderDepth: 1 },
    { id: 'track_1', index: 1, name: 'Lead Vocal', trackType: 'audio', folderDepth: 0 },
    { id: 'track_2', index: 2, name: 'Adlibs', trackType: 'audio', folderDepth: -1 },
    { id: 'track_3', index: 3, name: 'Drums', trackType: 'folder', folderDepth: 1 },
    { id: 'track_4', index: 4, name: 'Kick', trackType: 'audio', folderDepth: -1 },
    { id: 'track_5', index: 5, name: 'Vocal Double', trackType: 'audio', folderDepth: 0 }
  ];
  const calls = [];
  const fake = {
    listTracks: async () => ({ ok: true, data: tracks }),
    createFolderTrack: async (a) => { calls.push(['createFolderTrack', a.name]); return { ok: true }; },
    setTrackColor: async () => ({ ok: true }),
    moveTrackToFolder: async (a) => { calls.push(['moveTrackToFolder', a.trackId, a.folderId]); return { ok: true }; }
  };
  const preview = await workflowService.previewWorkflow(fake, 'organizeSessionTracks', {});
  const moves = preview.data.proposedActions.filter((a) => a.type === 'moveTrackToFolder').map((a) => a.label);
  assert.deepStrictEqual(moves, ['Move "Vocal Double" into Vocals folder', 'Move "Kick" into Instruments folder']);
  assert.deepStrictEqual(preview.data.proposedActions.filter((a) => a.type === 'createFolderTrack').map((a) => a.args.name), ['Instruments']);
  await workflowService.executeWorkflow(fake, 'organizeSessionTracks', {});
  // The existing Vocals folder is reused; only Instruments is made.
  assert.deepStrictEqual(calls.filter((c) => c[0] === 'createFolderTrack'), [['createFolderTrack', 'Instruments']]);
  assert.deepStrictEqual(calls.find((c) => c[0] === 'moveTrackToFolder' && c[1] === 'track_5'), ['moveTrackToFolder', 'track_5', 'track_0']);
});

test('a port that is already in use stops the server with a plain message', async () => {
  const net = require('node:net');
  const { spawn } = require('node:child_process');
  const busy = net.createServer();
  await new Promise((resolve) => busy.listen(0, '127.0.0.1', resolve));
  const port = busy.address().port;
  try {
    const child = spawn(process.execPath, [path.join(__dirname, '../server/index.js')], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', USE_REAL_BRIDGE: '0', ANTHROPIC_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve('still running'); }, 20000);
      child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.strictEqual(code, 1);
    assert.match(err, new RegExp(`Port ${port} is already in use`));
  } finally {
    await new Promise((resolve) => busy.close(resolve));
  }
});

test('a punch loop sends bars as bars, never as seconds', async () => {
  const JsonQueue = require('../server/bridge/JsonQueueReaperBridge');
  const queue = new JsonQueue({ commandDir: path.join(tmp, 'c'), resultDir: path.join(tmp, 'r'), stateFile: path.join(tmp, 's.json') });
  const sent = [];
  queue._sendCommand = async (command, args) => { sent.push([command, JSON.parse(JSON.stringify(args))]); return { ok: true, data: {}, errors: [] }; };
  await queue.setLoopPoints({ startBar: 9, endBar: 17 });
  await queue.setTimeSelection({ startBar: 9, endBar: 17 });
  await queue.setTimeSelection({ start: 2, end: 12 });
  assert.deepStrictEqual(sent, [
    ['setLoopPoints', { enabled: true, startBar: 9, endBar: 17 }],
    ['setTimeSelection', { startBar: 9, endBar: 17 }],
    ['setTimeSelection', { start: 2, end: 12 }]
  ]);
  const mock = freshBridge();
  const loop = await mock.setLoopPoints({ startBar: 9, endBar: 17 });
  const bar = (4 * 60) / 140; // the simulated session runs at 140 BPM
  assert.ok(Math.abs(loop.data.loopStart - 8 * bar) < 1e-9 && Math.abs(loop.data.loopEnd - 16 * bar) < 1e-9);
});

test('export says REAPER\'s own render settings are used, and a slow render is not "gone away"', async () => {
  const preview = await workflowService.previewWorkflow(bridge, 'exportBounce', { mode: 'stems' });
  const shown = JSON.stringify(preview.data);
  assert.match(shown, /settings last used in REAPER/);
  assert.doesNotMatch(shown, /24-bit|kHz|individual stem/i);
  const done = await workflowService.executeWorkflow(bridge, 'exportBounce', { mode: 'mix' });
  assert.doesNotMatch(done.data.summary, /complete|finished/i);

  const JsonQueue = require('../server/bridge/JsonQueueReaperBridge');
  const queue = new JsonQueue({ commandDir: path.join(tmp, 'c'), resultDir: path.join(tmp, 'r'), stateFile: path.join(tmp, 's.json'), timeoutMs: 120 });
  const slow = await queue.renderProject({});
  assert.strictEqual(slow.ok, false);
  assert.match(slow.errors[0], /can still be running/);
});

test('comping lists the takes and claims nothing else; choosing one makes it play', async () => {
  const b = freshBridge();
  const calls = [];
  const realSet = b.setActiveTake.bind(b);
  b.setActiveTake = async (args) => { calls.push(args); return realSet(args); };
  const shown = await workflowService.previewWorkflow(b, 'compTakes', {});
  assert.deepStrictEqual(shown.data.proposedActions, []);
  const listed = await workflowService.executeWorkflow(b, 'compTakes', {});
  assert.match(listed.data.summary, /^3 takes found on "Lead Vocal": 1\. "Take 1" \(playing now\), 2\. "Take 2", 3\. "Take 3"\./);
  assert.match(listed.data.summary, /Nothing was changed\.$/);
  assert.deepStrictEqual(calls, []);

  const chosen = await workflowService.executeWorkflow(b, 'compTakes', { activeTakeIndex: 1 });
  assert.strictEqual(chosen.data.summary, 'Take 2, "Take 2", now plays on "Lead Vocal".');
  assert.strictEqual((await b.listTakes({ trackId: calls[0].trackId })).data.takes[1].isActive, true);
  const missing = await workflowService.previewWorkflow(b, 'compTakes', { activeTakeIndex: 7 });
  assert.match(missing.data.summary, /has no take number 8, so nothing was changed/);

  // In REAPER the takes of several items come as one list; the item and its own take are sent.
  b.listTakes = async () => ({ ok: true, data: { takes: [{ name: 'a', index: 0, itemIndex: 0 }, { name: 'b', index: 0, itemIndex: 1 }, { name: 'c', index: 1, itemIndex: 1 }] } });
  b.setActiveTake = async (args) => { calls.push(args); return { ok: true, data: {} }; };
  await workflowService.executeWorkflow(b, 'compTakes', { activeTakeIndex: 2 });
  assert.deepStrictEqual([calls.at(-1).itemIndex, calls.at(-1).takeIndex], [1, 1]);
});

test('a rough mix says what it changed, and a second one adds no second send', async () => {
  const b = freshBridge();
  const first = await workflowService.executeWorkflow(b, 'roughMix', {});
  assert.match(first.data.summary, /"Vocal Double L" panned 60% left/);
  assert.match(first.data.summary, /Created "Vocal Bus" with a send from "Lead Vocal"/);
  assert.strictEqual(b._sends.length, 4);
  const again = await workflowService.executeWorkflow(b, 'roughMix', {});
  assert.strictEqual(b._sends.length, 4);
  assert.match(again.data.summary, /already there, so I add no sends/);
  const plan = await workflowService.previewWorkflow(b, 'roughMix', {});
  assert.ok(!plan.data.proposedActions.some((a) => a.type === 'createSend' || a.type === 'createTrack'));

  const few = freshBridge();
  few._tracks = few._tracks.filter((t) => t.name === 'Lead Vocal');
  const some = await workflowService.executeWorkflow(few, 'roughMix', {});
  assert.match(some.data.summary, /Not found, so skipped: Double L, Double R and Adlib\.$/);
  assert.doesNotMatch(some.data.summary, /panned|70%/);

  const none = freshBridge();
  none._tracks = none._tracks.filter((t) => !/vocal|adlib/i.test(t.name));
  const count = none._tracks.length;
  const nothing = await workflowService.executeWorkflow(none, 'roughMix', {});
  assert.strictEqual(nothing.ok, false);
  assert.match(nothing.error, /this session has none\. Nothing was changed\./);
  assert.strictEqual(none._tracks.length, count, 'no bus is made for nothing');
});

test('a plugin REAPER could not load is not reported as done', async () => {
  const real = bridge.createMidiTrack;
  bridge.createMidiTrack = async (args) => { const made = await real(args); return { ...made, data: { ...made.data, fxNames: [] } }; };
  try {
    const r = await api('POST', '/api/actions/execute', { actionType: 'createMidiTrack', args: { name: 'Keys', instrument: 'Kontakt' } });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /The track "Keys" was created, but REAPER did not load a plugin called "Kontakt"/);
    const plain = await api('POST', '/api/actions/execute', { actionType: 'createMidiTrack', args: { name: 'Pads' } });
    assert.strictEqual(plain.ok, true, 'a MIDI track without an instrument is fine');
  } finally {
    bridge.createMidiTrack = real;
  }
  const synth = await api('POST', '/api/actions/execute', { actionType: 'createMidiTrack', args: { name: 'Synth', instrument: 'ReaSynth' } });
  assert.strictEqual(synth.ok, true);
});

test('a punch loop claims a pre-roll only when it was confirmed, and leaves crossfades alone', async () => {
  const run = async (reply) => {
    const b = freshBridge();
    const called = [];
    if (reply) b.enablePreRoll = async () => reply;
    b.setAutoFade = async () => { called.push('setAutoFade'); return { ok: true, data: {} }; };
    const result = await workflowService.executeWorkflow(b, 'quickPunchLoop', { startBar: 8, endBar: 16 });
    assert.deepStrictEqual(called, []);
    return result;
  };
  const on = await run(null);
  assert.match(on.data.summary, /"Lead Vocal" is armed with monitoring on, and a 4-beat pre-roll is set/);
  // An older REAPER script says "ok" without having looked; a newer one says it was refused.
  for (const reply of [{ ok: true, data: { preRollEnabled: true, preRollBeats: 4 } }, { ok: false, errors: ['REAPER did not accept the pre-roll setting'] }]) {
    const off = await run(reply);
    assert.strictEqual(off.ok, true, off.error);
    assert.match(off.data.summary, /Pre-roll was not set/);
    assert.doesNotMatch(off.data.summary, /pre-roll is set/);
  }
  // REAPER going away is still a failure, also at a step the workflow can do without.
  const gone = await run({ ok: false, errors: ['Command timed out after 5000ms: enablePreRoll'] });
  assert.strictEqual(gone.ok, false);
  assert.match(gone.error, /REAPER stopped answering at "enable pre roll"/);
  const preview = await workflowService.previewWorkflow(freshBridge(), 'quickPunchLoop', { startBar: 8, endBar: 16 });
  assert.doesNotMatch(JSON.stringify(preview.data), /crossfade/i);
});

test('while recording, nothing on a track is deleted or replaced', async () => {
  const lead = await trackNamed('Lead Vocal');
  await bridge.armTrack({ trackId: lead.id });
  assert.strictEqual((await bridge.record()).ok, true);
  try {
    const plugins = async () => (await trackNamed('Lead Vocal')).fxNames.join();
    const before = await plugins();
    for (const body of [
      { actionType: 'removeFx', args: { trackId: lead.id, fxIndex: 0 } },
      { actionType: 'setFxPreset', args: { trackId: lead.id, fxIndex: 0, presetName: 'Loud' } },
      { actionType: 'loadTrackTemplate', args: { trackId: lead.id, templateName: 'Lead Vocal Starter' } },
      { workflow: 'manageFxChain', args: { trackId: lead.id, removeFxIndex: 0 }, confirmed: true }
    ]) {
      const r = await api('POST', '/api/actions/execute', body);
      assert.strictEqual(r.ok, false, JSON.stringify(body));
      assert.match(r.error, /while recording\. Stop recording first\./);
    }
    assert.strictEqual(await plugins(), before);
    const listed = await api('POST', '/api/actions/execute', { workflow: 'manageFxChain', args: { trackId: lead.id }, confirmed: true });
    assert.strictEqual(listed.ok, true, 'listing plugins is fine');
  } finally {
    await bridge.stop();
  }
});

test('a MIDI input counts as an input in the checks', async () => {
  const b = freshBridge();
  b._tracks.forEach((t) => { t.isArmed = false; t.isSelected = false; });
  const made = (await b.createMidiTrack({ name: 'Keys' })).data;
  await b.armTrack({ trackId: made.id });
  const checked = await workflowService.executeWorkflow(b, 'preflightCheck', {});
  assert.doesNotMatch(checked.data.summary, /missing input/);
  const heard = await workflowService.executeWorkflow(b, 'diagnoseMonitoringIssue', {});
  assert.doesNotMatch(heard.data.summary, /no input assigned/);
  const { analyzeSession } = require('../server/services/sessionHealthCheck');
  const track = (await b.listTracks()).data.find((t) => t.name === 'Keys');
  const { warnings } = analyzeSession({ tracks: [track], recording: { armedTracks: [track], armedTrackCount: 1 } });
  assert.ok(!warnings.some((w) => w.id === 'no_input_label_armed'));
});

test('a plugin or a switch that is not clearly named changes nothing', async () => {
  const lead = await trackNamed('Lead Vocal');
  const act = (actionType, args) => api('POST', '/api/actions/execute', { actionType, args: { trackId: lead.id, ...args } });
  const plugins = async () => (await trackNamed('Lead Vocal')).fxNames.join();
  const before = await plugins();
  for (const fxIndex of [undefined, null, 'delay', -1, 1.5]) {
    for (const type of ['removeFx', 'toggleFxBypass', 'setFxPreset']) {
      const r = await act(type, { fxIndex, presetName: 'x' });
      assert.strictEqual(r.ok, false, `${type} ${fxIndex}`);
      assert.match(r.error, /needs fxIndex/);
    }
  }
  assert.strictEqual(await plugins(), before);

  assert.strictEqual((await act('muteTrack', { enabled: 'false' })).ok, true);
  assert.strictEqual((await trackNamed('Lead Vocal')).isMuted, false, '"false" in quotes is off');
  assert.match((await act('muteTrack', { enabled: 'maybe' })).error, /true or false/);
  assert.strictEqual((await trackNamed('Lead Vocal')).isMuted, false);
});

test('bars that are missing, reversed or not numbers are refused, in a preview and in a run', async () => {
  const count = async () => { const { data } = await bridge.getMarkersAndRegions(); return data.markers.length + data.regions.length; };
  const before = await count();
  for (const [workflow, args] of [
    ['quickPunchLoop', {}],
    ['quickPunchLoop', { startBar: 9 }],
    ['quickPunchLoop', { startBar: 17, endBar: 9 }],
    ['quickPunchLoop', { startBar: 9, endBar: 9 }],
    ['quickPunchLoop', { startBar: 'nine', endBar: 17 }],
    ['preparePunchIn', { startBar: 17, endBar: 9 }],
    ['markSongStructure', { sections: [{ name: 'Verse' }] }],
    ['markSongStructure', { sections: [{ startBar: 9 }] }],
    ['markSongStructure', { sections: [] }]
  ]) {
    for (const route of ['preview', 'execute']) {
      const r = await api('POST', `/api/actions/${route}`, { workflow, args, confirmed: true });
      assert.strictEqual(r.ok, false, `${route} ${workflow} ${JSON.stringify(args)}`);
      assert.match(r.error, /^Which .*Nothing was changed\.$/);
      assert.doesNotMatch(r.error, /undefined|null/);
    }
  }
  const region = (args) => api('POST', '/api/actions/execute', { actionType: 'createRegion', args: { name: 'R', ...args } });
  for (const args of [{}, { startBar: 9, endBar: 5 }, { start: 4 }, { startBar: 'x', endBar: 9 }]) assert.strictEqual((await region(args)).ok, false);
  assert.strictEqual(await count(), before);

  // Claude may call the bar "bar"; sections are put in the order of the song.
  const preview = await api('POST', '/api/actions/preview', { workflow: 'markSongStructure', args: { sections: [{ name: 'Chorus', bar: 25 }, { name: 'Verse', bar: '9' }] } });
  assert.deepStrictEqual(preview.data.proposedActions.map((a) => a.label), ['Insert marker: "Verse" at bar 9', 'Create region: "Verse" (bars 9-25)', 'Insert marker: "Chorus" at bar 25']);
});
