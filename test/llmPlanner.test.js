const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { responseText } = require('../server/services/llmPlanner');

describe('responseText', () => {
  it('reads the text after a leading thinking block', () => {
    const response = { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: ' {"intent":"x"} ' }] };
    assert.equal(responseText(response), '{"intent":"x"}');
  });

  it('joins several text blocks and ignores other blocks', () => {
    const response = { content: [{ type: 'text', text: 'a' }, { type: 'tool_use' }, { type: 'text', text: 'b' }] };
    assert.equal(responseText(response), 'a\nb');
  });

  it('returns an empty string when there is no text', () => {
    assert.equal(responseText({ content: [{ type: 'thinking', thinking: '' }] }), '');
    assert.equal(responseText({}), '');
  });
});

describe('describeSections', () => {
  it('names each section once and never prints "null" for an open end', async () => {
    const { describeSections } = require('../server/services/llmPlanner');
    const MockBridge = require('../server/bridge/MockReaperBridge');
    const { buildSessionContext } = require('../server/services/contextBuilder');
    const log = console.log;
    console.log = () => {};
    let context;
    try { context = await buildSessionContext(new MockBridge()); } finally { console.log = log; }
    const text = describeSections(context.sections);
    assert.equal(text, 'Intro (bars 1-10), Verse 1 (bars 10-29), Chorus (bars 29-48)');
    assert.equal(describeSections([{ name: 'Outro', startBar: 96, endBar: null }, { name: 'Tag' }]), 'Outro (from bar 96), Tag');
    assert.equal(describeSections(undefined), '');
  });
});

describe('which section a message means', () => {
  const { readSection, findSectionMatch } = require('../server/services/llmPlanner');
  const song = (...list) => ({ sections: list.map(([name, startBar, endBar]) => ({ name, startBar, endBar })) });
  const found = (context, said) => { const s = findSectionMatch(context, readSection(said)); return s && `${s.name}@${s.startBar}`; };
  const full = song(['Verse 1', 9, 25], ['Verse 1', 9, 17], ['Pre-Chorus', 17, 25], ['Chorus', 25, 41], ['Verse 2', 41, 57], ['Chorus 2', 57, 73], ['Bridge', 73, 81]);

  it('reads the number before or after the name, as a figure or a word', () => {
    for (const said of ['loop verse 2', 'loop verse two', 'loop the second verse', 'punch in on the 2nd verse']) assert.equal(found(full, said), 'Verse 2@41', said);
    assert.equal(found(full, 'loop verse'), 'Verse 1@9');
    assert.equal(found(full, 'loop the last chorus'), 'Chorus 2@57');
    assert.equal(found(full, 'loop chorus 1'), 'Chorus@25');
  });

  it('knows a Pre-Chorus from a Chorus, however it is written', () => {
    for (const said of ['punch the pre-chorus', 'punch the pre chorus', 'punch the prechorus']) assert.equal(found(full, said), 'Pre-Chorus@17', said);
    assert.equal(found(song(['Pre-Chorus 1', 17, 25], ['Chorus 1', 25, 41]), 'punch the chorus'), 'Chorus 1@25');
  });

  it('never answers with another section when the numbered one is not there', () => {
    assert.equal(found(full, 'loop verse 3'), null);
    assert.equal(found(song(['Verse 1', 9, 25], ['Verse 3', 57, 73]), 'loop verse 2'), null);
    assert.equal(found(song(['Verse', 9, 25], ['Verse', 41, 57]), 'loop verse 2'), 'Verse@41');
  });

  it('does not take a count for a section number', () => {
    for (const said of ['loop the chorus 2 times', 'loop the chorus one more time', 'punch in on the chorus 2 beats pre-roll']) assert.equal(found(full, said), 'Chorus@25', said);
  });

  it('prefers a section called Hook, and reads "hook" as the chorus when there is none', () => {
    assert.equal(found(full, 'loop the hook'), 'Chorus@25');
    assert.equal(found(song(['Chorus', 25, 41], ['Hook', 41, 49]), 'loop the hook'), 'Hook@41');
  });
});

describe('a Claude reply that cannot be used', () => {
  it('is explained in the chat, and the built-in rules answer', async () => {
    const http = require('node:http');
    const os = require('node:os');
    const path = require('node:path');
    const MockBridge = require('../server/bridge/MockReaperBridge');
    const sessionMemory = require('../server/services/sessionMemory');
    const { processMessage } = require('../server/services/chatOrchestrator');
    const keep = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'USER_PROFILE_PATH'].map((k) => [k, process.env[k]]);
    let reply;
    const stub = http.createServer((req, res) => {
      req.resume();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'stub', usage: { input_tokens: 1, output_tokens: 1 }, ...reply }));
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    Object.assign(process.env, {
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${stub.address().port}`,
      USER_PROFILE_PATH: path.join(os.tmpdir(), `sp-llm-${process.pid}.json`)
    });
    const bridge = new MockBridge();
    bridge._simulateLatency = async () => {};
    sessionMemory.updateIntake('bad-reply', { started: true, complete: true, answers: {}, currentQuestion: null });
    const text = (value) => [{ type: 'text', text: value }];
    try {
      for (const [sent, expected] of [
        [{ stop_reason: 'max_tokens', content: text('{"kind":"adv') }, /^Claude's reply was cut off\. SessionPilot used its built-in rules\./],
        [{ stop_reason: 'refusal', content: [] }, /^Claude declined to answer this one\./],
        [{ stop_reason: 'end_turn', content: text('Sure, I can do that.') }, /^Claude's reply could not be read\./],
        [{ stop_reason: 'end_turn', content: text('{not json}') }, /^Claude's reply could not be read\./],
        [{ stop_reason: 'end_turn', content: text('{"kind":"workflow","workflow":"quickPunchLoop","args":{},"message":"Looping."}') }, /^Which bars\? /],
        [{ stop_reason: 'end_turn', content: text('{"kind":"workflow","workflow":"markSongStructure","args":{"sections":[{"name":"Verse"}]},"message":"Marking."}') }, /^Which bar does "Verse" start at\?/]
      ]) {
        reply = sent;
        const res = await processMessage(bridge, 'something the rules do not know', { sessionId: 'bad-reply' });
        assert.match(res.message, expected);
        assert.deepEqual(res.proposedActions, []);
      }
    } finally {
      for (const [k, v] of keep) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      await new Promise((resolve) => stub.close(resolve));
    }
  });
});
