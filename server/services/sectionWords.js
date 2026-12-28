// SessionPilot for REAPER - Section Words
// How the parts of a song are named and numbered in a message, in one place, so that
// "verse 2", "verse two" and "the second verse" are the same verse everywhere.

// "pre chorus" before "chorus": the longer name has to be tried first.
const SECTION = 'intro|verse|pre[-\\s]?chorus|chorus|hook|bridge|outro|break|solo|interlude';

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const ORDINALS = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
  '1st': 1, '2nd': 2, '3rd': 3, '4th': 4, '5th': 5, '6th': 6
};
const NUMBER = `\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')}`;
const ORDINAL = Object.keys(ORDINALS).join('|');

// The number after a section's name. In "the chorus 4 times", "the verse one more time" and
// "the verse 2 beats early" it counts something else.
const NOT_A_COUNT = '(?!\\s*(?:%|(?:more|times?|of|bars?|beats?|measures?|seconds?|db|percent)\\b))';
const AFTER_NAME = `(?:\\s*(${NUMBER})\\b${NOT_A_COUNT})?`;

function readNumber(word) {
  const said = String(word || '').toLowerCase();
  if (/^\d+$/.test(said)) return parseInt(said, 10);
  return NUMBER_WORDS[said] || ORDINALS[said] || null;
}

/** "verse", 2 -> "verse 2". Without a number the name is left as it was said. */
function sectionName(section, number) {
  const n = readNumber(number);
  return n ? `${section} ${n}` : section;
}

module.exports = { SECTION, NUMBER_WORDS, NUMBER, ORDINAL, AFTER_NAME, readNumber, sectionName };
