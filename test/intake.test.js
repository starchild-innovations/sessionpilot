const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
process.env.USER_PROFILE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sp-intake-')), 'p.json');
process.env.SESSIONPILOT_TEMPLATES_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sp-intake-tpl-')), 'templates');
delete process.env.ANTHROPIC_API_KEY;

const MockBridge = require('../server/bridge/MockReaperBridge');
const userProfile = require('../server/services/userProfile');
const sessionMemory = require('../server/services/sessionMemory');
const aiOrchestrator = require('../server/services/aiOrchestrator');
const orchestrator = require('../server/services/chatOrchestrator');

const intentOf = (message) => {
  const matched = aiOrchestrator.classifyIntent(message);
  return matched ? matched.intent : null;
};

async function talk(sessionId, messages) {
  await userProfile.updateField('assistantMode', 'default');
  const bridge = new MockBridge();
  const replies = [];
  for (const message of messages) {
    replies.push(await orchestrator.processMessage(bridge, message, { sessionId }));
  }
  return replies;
}

test('a greeting is a hello and nothing else', () => {
  for (const hello of ['hi', 'Hey!', 'hello', 'hey there', 'yo', 'sup?']) {
    assert.strictEqual(intentOf(hello), 'greeting', hello);
  }
  // Each of these used to be taken for a greeting because of its first letters.
  for (const notHello of ['hip-hop', 'hiphop', 'highs are harsh on the lead vocal', 'support vocals need to come down',
    'your move', 'hi-hat is too loud', 'history', 'hide the drums', 'yoga music']) {
    assert.notStrictEqual(intentOf(notHello), 'greeting', notHello);
  }
  assert.strictEqual(intentOf('what can you do'), 'greeting');
});

test('answering the genre question with "hip-hop" is recorded, not greeted', async () => {
  const [first, second] = await talk('intake-hiphop', ['a new song', 'hip-hop']);
  assert.match(first.message, /genre or vibe/);
  assert.strictEqual(second.message, "Got it — a new song. hip-hop session, noted. Let's make it happen — what do you need first?");
  const intake = sessionMemory.getSnapshot('intake-hiphop').intake;
  assert.deepStrictEqual(intake.answers, { goal: 'a new song', genre: 'hip-hop' });
  assert.strictEqual(intake.complete, true);
});

test('the first answer is kept as the goal; the same question is not asked twice', async () => {
  const [first] = await talk('intake-first', ['overdubs on the hook']);
  assert.doesNotMatch(first.message, /What are we working on/);
  assert.match(first.message, /genre or vibe/);
  assert.strictEqual(sessionMemory.getSnapshot('intake-first').intake.answers.goal, 'overdubs on the hook');
});

test('"hello" first starts the two questions instead of skipping them', async () => {
  const [hello, goal, genre] = await talk('intake-hello', ['hello', 'a new song', 'skip']);
  assert.match(hello.message, /What are we working on today\?/);
  assert.match(goal.message, /genre or vibe/);
  assert.strictEqual(genre.message, "Got it — a new song. Let's make it happen — what do you need first?");
});

test('a command as the first message still runs and skips the questions', async () => {
  const [first, second] = await talk('intake-command', ['mute the adlibs', 'what can you do']);
  assert.strictEqual(first.proposedActions[0].type, 'muteTrack');
  assert.strictEqual(sessionMemory.getSnapshot('intake-command').intake.complete, true);
  assert.match(second.message, /I'm your session engineer/);
});

test('"what should I do next?" as the first message is answered, not taken as the goal', async () => {
  const [first] = await talk('intake-advisor', ['what should I do next?']);
  assert.doesNotMatch(first.message, /genre or vibe/);
  assert.strictEqual(sessionMemory.getSnapshot('intake-advisor').intake.complete, true);
});

test('the goal is repeated back without a second full stop', async () => {
  const [, second] = await talk('intake-punct', ['a new song!', 'hip-hop.']);
  assert.strictEqual(second.message, "Got it — a new song. hip-hop session, noted. Let's make it happen — what do you need first?");
});

test('"what can you do" as the first message is answered, not taken as the goal', async () => {
  const [first] = await talk('intake-help', ['what can you do']);
  assert.match(first.message, /I'm your session engineer/);
});

test('"session info" reports the open project instead of placeholders', async () => {
  const [reply] = await talk('info-open', ['session info']);
  assert.match(reply.message, /^Project: Vocal Session - Track 7$/m);
  assert.match(reply.message, /^Tracks: [1-9]\d*$/m);
  assert.match(reply.message, /^BPM: \d+$/m);
  assert.match(reply.message, /^Sample Rate: [\d.]+ kHz$/m);
  assert.match(reply.message, /^Markers: \d+, regions: \d+$/m);
  // the file name only: the folder path usually holds the computer's user name
  assert.match(reply.message, /^File: Track7\.rpp$/m);
  assert.doesNotMatch(reply.message, /\?|Untitled|Not saved yet|Users/);
});

test('"session info" says so when the project has no name or file yet', async () => {
  await userProfile.updateField('assistantMode', 'default');
  const bridge = new MockBridge();
  bridge._projectName = '';
  bridge._projectPath = '';
  const reply = await orchestrator.processMessage(bridge, 'project info', { sessionId: 'info-unsaved' });
  assert.match(reply.message, /^Project: Untitled$/m);
  assert.match(reply.message, /^File: Not saved yet$/m);
});

test('"session info" shows a Windows project by its file name', async () => {
  await userProfile.updateField('assistantMode', 'default');
  const bridge = new MockBridge();
  bridge._projectPath = 'C:\\Users\\artist\\Music\\Demo Song.RPP';
  const reply = await orchestrator.processMessage(bridge, 'session info', { sessionId: 'info-windows' });
  assert.match(reply.message, /^File: Demo Song\.RPP$/m);
});

// A check of the REAPER script's text only: these tests cannot run REAPER.
test('the REAPER script takes the project file from EnumProjects and keeps the name GetProjectName returns', () => {
  const lua = fs.readFileSync(path.join(__dirname, '..', 'reaper', 'SessionPilotBridge.lua'), 'utf8');
  const start = lua.indexOf('local function getProjectSummary()');
  assert.ok(start > 0, 'getProjectSummary not found');
  const body = lua.slice(start, lua.indexOf('\nend', start));
  // the .rpp file comes from EnumProjects; GetProjectPath is the recording folder
  assert.match(body, /local _, projFile = reaper\.EnumProjects\(-1, ""\)/);
  assert.doesNotMatch(body, /reaper\.GetProjectPath/);
  // GetProjectName's first returned value is not thrown away
  assert.doesNotMatch(body, /local _, projName = reaper\.GetProjectName/);
  assert.match(body, /local nameA, nameB = reaper\.GetProjectName\(proj, ""\)/);
});

test('a question or a request as the first message is not taken as the goal', async () => {
  const asks = ['why does my vocal sound muddy?', 'how do I get a punchier drum sound?', 'make the vocals sit better in the mix',
    'the lead vocal sounds harsh', 'can you help me with my drums'];
  for (const [i, message] of asks.entries()) {
    const [first] = await talk(`intake-asks-${i}`, [message]);
    assert.doesNotMatch(first.message, /genre or vibe/, message);
    assert.strictEqual(sessionMemory.getSnapshot(`intake-asks-${i}`).intake.complete, true, message);
  }
});

test('a punch or loop on a named section as the first message is not taken as the goal', async () => {
  for (const [i, message] of ['punch the chorus', 'loop verse 2', 'punch the pre-chorus', "let's punch the hook", 'redo the chorus'].entries()) {
    const [first] = await talk(`intake-punch-${i}`, [message]);
    assert.match(first.message, /^(?:I can set up a punch-in for "Chorus"|I couldn't match "(?:verse 2|pre chorus)")/, message);
    assert.strictEqual(sessionMemory.getSnapshot(`intake-punch-${i}`).intake.complete, true, message);
  }
});

test('a question asked instead of the genre is not stored as the genre', async () => {
  const [, second] = await talk('intake-mid', ['a new song', 'how do I get a punchier drum sound?']);
  assert.doesNotMatch(second.message, /session, noted/);
  const { intake } = sessionMemory.getSnapshot('intake-mid');
  assert.deepStrictEqual([intake.complete, intake.answers.genre], [true, undefined]);
});

test('ordinary answers to the two questions are still taken as answers', async () => {
  const answers = ['a new song', 'make a beat', 'overdubs', 'vocals for the second verse', 'I want to finish a hook', 'mixing an EP',
    'a punchy chorus', 'loops for the verse', 'a drum loop for the verse', 'the chorus'];
  for (const [i, message] of answers.entries()) {
    const [first, second] = await talk(`intake-answers-${i}`, [message, 'maybe hip-hop?']);
    assert.match(first.message, /genre or vibe/, message);
    assert.match(second.message, /maybe hip-hop session, noted/, message);
  }
});

test('in AI Engineer mode a first question reaches Claude', async () => {
  await userProfile.updateField('assistantMode', 'ai');
  try {
    const asked = [];
    const reply = await orchestrator.processMessage(new MockBridge(), 'why does my vocal sound muddy?', {
      sessionId: 'intake-ai',
      __agentOverride: async ({ message }) => { asked.push(message); return { message: 'Cut some 300 Hz.', proposedActions: [], requiresConfirmation: false }; }
    });
    assert.deepStrictEqual(asked, ['why does my vocal sound muddy?']);
    assert.match(reply.message, /300 Hz/);
  } finally {
    await userProfile.updateField('assistantMode', 'default');
  }
});
