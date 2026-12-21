const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Load the browser module with a stub session: Lead Vocal is selected.
const tracks = [
  { id: 't1', index: 0, name: 'Lead Vocal', volume: 1.0, isSelected: true },
  { id: 't2', index: 1, name: 'Bass', volume: 1.0 },
  { id: 't3', index: 2, name: 'Drums', volume: 1.0 },
  { id: 't4', index: 3, name: 'Guitar L', volume: 1.0 },
  { id: 't5', index: 4, name: 'Guitar R', volume: 1.0 }
];
global.window = { SessionPilot: {} };
const store = { tracks, selectedTrack: tracks[0], session: { tracks } };
window.SessionPilot.State = { get: (k) => store[k], getState: () => store, state: store };
window.SessionPilot.API = { previewAction: async () => ({ ok: true }) };
// eslint-disable-next-line no-eval
eval(fs.readFileSync(path.join(__dirname, '../public/modules/voiceRouter.js'), 'utf8'));
const VR = window.SessionPilot.VoiceRouter;

test('spoken volume with a figure goes to the server in either word order', async () => {
  for (const said of ['turn down the lead vocal 6 dB', 'turn the vocal down 3 dB', 'turn up the vocal 200 percent', 'bass volume 80 percent']) {
    assert.strictEqual((await VR.route(said)).kind, 'fallback', said);
  }
});

test('spoken "turn up the click" does not move the selected track', async () => {
  const r = await VR.route('turn up the click');
  assert.strictEqual(r.kind, 'handled');
  assert.match(r.reply, /don't see a track called "click"/);
  const bass = await VR.route('turn up the bass');
  assert.strictEqual(bass.pending.actions[0].args.trackId, 't2');
  const plain = await VR.route('turn up the volume');
  assert.strictEqual(plain.pending.actions[0].args.trackId, 't1');
});

test('spoken pan over 100% is capped', async () => {
  const r = await VR.route('pan the bass 150 percent left');
  assert.strictEqual(r.pending.actions[0].args.pan, -1);
});

test('spoken "track 2" is the second track; a missing number is named', async () => {
  const pan = await VR.route('pan track 2 left');
  assert.strictEqual(pan.pending.actions[0].args.trackId, 't2');
  assert.strictEqual(pan.pending.actions[0].args.pan, -1);
  const mute = await VR.route('mute track 3');
  assert.strictEqual(mute.pending.actions[0].args.trackId, 't3');
  assert.match((await VR.route('pan track 9 left')).reply, /There is no track 9/);
});

test('a name two tracks share asks which', async () => {
  const r = await VR.route('pan the guitar hard left');
  assert.strictEqual(r.kind, 'handled');
  assert.match(r.reply, /Which track do you mean: "Guitar L" or "Guitar R"\?/);
});

test('spoken number words and "select track N"', async () => {
  for (const [said, id] of [['pan track two left', 't2'], ['pan track to left', 't2'], ['mute track three', 't3']]) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions[0].args.trackId, id, said);
  }
  const sel = await VR.route('select track 3');
  assert.strictEqual(sel.pending.actions[0].type, 'selectTrack');
  assert.strictEqual(sel.pending.actions[0].args.trackId, 't3');
  assert.match((await VR.route('select track 9')).reply, /There is no track 9/);
  const multi = await VR.route('mute tracks 3 and 4');
  assert.strictEqual(multi.kind, 'handled');
});

test('spoken: a named track wins over sound-alike numbers', async () => {
  const id = async (said) => {
    const r = await VR.route(said);
    return r.pending ? r.pending.actions[0].args.trackId : r.kind;
  };
  assert.strictEqual(await id('mute the drums track too'), 't3');
  assert.strictEqual(await id('solo the bass track too'), 't2');
  assert.strictEqual(await id('mute the guitar l track for'), 't4');
  const pan = await VR.route('pan the bass track to 50 left');
  assert.strictEqual(pan.pending.actions[0].args.trackId, 't2');
  assert.strictEqual(pan.pending.actions[0].args.pan, -0.5);
  assert.strictEqual((await VR.route('mute tracks three and four')).kind, 'handled');
  assert.strictEqual(await id('pan track to left'), 't2');
  assert.strictEqual(await id('mute track two'), 't2');
});

test('spoken: number vs name, several tracks, sound-alikes for mute/solo/arm', async () => {
  const conflict = await VR.route('mute track 3 but not the bass');
  assert.strictEqual(conflict.kind, 'handled');
  assert.match(conflict.reply, /Track 3 is "Drums", but you also said "Bass"/);
  for (const said of ['mute tracks 3 and 4', 'mute tracks three and four', 'solo tracks one and two', 'mute tracks 3 to 5']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /one track at a time/, said);
  }
  for (const [said, id] of [['mute track to', 't2'], ['solo track for', 't4'], ['mute track won', 't1']]) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions[0].args.trackId, id, said);
  }
  assert.match((await VR.route('mute track twenty one')).reply, /There is no track 21/);
  assert.match((await VR.route('select tracks 1 and 2')).reply, /one track at a time/);
});

test('spoken ranges, "mute all" and "mute 3"', async () => {
  for (const said of ['solo tracks 1-3', 'mute tracks 3 4', 'mute all', 'unmute everything']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /one track at a time/, said);
  }
  const m = await VR.route('mute 3');
  assert.strictEqual(m.pending.actions[0].args.trackId, 't3');
});

test('spoken word-number ranges and "mute three"', async () => {
  for (const said of ['mute tracks one through three', 'arm tracks one through three', 'mute tracks 2 through four', 'mute tracks one thru three', 'mute tracks one two']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /one track at a time/, said);
  }
  const m = await VR.route('mute three');
  assert.strictEqual(m.pending.actions[0].args.trackId, 't3');
  const solo = await VR.route('mute track 2 so everything else is clearer');
  assert.strictEqual(solo.pending.actions[0].args.trackId, 't2');
});

test('spoken bare ranges, plural names, rename without "to"', async () => {
  for (const said of ['mute two and three', 'mute 2 and 3', 'solo the vocals and mute everything else']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /one track at a time/, said);
  }
  assert.match((await VR.route('mute the guitars')).reply, /Which track do you mean: "Guitar L" or "Guitar R"\?/);
  const ren = await VR.route('rename track two bass');
  assert.strictEqual(ren.pending.actions[0].type, 'renameTrack');
  assert.strictEqual(ren.pending.actions[0].args.trackId, 't2');
  assert.strictEqual(ren.pending.actions[0].args.name, 'bass');
});

test('spoken: unknown names, two names, negation', async () => {
  for (const said of ['turn up kick', 'pan kick left', 'mute kick']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /don't see a track called "kick"/, said);
  }
  for (const said of ['solo bass and drums', 'mute bass and drums']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /one track at a time/, said);
  }
  assert.strictEqual((await VR.route("don't mute the bass")).kind, 'handled');
  assert.strictEqual((await VR.route('turn it up')).kind, 'fallback');
  assert.strictEqual((await VR.route('turn up the volume')).pending.actions[0].args.trackId, 't1');
  assert.strictEqual((await VR.route('mute second track')).pending.actions[0].args.trackId, 't2');
});

test('spoken: selected-track phrasings and a slight pan', async () => {
  for (const said of ['mute the selected track', 'solo the current track', 'mute that one', 'solo this one', 'arm it now', 'mute it please']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions[0].args.trackId, 't1', said);
  }
  const p = await VR.route('pan the bass slightly left');
  assert.strictEqual(p.pending.actions[0].args.trackId, 't2');
  assert.strictEqual(p.pending.actions[0].args.pan, -0.2);
});

test('spoken: "turn the headphones down" is not a cue-mix setup; nudge pans', async () => {
  const r = await VR.route('turn the headphones down');
  assert.notStrictEqual(r.kind, 'preview');
  assert.ok(!(r.pending && r.pending.workflow === 'setupHeadphoneMix'));
  const n = await VR.route('nudge the bass a bit left');
  assert.strictEqual(n.pending.actions[0].args.trackId, 't2');
  assert.strictEqual(n.pending.actions[0].args.pan, -0.2);
  const p = await VR.route('pan the bass slightly left 30 percent');
  assert.strictEqual(p.pending.actions[0].args.pan, -0.3);
});

test('spoken: headphones with no cue track hint; moderate move', async () => {
  const r = await VR.route('turn up the headphones');
  assert.ok(r.kind === 'handled' || r.kind === 'fallback', r.kind);
  if (r.kind === 'handled') assert.match(r.reply, /set up a headphone mix/);
  const m = await VR.route('move the bass to the right');
  assert.strictEqual(m.pending.actions[0].args.pan, 0.5);
});

test('spoken effect requests go to the server, not the fader', async () => {
  assert.strictEqual((await VR.route('turn down the reverb on the vocal')).kind, 'fallback');
  assert.strictEqual((await VR.route('turn down the bass')).pending.actions[0].args.trackId, 't2');
});


test('spoken preferences go to the server to be saved, not run as commands', async () => {
  for (const said of ['my hook workflow is comp then tune', 'remember that I comp then tune', 'I punch in by region']) {
    assert.strictEqual((await VR.route(said)).kind, 'fallback', said);
  }
  // The commands themselves still run by voice.
  assert.strictEqual((await VR.route('comp takes')).kind, 'execute');
});

test('spoken "turn off monitoring on the lead vocal" turns it off', async () => {
  const off = await VR.route('turn off monitoring on the lead vocal');
  assert.strictEqual(off.pending.actions[0].type, 'toggleMonitoring');
  assert.deepStrictEqual(off.pending.actions[0].args, { trackId: 't1', enabled: false, expect: { trackName: 'Lead Vocal', unique: true } });
  assert.match(off.successMessage, /Disabled monitoring on "Lead Vocal"/);
  const offBass = await VR.route('monitoring off on the bass');
  assert.deepStrictEqual(offBass.pending.actions[0].args, { trackId: 't2', enabled: false, expect: { trackName: 'Bass', unique: true } });
  const on = await VR.route('turn on monitoring on the bass');
  assert.deepStrictEqual(on.pending.actions[0].args, { trackId: 't2', enabled: true, expect: { trackName: 'Bass', unique: true } });
  const plain = await VR.route('turn monitoring on');
  assert.deepStrictEqual(plain.pending.actions[0].args, { trackId: 't1', enabled: true, expect: { trackName: 'Lead Vocal', unique: true } });
});

test('spoken MIDI and instrument tracks go to the server, which makes the right kind', async () => {
  for (const said of ['create a MIDI track', 'add an instrument track with ReaSynth', 'new midi track called Keys']) {
    assert.strictEqual((await VR.route(said)).kind, 'fallback', said);
  }
  const audio = await VR.route('create a track called Harmony');
  assert.strictEqual(audio.pending.actions[0].type, 'createTrack');
  assert.strictEqual(audio.pending.actions[0].args.name, 'Harmony');
});

test('spoken "arm track" with no name is the selected track, as when typed', async () => {
  for (const [said, type] of [['arm track', 'armTrack'], ['mute the track', 'muteTrack'], ['solo track', 'soloTrack']]) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions[0].type, type, said);
    assert.strictEqual(r.pending.actions[0].args.trackId, 't1', said);
  }
  // A name or number that isn't there is still named, never swapped for the selected track.
  assert.match((await VR.route('arm the kazoo track')).reply, /don't see a track called "kazoo"/);
  assert.match((await VR.route('arm track nine')).reply, /There is no track 9/);
  assert.strictEqual((await VR.route('arm tracks')).kind, 'handled');
});

test('spoken plugin commands go to the server, even when a track word is a command word', async () => {
  for (const said of ['remove the delay from lead vocal', 'remove the reverb from the solo track', 'bypass the compressor on the bass',
    'take the delay off the lead vocal', 'un-bypass the delay', 'show the plugins on the bass']) {
    assert.strictEqual((await VR.route(said)).kind, 'fallback', said);
  }
  // Ordinary commands that share a verb are not taken for plugin commands.
  assert.strictEqual((await VR.route('disable monitoring on the bass')).pending.context.actionType, 'toggleMonitoring');
});

test('spoken "create track Harmony" names the track, as when typed', async () => {
  for (const [said, name] of [['create track Harmony', 'Harmony'], ['create a track for the bass', 'New Track'], ['create a track called For You', 'For You']]) {
    assert.strictEqual((await VR.route(said)).pending.actions[0].args.name, name, said);
  }
});

test('every way of saying "off" turns it off, spoken as typed', async () => {
  const { switchWanted } = require('../server/services/switchWords');
  for (const [said, kind, want] of [
    ['mute the bass', 'mute', 'on'], ['turn on the mute on the bass', 'mute', 'on'], ['mute the bass too', 'mute', 'on'],
    ['unmute the bass', 'mute', 'off'], ['un-mute the bass', 'mute', 'off'], ['take the bass off mute', 'mute', 'off'],
    ['turn off the mute on the bass', 'mute', 'off'], ['take the mute off the bass', 'mute', 'off'], ['stop muting the bass', 'mute', 'off'],
    ['stop the playback and mute the bass', 'mute', 'on'],
    ['turn solo off on the bass', 'solo', 'off'], ['solo off', 'solo', 'off'], ['remove the solo from the bass', 'solo', 'off'], ['solo the bass', 'solo', 'on'],
    ['stop monitoring the vocal', 'monitor', 'off'], ['turn off monitoring on the bass', 'monitor', 'off'], ['monitor the bass', 'monitor', 'on'],
    ['arm the bass', 'arm', 'on'], ['disarm the bass', 'arm', 'off'], ['turn off record enable on the bass', 'arm', 'off'], ['record enable the bass', 'arm', 'on'],
    ['unmute the bass no mute it', 'mute', 'both']
  ]) {
    assert.strictEqual(switchWanted(said, kind), want, `typed: ${said}`);
    assert.strictEqual(VR.switchWanted(said, kind), want, `spoken: ${said}`);
  }
  for (const [said, type, enabled, id] of [
    ['take the bass off mute', 'muteTrack', false, 't2'],
    ['turn off the mute on the bass', 'muteTrack', false, 't2'],
    ['turn solo off on the bass', 'soloTrack', false, 't2'],
    ['solo off', 'soloTrack', false, 't1'],
    ['stop monitoring the drums', 'toggleMonitoring', false, 't3'],
    ['take the bass off record arm', 'disarmTrack', undefined, 't2'],
    ['mute the bass', 'muteTrack', true, 't2'],
    ['solo it', 'soloTrack', true, 't1']
  ]) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    const [action] = r.pending.actions;
    assert.strictEqual(action.type, type, said);
    assert.strictEqual(action.args.enabled, enabled, said);
    assert.strictEqual(action.args.trackId, id, said);
  }
});

test('two tracks, a part of the song or a plugin never turn into one track', async () => {
  for (const said of ['mute the bass not the drums', 'solo the bass no wait the drums', 'make the bass quieter than the lead vocal']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /one track at a time/, said);
  }
  for (const said of ['make the chorus louder', 'turn the mix down', 'pan the rest left', 'mute the chorus']) {
    // answered here, or sent on to the server, which says it is not a track
    const r = await VR.route(said);
    assert.ok(['handled', 'fallback'].includes(r.kind), `${said}: ${r.kind}`);
  }
  // the server explains these two
  assert.strictEqual((await VR.route('mute the delay on the vocal')).kind, 'fallback');
  assert.strictEqual((await VR.route('unmute the bass mute the drums')).kind, 'fallback');
  assert.strictEqual((await VR.route('turn down the volume in the chorus')).pending.actions[0].args.trackId, 't1');
});

test('in a chain, "it" is left to the server, which knows the step before', async () => {
  const chain = [{ type: 'selectTrack', args: { trackId: 't2' } }];
  assert.strictEqual((await VR.route('mute it', { chain })).kind, 'fallback');
  assert.strictEqual((await VR.route('mute harmony', { chain })).kind, 'fallback');
  assert.strictEqual((await VR.route('mute the drums', { chain })).pending.actions[0].args.trackId, 't3');
  assert.strictEqual((await VR.route('mute it')).pending.actions[0].args.trackId, 't1');
});

test('a spoken marker request names a marker, whatever track or command words the name holds', async () => {
  const cases = [
    ['add marker guitar solo', { name: 'guitar solo' }],
    ['add marker Lead Vocal Solo', { name: 'Lead Vocal Solo' }],
    ['Add a marker called mute the bass.', { name: 'mute the bass' }],
    ['drop a marker called solo the lead vocal', { name: 'solo the lead vocal' }],
    ['insert a marker named arm the lead vocal', { name: 'arm the lead vocal' }],
    ['create a marker named record vocals', { name: 'record vocals' }],
    ['place marker pan the bass left', { name: 'pan the bass left' }],
    ['put a marker here called record', { name: 'record' }],
    ['marker here called drums solo', { name: 'drums solo' }],
    ['please add a marker play it back', { name: 'play it back' }],
    ['can you add a marker called bass', { name: 'bass' }],
    ['add a marker at bar 17 named solo the lead vocal', { name: 'solo the lead vocal', bar: 17 }],
    ['drop a marker on bar 9', { name: 'Marker', bar: 9 }],
    ['add a marker', { name: 'Marker' }],
    ['add a bookmark called guitar solo', { name: 'guitar solo' }]
  ];
  for (const [said, args] of cases) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions.length, 1, said);
    assert.strictEqual(r.pending.actions[0].type, 'insertMarker', said);
    assert.deepStrictEqual(r.pending.actions[0].args, args, said);
  }
  assert.match((await VR.route('add a marker at bar 12 called Bridge')).successMessage, /Inserted marker "Bridge" at bar 12\./);

  // Going to a marker or a section is not a track command either.
  for (const [said, name] of [['go to marker lead vocal solo', 'lead vocal solo'], ['jump to marker mute the bass', 'mute the bass'],
    ['go to the solo', 'solo'], ['go to solo 2', 'solo 2'], ['go to the chorus', 'chorus']]) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions[0].type, 'goToMarker', said);
    assert.strictEqual(r.pending.actions[0].args.name, name, said);
  }

  // A note, a region or a marker's new name: the server answers; no track is touched.
  for (const said of ['mark this as mute the bass', 'add a note solo the lead vocal', 'add a region called mute the bass',
    'add region drums solo', 'name the marker solo the lead vocal', 'call the region arm the lead vocal']) {
    assert.strictEqual((await VR.route(said)).kind, 'fallback', said);
  }
  assert.match((await VR.route('rename marker 2 to mute the bass')).reply, /can't move, rename, recolour or delete markers yet/);
  const bookmark = await VR.route('bookmark mute the bass');
  assert.strictEqual(bookmark.pending.actions[0].type, 'insertMarker');

  // Track commands are untouched: only the opening words make a marker request.
  for (const [said, type, id] of [['solo the bass', 'soloTrack', 't2'], ['mute the drums', 'muteTrack', 't3'], ['arm the lead vocal', 'armTrack', 't1'],
    ['solo', 'soloTrack', 't1']]) {
    const r = await VR.route(said);
    assert.strictEqual(r.pending.actions[0].type, type, said);
    assert.strictEqual(r.pending.actions[0].args.trackId, id, said);
  }
  assert.match((await VR.route('solo the guitar')).reply, /Which track do you mean/);
  assert.match((await VR.route('mute the marker track')).reply, /don't see a track called "marker"/);
});

test('a spoken change to an existing marker is answered, never run as a new marker', async () => {
  for (const said of ['remove the last marker', 'delete marker 3', 'delete the chorus marker', 'move marker 2 to bar 40',
    'move the chorus marker to bar 40', 'make marker 2 red', 'set marker 3 to chorus', 'clear all markers',
    'remove all the markers', 'delete every marker', 'change marker 2 to bridge', 'color marker 1 blue', 'Get rid of that marker.']) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'handled', said);
    assert.match(r.reply, /can't move, rename, recolour or delete markers yet/, said);
  }
  // Not a marker, and not run here: the server answers these.
  for (const said of ['add a marker track', 'move to marker 2']) {
    assert.strictEqual((await VR.route(said)).kind, 'fallback', said);
  }
  // Adding words still add one.
  for (const [said, args] of [['marker here', { name: 'Marker' }], ["let's drop a marker here", { name: 'Marker' }],
    ['i want a marker here', { name: 'Marker' }], ['new marker', { name: 'Marker' }], ['make a new marker', { name: 'Marker' }],
    ['set a marker at bar 5', { name: 'Marker', bar: 5 }], ['make a marker called hook', { name: 'hook' }]]) {
    const r = await VR.route(said);
    assert.strictEqual(r.kind, 'execute', said);
    assert.strictEqual(r.pending.actions[0].type, 'insertMarker', said);
    assert.deepStrictEqual(r.pending.actions[0].args, args, said);
  }
});
