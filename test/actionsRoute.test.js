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
  assert.match(result.error, /REAPER stopped answering at "createTrack"/);
  assert.deepStrictEqual(sent, ['createTrack']);
});

test('a workflow step REAPER refuses makes the workflow "partly done", not done', async () => {
  const b = freshBridge();
  b.setTrackColor = async () => ({ ok: false, data: null, warnings: [], errors: ['Track not found'] });
  const result = await workflowService.executeWorkflow(b, 'colorCodeVocals', {});
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /only partly done/);
  assert.match(result.error, /setTrackColor: Track not found/);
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
