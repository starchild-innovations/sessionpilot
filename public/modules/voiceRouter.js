window.SessionPilot = window.SessionPilot || {};

window.SessionPilot.VoiceRouter = (() => {
  const State = () => window.SessionPilot.State;
  const API = () => window.SessionPilot.API;
  const PendingActions = () => window.SessionPilot.PendingActions;

  const FILLER_PHRASES = new Set([
    'uh',
    'um',
    'hmm',
    'mm',
    'mhm',
    'okay',
    'ok',
    'thanks',
    'thank you'
  ]);

  function normalizeText(text) {
    return (text || '')
      .toLowerCase()
      .replace(/[^\w\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isConfirmationPhrase(text) {
    return /^(yes|yeah|yep|confirm|do it|go ahead|run it|execute|okay do it|proceed|sounds good)$/.test(text);
  }

  function isCancelPhrase(text) {
    return /^(no|nope|cancel|stop|never mind|dismiss|skip it|abort|don t do that|do not do that)$/.test(text);
  }

  // Typed answers can be shorter than spoken ones: "ok" from the microphone may be
  // anybody in the room, but "ok" typed under a proposal is an answer to it.
  function isTypedConfirmation(text) {
    return /^(y|ok|okay|k|sure|yup|apply|apply it|go for it|do that|do this|run|run the plan|confirm it|confirm plan|confirm the plan|execute all|execute it|looks good|that s right|correct)$/.test(text);
  }

  function isTypedCancel(text) {
    return /^(n|nah|no thanks|cancel it|cancel that|cancel plan|cancel the plan|dismiss it|forget it|nevermind|don t|scrap that|no don t|no cancel)$/.test(text);
  }

  function interpretPendingReply(transcript, options = {}) {
    const normalized = normalizeText(transcript);
    if (!normalized) return 'none';
    if (isCancelPhrase(normalized)) return 'cancel';
    if (isConfirmationPhrase(normalized)) return 'confirm';
    if (options.typed) {
      if (isTypedCancel(normalized)) return 'cancel';
      // "yes please", "yes thanks". ("Thanks" or "ok thanks" alone is not a yes.)
      if (/^(?:yes|yeah|yep|yup|sure) (?:please|thanks|thank you)$/.test(normalized)) return 'confirm';
      // "ok, do it", "yes run it please"
      const rest = normalized.replace(/^(?:yes|yeah|yep|yup|ok|okay|sure)\s+/, '').replace(/\s+please$/, '');
      if (isConfirmationPhrase(rest) || isTypedConfirmation(rest)) return 'confirm';
    }
    return 'none';
  }

  function isNoiseTranscript(transcript) {
    const normalized = normalizeText(transcript);
    if (!normalized) return true;
    if (FILLER_PHRASES.has(normalized)) return true;
    if (normalized.length <= 2) return true;
    return false;
  }

  function getTracks() {
    return State().get('tracks') || [];
  }

  // Set when a lookup came down to the selected track: in a chain "it" is the track of
  // the step before, which the server works out (see route()).
  let usedSelection = false;
  function getSelectedTrack() {
    usedSelection = true;
    return State().get('selectedTrack');
  }

  // Whether a command turns mute, solo, record arm or monitoring on or off: the same
  // rules as server/services/switchWords.js, so typed and spoken agree.
  const SWITCH_WORDS = {
    mute: 'mut(?:e|ed|ing)',
    solo: 'solo(?:ed|ing|d)?',
    arm: '(?:rec(?:ord)? ?)?(?:arm(?:ed|ing)?|enabled?)',
    monitor: '(?:input )?monitor(?:ed|ing)?'
  };
  function switchWanted(message, kind) {
    const text = String(message || '').toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const word = SWITCH_WORDS[kind];
    const has = (pattern) => new RegExp(pattern).test(text);

    // "turn off monitoring on the lead vocal": the "on" there belongs to the track.
    if (kind === 'monitor') return has('\\b(?:off|disable|stop|no longer|unmonitor)\\b') ? 'off' : 'on';

    const name = '(?:(?!and\\b|then\\b|but\\b)\\w+ ){0,4}';
    const off = has(`\\boff (?:of )?(?:the )?${word}\\b`)
      || has(`\\b${word} (?:\\w+ )?off\\b`)
      || has(`\\b(?:turn|switch|take|shut) (?:\\w+ )*?${word} (?:\\w+ )*?off\\b`)
      || has(`\\b(?:turn|switch|shut) off ${name}${word}\\b`)
      || has(`\\bstop (?:the )?${word}\\b`)
      || has(`\\b(?:disable|remove|cancel|lift|get rid of|no longer|not be) ${name}${word}\\b`);
    const undone = has(`\\b(?:un|dis) ?${word}\\b`);
    const stillOn = has(`\\b(?:turn|switch) on (?:the )?${word}\\b`)
      || has(`\\b(?:turn|switch) (?:the )?${word} (?:back )?on\\b`)
      || (undone && new RegExp(`\\b${kind}\\b`).test(text.replace(new RegExp(`\\b(?:un|dis) ?${word}\\b`, 'g'), ' ')));

    if ((off || undone) && stillOn) return 'both';
    return off || undone ? 'off' : 'on';
  }

  // What is left of "take the bass off mute" once the switch is read: "the bass".
  function switchTarget(text, kind) {
    const said = String(text || '');
    if (switchWanted(said, kind) === 'on' && !/\b(?:turn|switch|enable|on)\b/i.test(said)) {
      return said.replace(new RegExp(`\\b${SWITCH_WORDS[kind]}\\b`, 'i'), ' ').replace(/\s+/g, ' ').trim();
    }
    return said
      .replace(new RegExp(`\\b(?:un-?|dis)?${SWITCH_WORDS[kind].replace(/ /g, '[ -]')}\\b`, 'gi'), ' ')
      .replace(/\b(?:turn|switch|shut|take|stop|disable|enable|remove|cancel|lift|get\s+rid\s+of|no\s+longer|off|from|back|input|on|for|of)\b/gi, ' ')
      .replace(/\b(?:the|my)\s+(?=(?:the|my)\b|$)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // A step names its track by id and by the name it had, so the server can tell when
  // that id belongs to another track by now (a REAPER id is only a position).
  function pin(track, args = {}) {
    const name = track.name || '';
    const unique = Boolean(name) && getTracks().filter((tr) => (tr.name || '') === name).length === 1;
    return { trackId: track.id, ...args, expect: { trackName: name, ...(unique ? { unique: true } : {}) } };
  }

  function buildTrackAliases(track) {
    const name = normalizeText(track.name || '');
    const aliases = new Set([name]);

    if (!name) {
      return aliases;
    }

    aliases.add(name.replace(/\btrack\b/g, '').replace(/\s+/g, ' ').trim());

    if (name.includes('lead') && (name.includes('vocal') || name.includes('vox'))) {
      ['lead', 'lead vocal', 'main vocal', 'main vox', 'lead vox'].forEach((alias) => aliases.add(alias));
    }

    if (name.includes('double') || name.includes('dub')) {
      const isLeft = /\b(l|left)\b/.test(name);
      const isRight = /\b(r|right)\b/.test(name);
      if (isLeft) {
        ['double left', 'left double', 'double l', 'left dub', 'dub left'].forEach((alias) => aliases.add(alias));
      }
      if (isRight) {
        ['double right', 'right double', 'double r', 'right dub', 'dub right'].forEach((alias) => aliases.add(alias));
      }
      if (!isLeft && !isRight) {
        ['double', 'dub'].forEach((alias) => aliases.add(alias));
      }
    }

    if (name.includes('adlib') || name.includes('ad lib')) {
      ['adlib', 'adlibs', 'ad lib', 'ad libs'].forEach((alias) => aliases.add(alias));
    }

    if (name.includes('cue mix')) {
      ['cue mix', 'headphone mix', 'headphones'].forEach((alias) => aliases.add(alias));
    }

    if (name.includes('vocal bus') || name === 'vocals') {
      ['vocal bus', 'vox bus', 'vocals'].forEach((alias) => aliases.add(alias));
    }

    return new Set(Array.from(aliases).filter(Boolean));
  }

  function scoreTrackMatch(track, target) {
    const normalizedTarget = normalizeText(target)
      .replace(/\b(track|the|for|on|to|please)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!normalizedTarget) return 0;

    const aliases = buildTrackAliases(track);
    let bestScore = 0;

    aliases.forEach((alias) => {
      if (!alias) return;
      if (alias === normalizedTarget) {
        bestScore = Math.max(bestScore, 100);
      } else if (normalizedTarget.includes(alias) && alias.length > 3) {
        bestScore = Math.max(bestScore, 80 + alias.length / 100);
      } else if (alias.includes(normalizedTarget) && normalizedTarget.length > 3) {
        bestScore = Math.max(bestScore, 70 + normalizedTarget.length / 100);
      } else {
        const targetWords = normalizedTarget.split(' ');
        const aliasWords = alias.split(' ');
        const shared = targetWords.filter((word) => aliasWords.includes(word));
        if (shared.length > 0) {
          bestScore = Math.max(bestScore, shared.length * 20);
        }
      }
    });

    return bestScore;
  }

  // "track two": speech recognition often writes numbers as words. Number
  // words count only right after "track(s)" ("track one more time" excepted).
  // Sound-alikes (to, too, for, won, ate) count only in a bare command such as
  // "pan track to left" or "mute track to", never after a track name ("mute
  // the drums track too") or before an amount ("pan the bass track to 30% left").
  const TRACK_NUMBER_WORDS = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
    eighteen: 18, nineteen: 19, twenty: 20
  };
  const HOMOPHONE_NUMBERS = { to: 2, too: 2, for: 4, won: 1, ate: 8 };
  const NUMBER_WORD_ALT = Object.keys(TRACK_NUMBER_WORDS).join('|');
  const TRACK_NUMBER_WORD_RE = new RegExp(`\\b(tracks?)\\s+(${NUMBER_WORD_ALT})\\b(?!\\s+(?:more|of|times?|thing)\\b)`, 'gi');
  const SECOND_NUMBER_WORD_RE = new RegExp(`\\b((?:tracks?\\s+\\d+(?:\\s*,|\\s+(?:and|or|to|through|thru))|tracks\\s+\\d+)\\s+(?:track\\s+)?)(${NUMBER_WORD_ALT})\\b`, 'gi');
  const BARE_TRACK_COMMAND_RE = /^(\s*(?:please\s+)?(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm|select|focus|highlight|pan|turn(?:\s+(?:up|down))?|bring(?:\s+(?:up|down))?)\s+(?:(?:up|down)\s+)?track\s+)(to|too|for|won|ate)((?:\s+(?:hard|all|the|way|left|right|center|centre|up|down|louder|quieter|please|now))*\s*[.!?]*\s*)$/i;
  function spokenTrackNumbers(text) {
    let s = String(text || '');
    const bare = s.match(BARE_TRACK_COMMAND_RE);
    if (bare) s = bare[1] + HOMOPHONE_NUMBERS[bare[2].toLowerCase()] + bare[3];
    // "mute 3", "solo 2": a bare number after a track command is a track number.
    // "mute 2 and 3", "solo two through four", "mute 2-4": several tracks, written
    // as "tracks 2 and 3" so the one-at-a-time check sees them.
    s = s.replace(new RegExp(`^(\\s*(?:please\\s+)?(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm|select)\\s+)(\\d+|${NUMBER_WORD_ALT})(?:\\s*(?:,|&|\\+|-|–)\\s*|\\s+(?:and|or|to|through|thru)\\s+|\\s+)(\\d+|${NUMBER_WORD_ALT})(\\s*[.!?]*\\s*)$`, 'i'),
      (all, pre, a, b, post) => `${pre}tracks ${/^\d+$/.test(a) ? a : TRACK_NUMBER_WORDS[a.toLowerCase()]} and ${/^\d+$/.test(b) ? b : TRACK_NUMBER_WORDS[b.toLowerCase()]}${post}`);
    s = s.replace(new RegExp(`^(\\s*(?:please\\s+)?(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm|select)\\s+)(\\d+|${NUMBER_WORD_ALT})(\\s*[.!?]*\\s*)$`, 'i'),
      (all, pre, num, post) => `${pre}track ${/^\d+$/.test(num) ? num : TRACK_NUMBER_WORDS[num.toLowerCase()]}${post}`);
    s = s.replace(/\b(tracks?)\s+twenty[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/gi,
      (all, word, unit) => `${word} ${20 + TRACK_NUMBER_WORDS[unit.toLowerCase()]}`);
    s = s.replace(TRACK_NUMBER_WORD_RE, (all, word, num) => `${word} ${TRACK_NUMBER_WORDS[num.toLowerCase()]}`);
    s = s.replace(SECOND_NUMBER_WORD_RE, (all, pre, num) => pre + TRACK_NUMBER_WORDS[num.toLowerCase()]);
    return s;
  }

  // "track 3": REAPER's track number (indexes are 0-based). Undefined when no
  // number was said, null when there is no such track.
  function trackByNumber(text) {
    const m = normalizeText(ordinalTracks(spokenTrackNumbers(text))).match(/\btracks? (\d+)\b/);
    if (!m) return undefined;
    const tracks = getTracks();
    if (tracks.some((tr) => normalizeText(tr.name) === `track ${m[1]}`)) return undefined; // a track named "Track 3"
    return tracks.find((tr) => tr.index === parseInt(m[1], 10) - 1) || null;
  }

  // "the second track", "2nd track": track numbers too.
  const ORDINAL_TRACKS = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
    '1st': 1, '2nd': 2, '3rd': 3, '4th': 4, '5th': 5, '6th': 6, '7th': 7, '8th': 8, '9th': 9, '10th': 10 };
  function ordinalTracks(text) {
    return String(text || '').replace(/\b(?:the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|1st|2nd|3rd|[4-9]th|10th)\s+track\b/gi,
      (all, o) => `track ${ORDINAL_TRACKS[o.toLowerCase()]}`);
  }

  // Words that are part of a command, not a track's name. What is left after
  // removing them ("mute kick" -> "kick") is a name the user said.
  const COMMAND_WORDS = new Set(('mute unmute solo unsolo arm disarm select focus highlight pan turn bring set make rename record recording ' +
    'enable disable monitor monitoring volume level levels fader gain up down left right center centre middle hard all way louder ' +
    'quieter softer to by at percent db decibel decibels it its this that these those please now just can could would will you i me ' +
    'we us want need go quiet loud boost cut lower raise drop push pull dip tame trim attenuate bit little lot more less some ' +
    'slightly again back off on and or the a an my our of in for with so is are too track tracks minus plus also then really very ' +
    'quick quickly real okay ok hey yeah while when during until notch touch tad smidge hair same thing one nudge move shift').split(' '));
  function leftoverNameWords(text) {
    return ordinalTracks(spokenTrackNumbers(text)).toLowerCase()
      .replace(/\btracks? \d+\b/g, ' ')
      .replace(/[^a-z\s']+/g, ' ')
      .split(/\s+/)
      .map((w) => w.replace(/'s$|'/g, ''))
      .filter((w) => w && !COMMAND_WORDS.has(w) && !NOT_TRACK_NAMES.has(w));
  }

  function isMultiTrack(text) {
    const mapped = spokenTrackNumbers(text);
    // speech drops "&" and "+", leaving "tracks 3 4"
    return /\b(?:tracks? \d+ (?:and|or) (?:track )?\d+|tracks \d+ (?:to|through|thru)? ?\d+)\b/.test(normalizeText(mapped))
      || /\btracks?\s+\d+\s*(?:,|&|\+|-|–)\s*(?:track\s+)?\d+(?![\d.])(?!\s*(?:db|decibels?|%|percent))/i.test(mapped)
      || /\b(?:all\s+(?:the\s+)?tracks|every\s+track)\b|\b(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm)\s+(?:(?:everything|all)\s+(?:else|except|but)|all\s+the\s+others)\b|^\s*(?:please\s+)?(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm|turn|bring|make|pan|select)\s+(?:(?:up|down)\s+)?(?:all|everything)\b/i.test(String(text || ''));
  }

  // Why the last lookup found no single track, in words for the reply.
  let lastProblem = null;
  const ONE_AT_A_TIME = 'I change one track at a time. Which track first?';

  // Pick between a spoken number and the names scored for the same request.
  function pickTrack(scored, byNumber, numberSaid, plural = false) {
    if (byNumber) {
      // "turn up track 6 to match the lead vocal": a different name too, so ask.
      if (!scored.length || scored.some((e) => e.track.id === byNumber.id)) return byNumber;
      lastProblem = `Track ${numberSaid} is "${byNumber.name}", but you also said "${scored[0].track.name}". Which one should I change?`;
      return null;
    }
    if (scored.length > 1 && scored[0].score === scored[1].score) {
      const sel = getSelectedTrack();
      // a plural ("the vocals") means several, so ask instead of taking the selected one
      const tiedSelected = !plural && sel && scored.find((e) => e.score === scored[0].score && e.track.id === sel.id);
      if (tiedSelected) return tiedSelected.track;
      const names = scored.filter((e) => e.score === scored[0].score).map((e) => e.track.name);
      lastProblem = `Which track do you mean: ${names.map((n) => `"${n}"`).join(' or ')}?`;
      return null;
    }
    return scored.length ? scored[0].track : undefined;
  }

  function numberSaid(text) {
    const m = normalizeText(spokenTrackNumbers(text)).match(/\btracks? (\d+)\b/);
    return m ? m[1] : null;
  }

  // The second track named in "the bass not the drums", once the words for the first are
  // set aside; null when there is none. The server has the same check (otherNamedTrack).
  function otherNamedTrack(words, first) {
    const said = normalizeText(words).split(' ').filter(Boolean);
    const same = (word, wanted) => word === wanted || (word.length > 3 && /s$/.test(word) && word.slice(0, -1) === wanted);
    const used = new Array(said.length).fill(false);
    const find = (alias) => {
      const parts = alias.split(' ');
      for (let i = 0; i + parts.length <= said.length; i += 1) {
        if (parts.every((part, j) => !used[i + j] && same(said[i + j], part))) return { at: i, length: parts.length };
      }
      return null;
    };
    const GENERIC = /^(?:track|tracks|audio|midi|channel|input|group|folder|the|this|that)$/;
    const namesOf = (track) => {
      const name = normalizeText(track.name);
      if (/^track \d+$/.test(name)) return [name];
      const single = name.split(' ').filter((w) => w.length > 3 && !GENERIC.test(w));
      return [...new Set([...buildTrackAliases(track), name.replace(/\s+bus$/, ''), ...single])]
        .filter((alias) => alias.length > 2 && !GENERIC.test(alias))
        .sort((a, b) => b.length - a.length);
    };
    const own = new Set(normalizeText(first.name).split(' '));
    namesOf(first).forEach((alias) => {
      for (let hit = find(alias); hit; hit = find(alias)) used.fill(true, hit.at, hit.at + hit.length);
    });
    for (const track of getTracks()) {
      if (track.id === first.id) continue;
      for (const alias of namesOf(track)) {
        if (alias.split(' ').every((part) => own.has(part) || COMMAND_WORDS.has(part))) continue;
        const hit = find(alias);
        if (hit && !(alias === 'lead' && used[hit.at + 1])) return track;
      }
    }
    return null;
  }

  function twoTracks(first, second) {
    return `You named "${first.name}" and "${second.name}". I change one track at a time, so nothing was changed. Which one first?`;
  }

  // "solo bass and drums": two different tracks named.
  function namesSeveralTracks(words) {
    const parts = String(words || '').split(/\s+(?:and|plus)\s+/).filter(Boolean);
    if (parts.length < 2) return false;
    const tops = parts.map((part) => getTracks()
      .map((track) => ({ track, score: scoreTrackMatch(track, part) }))
      .filter((e) => e.score > 0)
      .sort((a, b) => b.score - a.score)[0]).filter(Boolean);
    return new Set(tops.map((e) => e.track.id)).size > 1;
  }

  function resolveTrackReference(targetPhrase) {
    lastProblem = null;
    const normalizedTarget = normalizeText(spokenTrackNumbers(targetPhrase));
    if (isMultiTrack(targetPhrase)) { lastProblem = ONE_AT_A_TIME; return null; }
    const byNumber = trackByNumber(targetPhrase);
    if (byNumber === null) { lastProblem = `There is no track ${numberSaid(targetPhrase)}.`; return null; }

    const bareTarget = normalizedTarget.replace(/\b(the|please|now|just|again|for me)\b/g, ' ').replace(/\s+/g, ' ').trim();
    // "arm track", "mute the track": no track is named, so it is the selected one,
    // as it is when typed.
    if (!bareTarget || bareTarget === 'track') return getSelectedTrack() || null;
    if (/^(selected|current|this|that|it)( track| one)?$/.test(bareTarget)) {
      return getSelectedTrack() || null;
    }

    // Score names on the words other than "track N"; plurals also match ("the guitars").
    const nameWords = normalizedTarget.replace(/\btracks? \d+\b/g, ' ').replace(/\s+/g, ' ').trim();
    const singularWords = nameWords.split(' ').map((w) => (w.length > 3 && /s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w)).join(' ');
    if (namesSeveralTracks(nameWords)) { lastProblem = ONE_AT_A_TIME; return null; }
    const scored = nameWords
      ? getTracks()
        .map((track) => ({ track, score: Math.max(scoreTrackMatch(track, nameWords), scoreTrackMatch(track, singularWords)) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
      : [];
    const second = scored.length && !byNumber ? otherNamedTrack(nameWords, scored[0].track) : null;
    if (second) { lastProblem = twoTracks(scored[0].track, second); return null; }
    const picked = pickTrack(scored, byNumber, numberSaid(targetPhrase), singularWords !== nameWords);
    if (picked !== undefined) return picked;
    const left = leftoverNameWords(targetPhrase);
    if (left.length) {
      lastProblem = left.some((w) => /^(headphones?|cue)$/.test(w))
        ? 'There is no headphone cue mix track yet. Say "set up a headphone mix" to create one.'
        : `I don't see a track called "${left.join(' ')}". Say a track's name or number.`;
    }
    return null;
  }

  // "pan the bass left" / "bass volume up": the named track, else the selected one.
  function namedTrackOrSelected(text) {
    lastProblem = null;
    if (isMultiTrack(text)) { lastProblem = ONE_AT_A_TIME; return null; }
    const byNumber = trackByNumber(text);
    if (byNumber === null) { lastProblem = `There is no track ${numberSaid(text)}.`; return null; }
    const phrase = normalizeText(spokenTrackNumbers(text))
      .replace(/\btracks? \d+\b/g, ' ')
      .replace(/\b(pan|nudge|move|shift|left|right|center|centre|middle|volume|fader|turn|set|make|it|up|down|louder|quieter|softer|to|by|percent|hard|all|the|way|tracks?)\b/g, ' ')
      .replace(/[0-9%]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!phrase) return byNumber || getSelectedTrack();
    if (/^(this|that|current|selected|it)$/.test(phrase)) return byNumber || getSelectedTrack();
    if (namesSeveralTracks(phrase)) { lastProblem = ONE_AT_A_TIME; return null; }
    const singular = phrase.split(' ').map((w) => (w.length > 3 && /s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w)).join(' ');
    const scored = getTracks()
      .map((track) => ({ track, score: Math.max(scoreTrackMatch(track, phrase), scoreTrackMatch(track, singular)) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    const second = scored.length && !byNumber ? otherNamedTrack(text, scored[0].track) : null;
    if (second) { lastProblem = twoTracks(scored[0].track, second); return null; }
    const picked = pickTrack(scored, byNumber, numberSaid(text), singular !== phrase);
    if (picked !== undefined) return picked;
    // "turn up kick" with no Kick track: say so, never use the selected track.
    const left = leftoverNameWords(text);
    if (left.length) {
      lastProblem = left.some((w) => /^(headphones?|cue)$/.test(w))
        ? 'There is no headphone cue mix track yet. Say "set up a headphone mix" to create one.'
        : `I don't see a track called "${left.join(' ')}". Say a track's name or number.`;
      return null;
    }
    const group = notOneTrack(text);
    if (group) {
      lastProblem = `"${group}" isn't a track, so nothing was changed. Name the track you mean, or select one and say "this track".`;
      return null;
    }
    return getSelectedTrack(); // no track named
  }

  // "make the chorus louder", "turn the mix down": a part of the song or a group, not a
  // track, so it must not turn into the selected track (the same rule as typed chat).
  const NOT_ONE_TRACK = 'chorus|verse|bridge|hook|intro|outro|song|session|project|takes?|region|loop|bars?|beat|rest|others?|mix|output|top|bottom|end|start|beginning|whole|overall';
  const PLACE_PHRASE_RE = new RegExp(`\\b(?:in|at|on|for|from|to|during|until|till|before|after|through|of)\\s+(?:the\\s+|this\\s+|that\\s+|my\\s+|last\\s+|next\\s+|whole\\s+)*(?:${NOT_ONE_TRACK})\\b`, 'gi');
  function notOneTrack(text) {
    const said = String(text || '').toLowerCase().replace(PLACE_PHRASE_RE, ' ');
    const word = said.match(new RegExp(`\\b(?:${NOT_ONE_TRACK})\\b`));
    if (!word || /\b(?:it|track|(?:this|that|same) (?:one|thing))\b/.test(said)) return null;
    return /^(?:whole|overall)$/.test(word[0]) ? 'the whole mix' : word[0];
  }

  // "turn the click up" with no Click track: the word named, or null.
  const NOT_TRACK_NAMES = new Set('volume fader faders level levels gain mix pan panning track tracks way selected current same whole overall sound signal output input one thing top bottom end start beginning chorus verse bridge hook intro outro song session project take takes region loop bar bars beat left right middle center centre rest other others bit little lot'.split(' '));
  function unknownTrackName(text) {
    const re = /\b(?:the|my)\s+([a-z][a-z0-9'-]*)/g;
    let m;
    while ((m = re.exec(normalizeText(text))) !== null) {
      if (!NOT_TRACK_NAMES.has(m[1])) return m[1];
    }
    return null;
  }

  function noTrackReply(text) {
    if (lastProblem) return lastProblem;
    const word = unknownTrackName(text);
    return word
      ? `I don't see a track called "${word}". Say a track's name, or select one and say "this track".`
      : 'Which track? Name it or select it first, then try again.';
  }

  function makePendingAction(actionType, args, label, requiresConfirmation = false) {
    return {
      actions: [{
        type: actionType,
        args,
        label,
        requiresConfirmation
      }],
      context: {
        actionType,
        args
      },
      requiresConfirmation
    };
  }

  async function previewWorkflow(workflow, args = {}, fallbackLabel = workflow) {
    const preview = await API().previewAction(workflow, args);
    if (!preview.ok) {
      return {
        kind: 'fallback'
      };
    }

    const proposedActions = preview.proposedActions || (preview.data && preview.data.proposedActions) || [];
    const context = preview.context || (preview.data && preview.data.context) || {};
    const requiresConfirmation = preview.requiresConfirmation != null
      ? preview.requiresConfirmation
      : (preview.data && preview.data.requiresConfirmation);
    const summary = preview.message || (preview.data && preview.data.summary) || fallbackLabel;

    // "Your tracks are already organized": say so; there is nothing to run or confirm.
    if (proposedActions.length === 0 && (preview.nothingToDo || (preview.data && preview.data.nothingToDo))) {
      return { kind: 'handled', reply: summary };
    }

    // A check has run by now: its reply is what it found. What it offers waits for a yes,
    // and runs as the action it names, not as the check again.
    if (preview.report || (preview.data && preview.data.report)) {
      if (proposedActions.length === 0) return { kind: 'handled', reply: summary };
      return { kind: 'pending', pending: { actions: proposedActions, context: {}, requiresConfirmation: true }, reply: summary };
    }

    return {
      kind: requiresConfirmation ? 'pending' : 'execute',
      pending: {
        actions: proposedActions,
        context: {
          ...context,
          workflow,
          args
        },
        requiresConfirmation: !!requiresConfirmation
      },
      reply: summary
    };
  }

  function extractMarkerName(text) {
    const quoted = text.match(/(?:marker|bookmark|note)(?: called| named)?\s+["'](.+?)["']/i);
    if (quoted) return quoted[1];

    const raw = text.match(/(?:drop|add|insert|place)(?: a)? (?:marker|bookmark)(?: called| named)?\s+(.+)$/i);
    if (raw) return raw[1].trim();

    return 'Marker';
  }

  // A sentence that opens by asking for a marker is about that marker, whatever words
  // its name holds: "add marker guitar solo" names a marker, it does not solo the guitar.
  // Only the opening words decide ("solo the guitar" is untouched). Same rule as
  // markerLead in server/services/aiOrchestrator.js; `text` is normalizeText() output.
  const MARKER_LEAD_IN = '^(?:(?:ok|okay|so|hey|and|now|alright|well|um+|uh+) )*(?:please )?(?:(?:can|could|would|will) you (?:please )?)?(?:just )?';
  // "set" and "make" add a marker only with "a"/"new": "make marker 2 red" is an edit.
  const MARKER_MAKE = '(?:(?:add|drop|place|put|insert|create) (?:me )?(?:(?:a|an|another|one more) )?(?:new )?|(?:set|make) (?:me )?(?:(?:a|an|another|one more) (?:new )?|new ))';
  const MARKER_SECTIONS = 'intro|verse|pre[- ]?chorus|chorus|hook|bridge|outro|break|solo|interlude';
  // "verse two" is "verse 2"; "the verse one more time" is not verse 1. The same rule as
  // server/services/sectionWords.js.
  const SECTION_NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const SECTION_NUMBER = `\\d{1,2}|${Object.keys(SECTION_NUMBERS).join('|')}`;
  const sectionName = (section, number) => (number ? `${section} ${SECTION_NUMBERS[number] || number}` : section);
  // "Punch in on the chorus": the server knows where the marked sections are.
  const NAMES_A_SECTION_RE = new RegExp(`\\b(?:${MARKER_SECTIONS})\\b`);
  // A place to start from ("play from the chorus", "hit record at bar 9"): the server reads
  // it and moves the cursor first.
  const FROM_A_PLACE_RE = new RegExp(`\\b(?:from|at)\\b|\\bbars?\\b|\\bplay(?:back| back)? (?:on )?(?:the )?(?:${MARKER_SECTIONS})\\b`);
  // "Mute the bass for the chorus": one part of the song. The server says that can't be done.
  const ONE_PART_RE = new RegExp(`\\b(?:for|in|on|during|through|throughout|over|until|till) (?:(?:the|this|that) )?(?:\\w+ )?(?:${MARKER_SECTIONS.replace('|solo', '')})\\b|\\b(?:for|in|during|from|at|until|till) bars? ?\\d+`);
  // "add a marker track" is about a track, not a marker.
  const MARKER_INSERT_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:${MARKER_MAKE}(?:marker|bookmark)\\b(?! tracks?\\b)|marker (?:here )?(?:called|named) )`);
  // A change to a marker that exists ("delete marker 3", "move marker 2 to bar 40", "clear all
  // markers"): nothing this page or the server can do yet, and never a new marker. Same rule
  // as MARKER_EDIT_RE in server/services/aiOrchestrator.js.
  const MARKER_EDIT_RE = new RegExp(
    '\\b(?:(?:delete|remove|clear|erase|get rid of|move|shift|drag|nudge|slide|rename|relabel|recolou?r|colou?r|edit|change|update) (?!to\\b)' +
    '|(?:set|make) (?!(?:me )?(?:a|an|another|one more|new)\\b))' +
    "(?:(?:the|this|that|my|these|those|all(?: (?:of )?the)?|every|each) )?(?:[\\w'-]+ ){0,2}?markers?\\b(?! tracks?\\b)");
  const MARKER_EDIT_REPLY = "I can add a marker or go to one, but I can't move, rename, recolour or delete markers yet. Please do that in REAPER for now.";
  // Any other sentence asks for a new marker only with an adding word near "marker"
  // ("let's drop a marker here", "i want a marker here", "new marker", "marker here").
  const MARKER_ADD_ANYWHERE_RE = /\b(?:add|drop|place|put|insert|create|want|need|new)\b(?: [\w'-]+){0,2}? (?:marker|bookmark)\b(?! tracks?\b)|^(?:a )?(?:new )?marker(?: here)?$|\bmarker (?:here|(?:at|on) bar ?\d+)\b/;
  const MARKER_BOOKMARK_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}bookmark\\b`);
  const MARKER_GOTO_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:go|jump) ?to ?marker \\S`);
  const MARKER_SECTION_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:go|jump) ?to ?(?:the )?(?:${MARKER_SECTIONS})(?: (?:${SECTION_NUMBER}))?$`);
  // "mark this as …", "add a note …": a session note, which the server writes.
  const MARKER_NOTE_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:mark (?:this|that|it|here)\\b|add (?:a |another )?note\\b)`);
  // "add a region called …", "rename marker 2 to …": nothing this page can do, and not a track command.
  const MARKER_OTHER_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:${MARKER_MAKE}region\\b|(?:rename|name|call) (?:(?:the|this|that|my|a) )?(?:last |next )?(?:marker|region)\\b(?! tracks?\\b))`);
  function markerLead(text) {
    if (MARKER_INSERT_LEAD_RE.test(text)) return 'insert';
    if (MARKER_EDIT_RE.test(text)) return 'edit';
    if (MARKER_BOOKMARK_LEAD_RE.test(text)) return 'bookmark';
    if (MARKER_GOTO_LEAD_RE.test(text)) return 'goto';
    if (MARKER_SECTION_LEAD_RE.test(text)) return 'section';
    if (MARKER_NOTE_LEAD_RE.test(text) || MARKER_OTHER_LEAD_RE.test(text)) return 'server';
    return null;
  }

  // The name and bar of a marker request, read the way the server reads a typed one:
  // "at bar 12" says where, "here" is not part of the name, and everything after
  // "marker (called)" is the name.
  function markerRequest(transcript) {
    const out = {};
    const said = String(transcript || '').trim().replace(/[.!?]+$/, '');
    const barMatch = said.match(/\b(?:at|on|to)\s+bar\s*(\d+)\b/i);
    if (barMatch && parseInt(barMatch[1], 10) >= 1) out.bar = parseInt(barMatch[1], 10);
    const rest = said.replace(/\s*\b(?:at|on|to)\s+bar\s*\d+\b/i, '').replace(/\s*\b(?:here|at\s+the\s+cursor)\b/i, '').trim();
    const quoted = rest.match(/(?:marker|bookmark)\s*(?:called|named|:)?\s*["'](.+?)["']/i);
    const label = quoted || rest.match(/(?:marker|bookmark)\s+(?:called\s+|named\s+)?(.+)/i);
    out.name = label && label[1].trim() ? label[1].trim() : 'Marker';
    return out;
  }

  function extractTrackNameForCreate(text) {
    const quoted = text.match(/\btrack(?: called| named)?\s+["'](.+?)["']/i);
    if (quoted) return quoted[1];

    // "a new audio track called Harmony", "another track called Shaker"
    const called = text.match(/\btrack (?:called|named)\s+(.+?)[\s.!?]*$/i);
    if (called) return called[1].trim();

    // "create track Harmony". "create a track for the bass" describes the track; it
    // doesn't name it (the same rule as typed chat).
    const raw = text.match(/(?:create|add|new)(?: an?| another| one more)?(?: (?:new|empty|blank|audio|mono|stereo))* track\s+(?!(?:for|to|with|and|here|please|now|under|below|above|before|after|in|on|at|from|then|that|so)\b)(.+?)[\s.!?]*$/i);
    if (raw) return raw[1].replace(/\s+(?:please|now|for me)$/i, '').trim() || 'New Track';

    return 'New Track';
  }

  function extractRename(text) {
    const m = spokenTrackNumbers(String(text || '')).trim().match(/^(?:please\s+)?rename\s+(.*)$/i);
    if (!m) return null;
    const rest = m[1].trim();
    const quoted = rest.match(/^(.*?)\s*(?:\b(?:to|as|into)\s*)?["“'](.+?)["”']\s*$/i);
    if (quoted) return { target: quoted[1].trim(), name: quoted[2].trim() };
    const numbered = rest.match(/^(?:the\s+)?(tracks?\s+\d+)\s+(?:(?:to|as|into)\s+)?(.+)$/i);
    if (numbered) {
      const nm = numbered[2].trim();
      return { target: numbered[1], name: /^(?:to|as|into)$/i.test(nm) ? '' : nm }; // "rename track 2 to": no name yet
    }
    const worded = rest.match(/^(.*?)\s+(?:to|as|into)\s+(.+)$/i);
    if (worded) return { target: worded[1].trim(), name: worded[2].trim() };
    return { target: rest, name: '' };
  }

  function extractBarRange(text) {
    const range = text.match(/bars?\s*(\d+)\s*(?:to|-|through)\s*(\d+)/i);
    if (range) {
      let startBar = parseInt(range[1], 10);
      let endBar = parseInt(range[2], 10);
      if (startBar < 1) startBar = 1;
      if (endBar < 1) endBar = 1;
      if (startBar > endBar) { const tmp = startBar; startBar = endBar; endBar = tmp; }
      return { startBar, endBar };
    }

    return null;
  }

  async function routeTrackControl(text, actionConfig) {
    // "mute all", "solo tracks 1-3": checked on the whole command, verb included
    if (isMultiTrack(text)) return { kind: 'handled', reply: ONE_AT_A_TIME };
    const mapped = normalizeText(spokenTrackNumbers(text));
    const target = actionConfig.targetExtractor
      ? actionConfig.targetExtractor(mapped)
      : mapped.replace(actionConfig.pattern, '').trim();
    const resolvedTrack = resolveTrackReference(target);

    if (!resolvedTrack) {
      return {
        kind: 'handled',
        reply: lastProblem || "I couldn't tell which track you meant. Say its name or number."
      };
    }

    const args = actionConfig.argsBuilder
      ? actionConfig.argsBuilder(resolvedTrack, text)
      : pin(resolvedTrack);

    return {
      kind: 'execute',
      pending: makePendingAction(
        actionConfig.actionType,
        args,
        actionConfig.labelBuilder ? actionConfig.labelBuilder(resolvedTrack, text) : `${actionConfig.actionType} ${resolvedTrack.name}`,
        false
      ),
      successMessage: actionConfig.successBuilder
        ? actionConfig.successBuilder(resolvedTrack, text)
        : `${actionConfig.actionType} complete for "${resolvedTrack.name}".`
    };
  }

  // Spoken questions ("should I hit record now?") are for advice, not commands.
  // Same question rule as the server (server/services/aiOrchestrator.js).
  const LEADING_FILLER_RE = /^(?:(?:ok(?:ay)?|so|um+|uh+|and|hey|well|alright|right|hmm+|like|now)\b[\s,.!-]*)+/i;
  const QUESTION_START_RE = /^(how|what|which|why|when|where|should|shall i|is|are|am i|have i|has|do i|do we|do you think|does|did|can i|could i|would it|would you say|will it|any reason)\b/i;
  const QUESTION_ANYWHERE_RE = /\b(do you think|would you say|should i|should we|do i need|is it (a good idea|ok|okay|worth))\b/i;
  const POLITE_COMMAND_RE = /^(can|could|would|will) you\b/i;
  function isQuestion(message) {
    const raw = String(message || '').trim();
    const text = raw.replace(LEADING_FILLER_RE, '').trim();
    if (POLITE_COMMAND_RE.test(text) && !QUESTION_ANYWHERE_RE.test(text)) return false;
    return QUESTION_START_RE.test(text) || QUESTION_ANYWHERE_RE.test(text) || /\?\s*$/.test(raw);
  }


  // Plugin commands ("remove the delay from lead vocal", "show the plugins on the solo
  // track") go to the server, which finds the plugin and asks before changing it.
  // Same words as FX_COMMAND_RE in server/services/aiOrchestrator.js.
  const FX_WORDS = 'reverb|verb|delay|echo|eq|equali[sz]er|comp|compressor|compression|limiter|de-?esser|gate|saturator|saturation|distortion|synth|rea(?:comp|xcomp|eq|delay|verb|verbate|synth|gate|limit|tune|pitch|fir)';
  const FX_THING = `(?:(?:${FX_WORDS})s?|plug-?ins?|fx|effects?)`;
  const FX_COMMAND_RE = new RegExp(
    `^\\s*(?:(?:please|can|could|would|will|you)\\s+)*(?:(?:remove|delete|get\\s+rid\\s+of|bypass|un-?bypass|disable|enable|re-?enable)\\b.*\\b${FX_THING}\\b`
    + `|take\\s+(?:the|my|all|that|this)\\b.*\\b${FX_THING}\\b.*\\boff\\b)`, 'i');
  const FX_LIST_RE = /^\s*(?:please\s+)?(?:show|list)\b.*\b(?:plug-?ins?|fx|effects?)\b/i;

  /**
   * @param {string} transcript
   * @param {Object} [options]
   * @param {Array} [options.chain] - the steps that ran before this part of a chain. A
   *   part that depends on them ("… then arm it", or a track one of them made) goes to
   *   the server, which knows what they did; this page may not have heard yet.
   */
  async function route(transcript, options = {}) {
    usedSelection = false;
    lastProblem = null;
    const routed = await routeCommand(transcript);
    const chained = Array.isArray(options.chain) && options.chain.length > 0;
    if (chained && (usedSelection || (routed.kind === 'handled' && lastProblem))) return { kind: 'fallback' };
    return routed;
  }

  async function routeCommand(transcript) {
    if (isNoiseTranscript(transcript)) {
      return { kind: 'ignore' };
    }

    if (isQuestion(transcript)) {
      return { kind: 'fallback', question: true };
    }

    if (/^\s*(?:please\s+)?(?:don'?t|dont|do\s+not|never)\b/i.test(String(transcript || ''))) {
      return { kind: 'handled', reply: "Okay, I won't change anything." };
    }

    // REAPER not connected: let the server reply (it explains) instead of running a command that will time out.
    const connection = (State() && typeof State().get === 'function' && State().get('connection')) || null;
    if (connection && connection.connected === false) {
      return { kind: 'fallback' };
    }

    if (FX_COMMAND_RE.test(transcript) || FX_LIST_RE.test(transcript)) {
      return { kind: 'fallback' };
    }

    const text = normalizeText(transcript);

    // A stated preference ("remember that I comp then tune", "my hook workflow is comp
    // then tune", "I punch in by region") is saved by the server, not run as a command.
    if (/^(?:please )?remember that\b/.test(text) ||
        /\bmy (?:hook|chorus) workflow is\b/.test(text) ||
        /\bi punch in by (?:region|track)\b/.test(text)) {
      return { kind: 'fallback' };
    }

    // Marker requests come before the track commands: the words after "marker" are a
    // name ("add marker guitar solo"), not a command for a track.
    const lead = markerLead(text);
    if (lead === 'insert') {
      const marker = markerRequest(transcript);
      const where = marker.bar ? ` at bar ${marker.bar}` : '';
      return {
        kind: 'execute',
        pending: makePendingAction('insertMarker', marker.bar ? { name: marker.name, bar: marker.bar } : { name: marker.name }, `Insert marker "${marker.name}"${where}`),
        successMessage: `Inserted marker "${marker.name}"${where}.`
      };
    }
    if (lead === 'edit') {
      return { kind: 'handled', reply: MARKER_EDIT_REPLY };
    }
    if (lead === 'bookmark') {
      const markerName = extractMarkerName(transcript);
      return {
        kind: 'execute',
        pending: makePendingAction('insertMarker', { name: markerName }, `Insert marker "${markerName}"`),
        successMessage: `Inserted marker "${markerName}".`
      };
    }
    if (lead === 'goto') {
      const name = text.match(/(?:go|jump) ?to ?marker (.+)/)[1].trim();
      return {
        kind: 'execute',
        pending: makePendingAction('goToMarker', { name }, `Go to marker "${name}"`) // the server names the place it went to
      };
    }
    if (lead === 'section') {
      const section = text.match(new RegExp(`(?:go|jump) ?to ?(?:the )?(${MARKER_SECTIONS})(?: (${SECTION_NUMBER}))?$`));
      const name = sectionName(section[1], section[2]);
      return {
        kind: 'execute',
        pending: makePendingAction('goToMarker', { name }, `Go to "${name}"`)
      };
    }
    if (lead === 'server') {
      return { kind: 'fallback' };
    }

    if (/^(select|focus|highlight)\b/.test(text)) {
      const target = normalizeText(spokenTrackNumbers(text)).replace(/^(select|focus|highlight)\b/, '').trim();
      const resolvedTrack = resolveTrackReference(target);
      if (!resolvedTrack) {
        return {
          kind: 'handled',
          reply: lastProblem || 'I could not tell which track you meant.'
        };
      }

      return {
        kind: 'execute',
        pending: makePendingAction('selectTrack', pin(resolvedTrack), `Select "${resolvedTrack.name}"`),
        successMessage: `Selected "${resolvedTrack.name}".`
      };
    }

    // "mute the bass", "take the bass off mute", "turn solo off on the drums",
    // "record enable the vocal", "stop monitoring the vocal"
    const SWITCHES = [
      ['arm', /\b(?:(?:dis|un)?arm(?:ing)?|rec(?:ord)? ?(?:arm|enable|disable))\b/, 'armTrack', ['Arm', 'Disarm'], ['Armed', 'Disarmed']],
      ['mute', /\b(?:un ?)?mut(?:e|ing)\b/, 'muteTrack', ['Mute', 'Unmute'], ['Muted', 'Unmuted']],
      ['solo', /\b(?:un ?)?solo(?:ing)?\b/, 'soloTrack', ['Solo', 'Unsolo'], ['Soloed', 'Unsoloed']],
      ['monitor', /\bmonitor(?:ing)?\b/, 'toggleMonitoring', ['Enable monitoring on', 'Disable monitoring on'], ['Enabled monitoring on', 'Disabled monitoring on']]
    ];
    const found = SWITCHES.find(([, pattern]) => pattern.test(text));
    if (found) {
      const [kind, , type, labels, done] = found;
      if (kind === 'solo' && /^(?:please )?play\b/.test(text)) return { kind: 'fallback' }; // "play the bass solo"
      if ((kind === 'mute' || kind === 'solo') && ONE_PART_RE.test(text)) return { kind: 'fallback' };
      // "mute the delay on the vocal": the plugin, not the whole track; the server explains.
      const fx = (text.match(/\b(?:reverb|verb|delay|echo|eq|equali[sz]er|compressor|compression|limiter|de-?esser|plug-?in|fx|effects?)\b/) || [])[0];
      if (fx && !getTracks().some((tr) => new RegExp(`\\b${fx}\\b`).test(normalizeText(tr.name)))) return { kind: 'fallback' };

      const said = normalizeText(transcript);
      const wanted = /\brec(?:ord)? ?disable\b/.test(said) ? 'off' : switchWanted(transcript, kind);
      if (wanted === 'both') return { kind: 'fallback' }; // the server asks which
      const off = wanted === 'off' ? 1 : 0;
      // "solo off" with no track named while the selected track isn't soloed: the
      // server says which tracks are, instead of this reporting a change that changed nothing.
      const field = { mute: 'isMuted', solo: 'isSolo' }[kind];
      const named = switchTarget(normalizeText(spokenTrackNumbers(text)), kind).replace(/\b(?:the|please|now|just|again|for me|track|it)\b/g, ' ').trim();
      // Read without getSelectedTrack(), which would mark the selection as used.
      const current = off && field && !named ? State().get('selectedTrack') : null;
      if (current && current[field] === false) return { kind: 'fallback' };
      return routeTrackControl(text, {
        targetExtractor: (mapped) => switchTarget(mapped.replace(/\brec(?:ord)? ?disable\b/, ' '), kind),
        actionType: kind === 'arm' && off ? 'disarmTrack' : type,
        argsBuilder: (track) => pin(track, kind === 'arm' ? {} : { enabled: !off }),
        labelBuilder: (track) => `${labels[off]} "${track.name}"`,
        successBuilder: (track) => `${done[off]} "${track.name}".`
      });
    }

    // --- Volume / Pan controls ---
    if (/\bvolume\b|\blouder\b|\bquieter\b|\bsofter\b|\bturn (up|down)\b|\bfader\b/.test(text)) {
      // "turn down the reverb on the vocal": an effect, not the fader; the server explains
      const fxWord = (text.match(/\b(?:reverb|verb|delay|echo|compress(?:ion|or)?|eq|equali[sz]er|highs|lows|low\s+end|top\s+end|treble|mids|pitch|octave|tuning|noise|gain|input|sends?|plugin|plug-in|fx|effects?|saturation|distortion|de-?esser|sibilance|attack|release|threshold|ratio)\b/i) || [])[0];
      if (fxWord && !getTracks().some((tr) => new RegExp(`\\b${fxWord}\\b`, 'i').test(String(tr.name || '')))) {
        return { kind: 'fallback' };
      }
      // A figure ("down 6 dB", "to 80 percent") is read by the server, which
      // understands decibels and asks before a big boost.
      if (/\d/.test(text)) {
        return { kind: 'fallback' };
      }
      const up = /\b(up|louder)\b/.test(text);
      if (up || /\b(down|quieter|softer)\b/.test(text)) {
        const sel = namedTrackOrSelected(text);
        if (!sel) return { kind: 'handled', reply: noTrackReply(text) };
        // A fader at 0 is 0, not "no value".
        const current = Number.isFinite(sel.volume) ? sel.volume : 1.0;
        // Up from 200% or more, or a big jump: the server explains, or asks first.
        const volume = up ? Math.min(2.0, current + 0.1) : Math.max(0, current - 0.1);
        if (up && (current >= 2.0 || volume > current * 1.41)) return { kind: 'fallback' };
        const pct = Math.round(volume * 100);
        return {
          kind: 'execute',
          pending: makePendingAction('setTrackVolume', pin(sel, { volume }), `Set "${sel.name}" volume to ${pct}%`),
          successMessage: `Set "${sel.name}" volume to ${pct}%.`
        };
      }
    }

    if (/\bpan\b/.test(text) || (/^(?:please )?(?:nudge|move|shift)\b/.test(text) && /\b(left|right)\b/.test(text))) {
      let pan;
      // "pan track 2 left": the 2 is the track, not the amount
      const panText = spokenTrackNumbers(text).replace(/\btracks? \d+\b/g, 'track');
      const after = panText.match(/\b(left|right)\s*(?:by |to )?(\d+)\s*(?:%|percent\b|$)/); // "left 30 percent", "left 30"
      const pctPanMatch = panText.match(/(\d+)\s*%?\s*(?:percent\s+)?(left|right)/) || (after && [after[0], after[2], after[1]]);
      if (pctPanMatch) {
        const val = Math.min(1, parseInt(pctPanMatch[1], 10) / 100);
        pan = pctPanMatch[2] === 'left' ? -val : val;
      } else if (/\bcenter\b|\bcentre\b|\bmiddle\b/.test(text)) {
        pan = 0;
      } else if (/\b(?:slightly|a\s+(?:little|bit|touch|tad|hair)|little|a\s+little\s+bit|nudge)\b/i.test(text) && /\b(left|right)\b/.test(text)) {
        pan = 'slight'; // a small move from where the track is now
      } else if (/^(?:please )?(?:move|shift)\b/.test(text) && !/\b(?:hard|all the way|fully|completely)\b/.test(text) && /\b(left|right)\b/.test(text)) {
        pan = /\bleft\b/.test(text) ? -0.5 : 0.5; // "move the adlibs right": halfway
      } else if (/\bleft\b/.test(text)) {
        pan = -1.0;
      } else if (/\bright\b/.test(text)) {
        pan = 1.0;
      }
      if (pan !== undefined) {
        const sel = namedTrackOrSelected(text);
        if (!sel) return { kind: 'handled', reply: noTrackReply(text) };
        if (pan === 'slight') {
          const step = /\bleft\b/.test(text) ? -0.2 : 0.2;
          pan = Math.max(-1, Math.min(1, Math.round(((Number(sel.pan) || 0) + step) * 100) / 100));
        }
        const panLabel = pan === 0 ? 'center' : pan < 0 ? `${Math.round(Math.abs(pan) * 100)}% left` : `${Math.round(pan * 100)}% right`;
        return {
          kind: 'execute',
          pending: makePendingAction('setTrackPan', pin(sel, { pan }), `Pan "${sel.name}" ${panLabel}`),
          successMessage: `Panned "${sel.name}" ${panLabel}.`
        };
      }
    }

    if (/^(duplicate|copy)\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /^(duplicate|copy)\b/,
        actionType: 'duplicateTrack',
        labelBuilder: (track) => `Duplicate "${track.name}"`,
        successBuilder: (track) => `Duplicated "${track.name}".`
      });
    }

    if (/^(rename)\b/.test(text)) {
      const rename = extractRename(transcript);
      if (!rename || !rename.name) {
        return {
          kind: 'handled',
          reply: 'Say it like “rename lead vocal to main vocal.”'
        };
      }

      const resolvedTrack = resolveTrackReference(rename.target);
      if (!resolvedTrack) {
        return {
          kind: 'handled',
          reply: 'I could not tell which track to rename.'
        };
      }

      return {
        kind: 'execute',
        pending: makePendingAction('renameTrack', pin(resolvedTrack, { name: rename.name }), `Rename "${resolvedTrack.name}" to "${rename.name}"`),
        successMessage: `Renamed "${resolvedTrack.name}" to "${rename.name}".`
      };
    }

    // --- Transport voice commands ---
    if (/\b(?:play|playback|playing|record|recording)\b/.test(text) && !/\bstop\b/.test(text) && FROM_A_PLACE_RE.test(text)
      && !/\bpunch|\bloop/.test(text)) {
      return { kind: 'fallback' };
    }

    if (/\b(hit play|play it|play back|playback|start play|press play)\b/.test(text)) {
      return {
        kind: 'execute',
        pending: makePendingAction('play', {}, 'Start playback'),
        successMessage: 'Playback started.'
      };
    }

    if (/\b(hit stop|stop play|stop it|stop record|press stop)\b/.test(text) || /^stop$/.test(text)) {
      return {
        kind: 'execute',
        pending: makePendingAction('stop', {}, 'Stop transport'),
        successMessage: 'Transport stopped.'
      };
    }

    if (/\b(hit pause|pause it|press pause)\b/.test(text) || /^pause$/.test(text)) {
      return {
        kind: 'execute',
        pending: makePendingAction('pause', {}, 'Pause transport'),
        successMessage: 'Transport paused.'
      };
    }

    if (/\b(hit record|start record|press record|roll tape|record now|let'?s? record)\b/.test(text)) {
      return {
        kind: 'execute',
        pending: makePendingAction('record', {}, 'Start recording'),
        successMessage: 'Recording started.'
      };
    }

    if (/\b(go to start|from the top|top of|rewind to start)\b/.test(text)) {
      return {
        kind: 'execute',
        pending: makePendingAction('goToStart', {}, 'Go to project start'),
        successMessage: 'Cursor at the top.'
      };
    }

    if (/\bgo to bar (\d+)\b/.test(text) || /\bjump to bar (\d+)\b/.test(text)) {
      const barMatch = text.match(/(?:go|jump) to bar (\d+)/);
      const bar = barMatch ? parseInt(barMatch[1], 10) : 1;
      return {
        kind: 'execute',
        pending: makePendingAction('goToPosition', { bar }, `Go to bar ${bar}`),
        successMessage: `Cursor moved to bar ${bar}.`
      };
    }

    // --- Marker navigation ---
    if (/\b(?:go|jump)\s*to\s*(?:the\s*)?(intro|verse|pre[- ]?chorus|chorus|hook|bridge|outro|break|solo|interlude)/.test(text)) {
      const sectionMatch = text.match(new RegExp(`(?:go|jump)\\s*to\\s*(?:the\\s*)?(${MARKER_SECTIONS})(?:\\s*(${SECTION_NUMBER})\\b(?! (?:more|times?|of|bars?|beats?)\\b))?`));
      if (sectionMatch) {
        const name = sectionName(sectionMatch[1], sectionMatch[2]);
        return {
          kind: 'execute',
          pending: makePendingAction('goToMarker', { name }, `Go to "${name}"`)
        };
      }
    }

    if (/\b(?:go|jump)\s*to\s*marker\s+/.test(text)) {
      const markerMatch = text.match(/(?:go|jump)\s*to\s*marker\s+(.+)/);
      if (markerMatch) {
        const name = markerMatch[1].trim();
        return {
          kind: 'execute',
          pending: makePendingAction('goToMarker', { name }, `Go to marker "${name}"`)
        };
      }
    }

    if (MARKER_ADD_ANYWHERE_RE.test(text)) {
      // Read like a typed request: "let's drop a marker here" is a marker "Marker", not "here".
      const marker = markerRequest(transcript);
      const where = marker.bar ? ` at bar ${marker.bar}` : '';
      return {
        kind: 'execute',
        pending: makePendingAction('insertMarker', marker.bar ? { name: marker.name, bar: marker.bar } : { name: marker.name }, `Insert marker "${marker.name}"${where}`),
        successMessage: `Inserted marker "${marker.name}"${where}.`
      };
    }

    if (/^(create|add|new)\b/.test(text) && /\btrack\b/.test(text)) {
      // "create a MIDI track", "add an instrument track with ReaSynth": the server
      // makes the right kind of track; here it would become a plain audio track.
      // "add a marker track": not a marker, and not a nameless new track either; the
      // server answers the same way as when it is typed.
      if (/\b(midi|instrument|synth)\b/.test(text) || /\bmarker tracks?\b/.test(text)) {
        return { kind: 'fallback' };
      }
      const trackName = extractTrackNameForCreate(transcript);
      return {
        kind: 'execute',
        pending: makePendingAction('createTrack', { name: trackName }, `Create track "${trackName}"`),
        successMessage: `Created track "${trackName}".`
      };
    }

    if (/\b(color code|color|colour)\b/.test(text) && /\bvocal/.test(text)) {
      return previewWorkflow('colorCodeVocals', {}, 'Color-coding vocal tracks.');
    }

    if (/\b(organize|clean up|sort)\b/.test(text) && /\b(session|tracks?)\b/.test(text)) {
      return previewWorkflow('organizeSessionTracks', {}, 'Previewing track organization.');
    }

    if (/\b(preflight|ready to record|session check)\b/.test(text)) {
      return previewWorkflow('preflightCheck', {}, 'Running a pre-flight check.');
    }

    // "turn the headphones down" is a command for that track; only a setup request builds a cue mix
    if (/\b(cue mix|headphone mix|headphones)\b/.test(text) && !(/\b(?:mute|unmute|solo|unsolo|arm|disarm|pan|louder|quieter|softer|turn|bring|volume|level|fader|up|down|db|decibels?|percent|select|rename|lower|raise|reduce|boost|cut|loud|quiet|too)\b|%/i.test(text) && !/\b(?:set\s*up|setup|create|build|add|new|another|make\s+(?:a|me|my)|(?:need|want)\s+(?:a|an|my\s+own)\b|can'?t\s+hear|cannot\s+hear|reverb)\b/i.test(text))) {
      return previewWorkflow('setupHeadphoneMix', {}, 'Previewing a headphone cue mix.');
    }

    if (/\brough mix\b|\bquick mix\b/.test(text)) {
      return previewWorkflow('roughMix', {}, 'Previewing a rough mix.');
    }

    if (/\b(vocal stack|double|adlib)\b/.test(text) && /\b(set up|setup|make|create)\b/.test(text)) {
      return previewWorkflow('setupLeadDoubleAdlib', {}, 'Previewing a full vocal stack.');
    }

    if (/\b(lead vocal|record vocals|vocal setup)\b/.test(text) && /\b(set up|setup|create|new)\b/.test(text)) {
      return previewWorkflow('setupLeadVocal', {}, 'Setting up a lead vocal track.');
    }

    if (/\b(comp|takes?)\b/.test(text) && /\b(review|pick|choose|comp)\b/.test(text)) {
      // "comp the takes on the drums": the server finds the track that was named.
      if (/\b(?:on|for|from|of)\s+\w/.test(text)) return { kind: 'fallback' };
      return previewWorkflow('compTakes', {}, 'Reviewing takes for comping.');
    }

    if (/\b(song map|mark song|song structure|verse|chorus|bridge)\b/.test(text) && /\bmark|map\b/.test(text)) {
      return {
        kind: 'fallback'
      };
    }

    if (/\b(punch loop|loop punch|loop record)\b/.test(text)) {
      const range = extractBarRange(text);
      if (!range && NAMES_A_SECTION_RE.test(text)) return { kind: 'fallback' };
      if (!range) {
        return {
          kind: 'handled',
          reply: 'Tell me the bar range, like “punch loop bars 9 to 17.”'
        };
      }
      return previewWorkflow('quickPunchLoop', range, `Setting a punch loop from bar ${range.startBar} to ${range.endBar}.`);
    }

    if (/\bpunch in\b|\bdrop in\b/.test(text)) {
      const range = extractBarRange(text);
      if (!range && NAMES_A_SECTION_RE.test(text)) return { kind: 'fallback' };
      if (!range) {
        return {
          kind: 'handled',
          reply: 'Tell me the bar range for the punch-in.'
        };
      }
      return previewWorkflow('preparePunchIn', range, `Preparing a punch-in from bar ${range.startBar} to ${range.endBar}.`);
    }

    return {
      kind: 'fallback'
    };
  }

  return {
    normalizeText,
    interpretPendingReply,
    isNoiseTranscript,
    resolveTrackReference,
    isQuestion,
    switchWanted,
    route
  };
})();
