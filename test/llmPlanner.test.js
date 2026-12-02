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
