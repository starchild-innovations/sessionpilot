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

test('"what can you do" as the first message is answered, not taken as the goal', async () => {
  const [first] = await talk('intake-help', ['what can you do']);
  assert.match(first.message, /I'm your session engineer/);
});
