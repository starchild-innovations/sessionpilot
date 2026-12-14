// SessionPilot for REAPER - On or Off
// Whether a command turns mute, solo, record arm or monitoring on or off. "Off" is said
// in many ways ("take the bass off mute", "turn solo off on the drums", "stop muting
// the bass"), and reading one of them as "on" does the opposite of what was asked.
// public/modules/voiceRouter.js has the same rules for speech (test/switchWords.test.js
// checks that the two agree).

const SWITCH_WORDS = {
  mute: 'mut(?:e|ed|ing)',
  solo: 'solo(?:ed|ing|d)?',
  arm: '(?:rec(?:ord)? ?)?(?:arm(?:ed|ing)?|enabled?)',
  monitor: '(?:input )?monitor(?:ed|ing)?'
};

function plain(message) {
  return String(message || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * @param {string} message
 * @param {'mute'|'solo'|'arm'|'monitor'} kind
 * @returns {'on'|'off'|'both'} 'both' when the words contradict each other: ask.
 */
function switchWanted(message, kind) {
  const text = plain(message);
  const word = SWITCH_WORDS[kind];
  const has = (pattern) => new RegExp(pattern).test(text);

  // "turn off monitoring on the lead vocal": the "on" there belongs to the track.
  if (kind === 'monitor') return has('\\b(?:off|disable|stop|no longer|unmonitor)\\b') ? 'off' : 'on';

  const name = '(?:(?!and\\b|then\\b|but\\b)\\w+ ){0,4}';
  const off = has(`\\boff (?:of )?(?:the )?${word}\\b`) // "off mute", "turn off the mute"
    || has(`\\b${word} (?:\\w+ )?off\\b`) // "solo off"
    || has(`\\b(?:turn|switch|take|shut) (?:\\w+ )*?${word} (?:\\w+ )*?off\\b`) // "take the solo on the drums off"
    || has(`\\b(?:turn|switch|shut) off ${name}${word}\\b`) // "turn off the bass mute"
    || has(`\\bstop (?:the )?${word}\\b`)
    || has(`\\b(?:disable|remove|cancel|lift|get rid of|no longer|not be) ${name}${word}\\b`);
  const undone = has(`\\b(?:un|dis) ?${word}\\b`);
  const stillOn = has(`\\b(?:turn|switch) on (?:the )?${word}\\b`)
    || has(`\\b(?:turn|switch) (?:the )?${word} (?:back )?on\\b`)
    || (undone && new RegExp(`\\b${kind}\\b`).test(text.replace(new RegExp(`\\b(?:un|dis) ?${word}\\b`, 'g'), ' ')));

  if ((off || undone) && stillOn) return 'both';
  return off || undone ? 'off' : 'on';
}

/** The message without the words that only say on or off, so they are not taken for a track's name. */
function withoutSwitchWords(message, kind) {
  if (switchWanted(message, kind) === 'on' && !/\b(?:turn|switch|enable|on)\b/i.test(String(message || ''))) return message;
  return String(message || '')
    .replace(new RegExp(`\\b(?:un-?|dis)?${SWITCH_WORDS[kind].replace(/ /g, '[ -]')}\\b`, 'gi'), ' ')
    .replace(/\b(?:turn|switch|shut|take|stop|disable|enable|remove|cancel|lift|get\s+rid\s+of|no\s+longer|off|from|back)\b/gi, ' ')
    .replace(/\b(?:the|my)\s+(?=(?:on|of|from|for)\b|$)/gi, ' ');
}

module.exports = { switchWanted, withoutSwitchWords };
