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
    assert.equal(text, 'Intro (bars 1-16), Verse 1 (bars 16-48), Chorus (bars 48-80)');
    assert.equal(describeSections([{ name: 'Outro', startBar: 96, endBar: null }, { name: 'Tag' }]), 'Outro (from bar 96), Tag');
    assert.equal(describeSections(undefined), '');
  });
});
