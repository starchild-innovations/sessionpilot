// SessionPilot for REAPER - Instant Commands
// Which typed commands run at once, without a click: transport, arm, monitor, mute,
// solo, undo and redo, when the message is that command and nothing else. Anything
// longer ("stop muting the drums", "mute the bass when the chorus starts") is still
// shown first, because the one command found in it may not be all that was meant.

const { NUMBER } = require('./sectionWords');

// Intents cheap and unambiguous enough to always run deterministically,
// even in AI mode (instant + free) - no need to round-trip through the agent.
const FAST_PATH_INTENTS = new Set([
  'transport_play', 'transport_stop', 'transport_pause', 'transport_record',
  'transport_goto_start', 'transport_goto_end', 'transport_goto_bar',
  'arm_track', 'disarm_track', 'mute_track', 'solo_track', 'toggle_monitoring',
  'undo', 'redo', 'goto_marker'
]);

const LEADING = /^(?:(?:ok|okay|hey|alright|all right|right|so|now|please|just|quick|quickly|can you|could you|would you|will you)\s+)+/;
const TRAILING = /(?:\s+(?:please|now|right now|thanks|thank you|for me))+$/;

// The whole message, once polite words are gone.
const WHOLE = {
  transport_stop: /^(?:(?:hit |press )?stop(?: stop)*)(?: (?:it|that|this|play|playing|playback|record|recording|rolling|everything|(?:the |this |that )?(?:playback|recording|transport|tape|take|track|song|music|session)))?$/,
  transport_play: /^(?:(?:hit |press )?play(?: (?:it|back|it back|that back|(?:the |this )?(?:song|session|project)))?|(?:start|resume) (?:the )?(?:play|playing|playback))$/,
  transport_pause: /^(?:hit |press )?pause(?: (?:it|play|playing|record|(?:the )?(?:playback|recording|transport|song)))?$/,
  transport_record: /^(?:(?:hit |press )?record|start (?:the )?(?:record|recording)|roll tape|let ?s record)$/,
  transport_goto_start: /^(?:(?:go|jump)(?: back)? to (?:the )?(?:start|beginning|top)|(?:go to |jump to )?(?:the )?top of (?:the )?(?:song|project|session)|rewind to (?:the )?(?:start|beginning)|(?:go|take it) from the top|from the top|go to bar 1)(?: of (?:the )?(?:song|project|session))?$/,
  transport_goto_end: /^(?:go|jump) to (?:the )?end(?: of (?:the )?(?:song|project|session))?$/,
  transport_goto_bar: /^(?:(?:go|jump|move|skip)(?: the cursor)? to )?(?:the )?bar \d+$/,
  goto_marker: new RegExp(`^(?:go|jump) to (?:the )?(?:marker \\S.*|(?:intro|verse|pre ?chorus|chorus|hook|bridge|outro|break|solo|interlude)(?: (?:${NUMBER}))?)$`),
  undo: /^(?:undo(?: (?:it|that|this|(?:the |that |my )?last(?: (?:one|thing|step|action|change|edit))?))?|take (?:that|it) back)$/,
  redo: /^redo(?: (?:it|that|this|(?:the |that )?last(?: (?:one|thing|step|action|change|edit))?))?$/
};

// "mute the drums", "record arm track 3", "turn monitoring off on the vocal".
const TRACK_INTENTS = new Set(['arm_track', 'disarm_track', 'mute_track', 'solo_track', 'toggle_monitoring']);
const TRACK_VERB = /^(?:(?:record |rec )?(?:arm|disarm|un ?arm)|(?:un ?)?mute|(?:un ?)?solo|record ?(?:enable|disable)|monitor|monitoring|(?:turn|switch) (?:on |off )?(?:the )?(?:input )?monitor(?:ing)?|(?:enable|disable) (?:the )?(?:input )?monitor(?:ing)?)\b/;
// A second command, a correction, a condition or a time: the verb at the front is not all of it.
const MORE_THAN_ONE_THING = /\b(?:and|then|but|or|plus|with|except|when|while|until|till|if|unless|after|before|during|once|every|in|at|from|only|not|no|instead|rather|wait|sorry|actually|never|never ?mind|also|on the (?:intro|verse|pre ?chorus|chorus|hook|bridge|outro|break|interlude))\b/;
const POLITE_ONLY = /^(?:ok|okay|hey|alright|all right|right|so|now|please|just|thanks|thank you|cool|great|good|yeah)(?: (?:ok|okay|now|please|then|thanks|thank you))*$/;

function plainWords(message) {
  return String(message || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(LEADING, '')
    .replace(TRAILING, '')
    .trim();
}

/** True when the message is one of the instant commands and nothing more. */
function isInstantCommand(message, intent) {
  if (!FAST_PATH_INTENTS.has(intent)) return false;
  // "Mute the bass, please" is one command; "mute the adlibs / arm the lead" is two.
  const parts = String(message || '').split(/[.,;:!?/&+|\n\u2013\u2014]+/).map(plainWords)
    .filter((part) => part && !POLITE_ONLY.test(part));
  if (intent === 'transport_stop' && parts.length > 1) return parts.every((part) => WHOLE.transport_stop.test(part));
  if (parts.length !== 1) return false;
  const [words] = parts;
  if (TRACK_INTENTS.has(intent)) return TRACK_VERB.test(words) && !MORE_THAN_ONE_THING.test(words);
  return Boolean(WHOLE[intent]) && WHOLE[intent].test(words);
}

module.exports = { FAST_PATH_INTENTS, isInstantCommand };
