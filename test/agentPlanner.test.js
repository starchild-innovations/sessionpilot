const { test } = require('node:test');
const assert = require('node:assert');
const MockBridge = require('../server/bridge/MockReaperBridge');
const { runAgent } = require('../server/services/agentPlanner');

// Fake client: each call to messages.create returns the next scripted response.
function fakeClient(script) {
  let i = 0;
  return { messages: { create: async () => script[i++] } };
}

test('runAgent executes reads live and records writes as a plan', async () => {
  const bridge = new MockBridge();

  // Snapshot the Lead Vocal track's armed state before running the agent, so
  // we can assert the write tool never touched the bridge.
  const before = (await bridge.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  const wasArmedBefore = before.isArmed;

  const script = [
    { stop_reason: 'tool_use', content: [
      { type: 'text', text: 'Let me check the session.' },
      { type: 'tool_use', id: 't1', name: 'get_session_state', input: {} }
    ] },
    { stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 't2', name: 'armTrack', input: { trackId: 'track_4' } }
    ] },
    { stop_reason: 'end_turn', content: [
      { type: 'text', text: "I'll arm the Lead Vocal. Confirm to proceed." }
    ] }
  ];
  const res = await runAgent({ client: fakeClient(script), bridge, message: 'get me ready to record vocals' });
  assert.strictEqual(res.proposedActions.length, 1);
  assert.strictEqual(res.proposedActions[0].type, 'armTrack');
  assert.match(res.message, /Lead Vocal/);
  assert.strictEqual(res.requiresConfirmation, true);

  // The write tool must NOT have executed on the bridge.
  const after = (await bridge.listTracks()).data.find((t) => t.name === 'Lead Vocal');
  assert.strictEqual(after.isArmed, wasArmedBefore, 'armTrack write tool must not mutate the bridge');
});

test('runAgent stops when the model returns no tool calls', async () => {
  const bridge = new MockBridge();
  const script = [
    { stop_reason: 'end_turn', content: [
      { type: 'text', text: 'The session has 8 tracks; Lead Vocal is armed and monitoring.' }
    ] }
  ];
  const res = await runAgent({ client: fakeClient(script), bridge, message: 'how many tracks do I have?' });
  assert.strictEqual(res.proposedActions.length, 0);
  assert.strictEqual(res.requiresConfirmation, false);
  assert.match(res.message, /8 tracks/);
});

test('runAgent stops after MAX_TURNS even if the model keeps calling tools', async () => {
  const bridge = new MockBridge();
  // Always returns a tool_use for a read tool - would loop forever without a cap.
  const client = {
    messages: {
      create: async () => ({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'x', name: 'get_session_state', input: {} }]
      })
    }
  };
  const res = await runAgent({ client, bridge, message: 'loop forever' });
  // Only reads, no text and no plan: nothing usable, so it falls back (null).
  assert.strictEqual(res, null);
});

test('runAgent returns null without a client', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  const res = await runAgent({ client: null, bridge: new MockBridge(), message: 'hi' });
  assert.strictEqual(res, null);
  if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
});

test('runAgent returns null when Claude gives no text and no actions (cut off or declined)', async () => {
  const bridge = new MockBridge();
  for (const stop of ['max_tokens', 'refusal']) {
    const script = [{ stop_reason: stop, content: [{ type: 'thinking', thinking: '' }] }];
    const res = await runAgent({ client: fakeClient(script), bridge, message: 'plan my session' });
    assert.strictEqual(res, null, `stop_reason ${stop} should fall back`);
  }
});

// A client that asks for get_session_state once and keeps what it was sent.
function readingClient(sent) {
  let i = 0;
  return {
    messages: {
      create: async (req) => {
        i++;
        if (i === 1) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r1', name: 'get_session_state', input: {} }] };
        const last = req.messages[req.messages.length - 1];
        sent.push(...last.content.filter((c) => c.type === 'tool_result'));
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Read it.' }] };
      }
    }
  };
}

async function bridgeWithTracks(count) {
  const bridge = new MockBridge();
  const template = bridge._tracks[bridge._tracks.length - 1];
  for (let n = bridge._tracks.length; n < count; n++) {
    bridge._tracks.push({ ...template, id: `track_${n + 1}`, index: n, name: `Perc ${n + 1}`, isSelected: false });
  }
  // Real REAPER reports a colour and live meter peaks for every track.
  for (const t of bridge._tracks) Object.assign(t, { color: '#888888', peakL: 0.123456, peakR: 0.654321 });
  return bridge;
}

test('a 24-track session reaches Claude whole, as valid JSON with markers and warnings', async () => {
  const bridge = await bridgeWithTracks(24);
  const sent = [];
  await runAgent({ client: readingClient(sent), bridge, message: 'what is in my session?' });
  assert.strictEqual(sent.length, 1);
  const state = JSON.parse(sent[0].content);
  assert.strictEqual(state.tracks.length, 24);
  assert.ok(state.tracks.some((t) => t.name === 'Perc 24'));
  for (const key of ['markers', 'sections', 'recording', 'warnings', 'recentActions']) {
    assert.ok(key in state, `${key} is kept`);
  }
  assert.ok(!('notShown' in state));
});

test('a very large session leaves tracks off the end with a note, never mid-text', async () => {
  const bridge = await bridgeWithTracks(400);
  const sent = [];
  await runAgent({ client: readingClient(sent), bridge, message: 'what is in my session?' });
  const { fitToolResult, RESULT_LIMIT } = require('../server/services/agentToolResult');
  assert.ok(sent[0].content.length <= RESULT_LIMIT);
  const state = JSON.parse(sent[0].content);
  assert.ok(state.tracks.length > 24 && state.tracks.length < 400, `kept ${state.tracks.length}`);
  assert.strictEqual(state.notShown.tracks, 400 - state.tracks.length);
  assert.match(state.note, /more tracks not shown/);
  assert.ok(!('peakL' in state.tracks[0]) && !('color' in state.tracks[0]), 'meter peaks and colours go first');
  for (const key of ['markers', 'sections', 'recording', 'warnings', 'recentActions']) {
    assert.ok(key in state, `${key} is kept`);
  }
  // Anything else too large still comes back as valid JSON.
  const huge = fitToolResult({ blob: 'x'.repeat(50000) }, 2000);
  assert.ok(huge.length <= 2000);
  JSON.parse(huge);
  const list = fitToolResult(Array.from({ length: 5000 }, (_, i) => ({ param: i, name: 'Gain' })), 3000);
  assert.ok(list.length <= 3000);
  assert.ok(JSON.parse(list).notShown.items > 0);
});

test('a big session with many takes and armed tracks still sends tracks, markers and sections', async () => {
  const { buildSessionContext } = require('../server/services/contextBuilder');
  const { fitToolResult, RESULT_LIMIT } = require('../server/services/agentToolResult');
  for (const [count, armed] of [[140, 0], [150, 16], [400, 0], [600, 300]]) {
    const bridge = new MockBridge();
    const withTakes = bridge._tracks.find((t) => Array.isArray(t.takes) && t.takes.length);
    for (let n = bridge._tracks.length; n < count; n++) {
      bridge._tracks.push({ ...withTakes, id: `track_${n + 1}`, index: n, name: `Perc ${n + 1}`, isSelected: false, isArmed: n < armed + 8 });
    }
    for (const t of bridge._tracks) Object.assign(t, { color: '#888888', peakL: 0.12, peakR: 0.65 });
    const text = fitToolResult(await buildSessionContext(bridge));
    assert.ok(text.length <= RESULT_LIMIT, `${count}: ${text.length}`);
    const state = JSON.parse(text);
    assert.ok(state.tracks.length >= 20, `${count}: kept ${state.tracks.length} tracks`);
    assert.strictEqual(state.notShown.tracks, count - state.tracks.length, String(count));
    assert.match(state.note, /more tracks not shown/);
    assert.strictEqual(state.markers.length, 3, String(count));
    assert.ok(state.sections.length > 0, String(count));
    // The recording summary keeps its counts and the first few names.
    assert.strictEqual(state.recording.tracksWithTakes.length, 10);
    assert.ok(state.recording.tracksWithTakesNotShown > 0);
    assert.ok(state.recording.totalTakeCount > 0);
    assert.ok(state.recording.armedTrackCount >= Math.min(armed, count));
  }
});

test('paths inside error text do not reach Claude', async () => {
  const luaError = 'C:/Users/some user/AppData/Roaming/REAPER/Scripts/SessionPilotBridge.lua:1588: attempt to index a nil value';
  const bridge = new MockBridge();
  bridge.getTrackFx = async () => { throw new Error(luaError); };
  const realList = bridge.getMarkersAndRegions.bind(bridge);
  bridge.getMarkersAndRegions = async () => ({ ...(await realList()), errors: [luaError] });
  let i = 0;
  const sent = [];
  const client = {
    messages: {
      create: async (req) => {
        i++;
        if (i === 1) {
          sent.push(req.messages[req.messages.length - 1].content);
          return { stop_reason: 'tool_use', content: [
            { type: 'tool_use', id: 'a', name: 'get_session_state', input: {} },
            { type: 'tool_use', id: 'b', name: 'get_track_fx', input: { trackId: 'track_1' } }
          ] };
        }
        sent.push(JSON.stringify(req.messages[req.messages.length - 1].content));
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
      }
    }
  };
  await runAgent({ client, bridge, message: 'check my plugins' });
  const all = sent.join('\n');
  assert.ok(!/some user|AppData|Users/.test(all), all.slice(0, 400));
  assert.match(all, /<path>:1588: attempt to index a nil value/);
});

test('scrubText removes paths and leaves ordinary words alone', () => {
  const { scrubText } = require('../server/services/agentToolResult');
  const cases = [
    ['Failed to write command file: ENOENT: no such file or directory, open \'C:\\Users\\Jo Smith\\AppData\\Local\\Temp\\sp\\commands\\1.json\'',
      'Failed to write command file: ENOENT: no such file or directory, open \'<path>\''],
    ['render saved to D:/Music/Exports/Song.wav, 3 stems', 'render saved to <path>, 3 stems'],
    ['share \\\\nas\\audio\\takes\\vox.wav failed', 'share <path> failed'],
    ['open ~/Desktop/y.rpp failed', 'open <path> failed'],
    ['/home/jo/reaper/SessionPilotBridge.lua:12: bad', '<path>:12: bad'],
    // Lua shortens a long script path to "...<end of it>" in its errors.
    ['transport: ...s\\Alice\\Music\\sessionpilot\\reaper\\SessionPilotBridge.lua:812: attempt to index a nil value',
      'transport: <path>:812: attempt to index a nil value'],
    ['…ice/Music/sessionpilot/reaper/SessionPilotBridge.lua:40: bad', '<path>:40: bad'],
    // macOS and Linux drives, with spaces in folder names.
    ['markers: /Volumes/Studio SSD/Clients/Alice Jones/Song.rpp: cannot read', 'markers: <path>: cannot read'],
    ['open /mnt/audio drive/takes/vox.wav failed', 'open <path> failed'],
    ['open /media/alice/USB/Song.rpp failed', 'open <path> failed']
  ];
  for (const [input, want] of cases) assert.strictEqual(scrubText(input), want);
  // Two paths in one sentence may become one mark; neither is sent.
  const two = scrubText('see /Users/jo/Music/x.rpp and ~/Desktop/y.rpp');
  assert.ok(two.startsWith('see <path>') && !/jo|Desktop|Music/.test(two), two);
  for (const keep of ['VST3: Pro-Q 3 (FabFilter)', 'JS: utility/volume', 'Kick/Snare bus', 'starts at 1:30',
    'A/B vocal', 'https://example.com/home/page', 'Lead Vocal', 'bars 4/4', 'mute and/or solo', 'wait... then play',
    'Loading... 3/4 done']) {
    assert.strictEqual(scrubText(keep), keep);
  }
});
