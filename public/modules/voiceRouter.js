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

  function getSelectedTrack() {
    return State().get('selectedTrack');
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
    const selectedTrack = getSelectedTrack();
    const normalizedTarget = normalizeText(spokenTrackNumbers(targetPhrase));
    if (isMultiTrack(targetPhrase)) { lastProblem = ONE_AT_A_TIME; return null; }
    const byNumber = trackByNumber(targetPhrase);
    if (byNumber === null) { lastProblem = `There is no track ${numberSaid(targetPhrase)}.`; return null; }

    const bareTarget = normalizedTarget.replace(/\b(the|please|now|just|again|for me)\b/g, ' ').replace(/\s+/g, ' ').trim();
    // "arm track", "mute the track": no track is named, so it is the selected one,
    // as it is when typed.
    if (!bareTarget || bareTarget === 'track') return selectedTrack || null;
    if (/^(selected|current|this|that|it)( track| one)?$/.test(bareTarget)) {
      return selectedTrack || null;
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
    return getSelectedTrack(); // no track named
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

  function extractTrackNameForCreate(text) {
    const quoted = text.match(/(?:create|add|new)(?: a)? track(?: called| named)?\s+["'](.+?)["']/i);
    if (quoted) return quoted[1];

    const called = text.match(/(?:create|add|new)(?: a)? track (?:called|named)\s+(.+)$/i);
    if (called) return called[1].trim();

    // "create track Harmony". "create a track for the bass" describes the track; it
    // doesn't name it (the same rule as typed chat).
    const raw = text.match(/(?:create|add|new)(?: a)?(?: new)? track\s+(?!(?:for|to|with|and|here|please|now|under|below|above|before|after|in|on|at|from|then|that|so)\b)(.+?)[\s.!?]*$/i);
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
      : { trackId: resolvedTrack.id };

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

  async function route(transcript) {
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
        pending: makePendingAction('selectTrack', { trackId: resolvedTrack.id }, `Select "${resolvedTrack.name}"`),
        successMessage: `Selected "${resolvedTrack.name}".`
      };
    }

    if (/\b(disarm|unarm)\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /\b(disarm|unarm)\b/,
        actionType: 'disarmTrack',
        labelBuilder: (track) => `Disarm "${track.name}"`,
        successBuilder: (track) => `Disarmed "${track.name}".`
      });
    }

    if (/\barm\b/.test(text) && !/\bdisarm\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /\barm\b/,
        actionType: 'armTrack',
        labelBuilder: (track) => `Arm "${track.name}"`,
        successBuilder: (track) => `Armed "${track.name}".`
      });
    }

    if (/\b(unmute)\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /\bunmute\b/,
        actionType: 'muteTrack',
        argsBuilder: (track) => ({ trackId: track.id, enabled: false }),
        labelBuilder: (track) => `Unmute "${track.name}"`,
        successBuilder: (track) => `Unmuted "${track.name}".`
      });
    }

    if (/\bmute\b/.test(text) && !/\bunmute\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /\bmute\b/,
        actionType: 'muteTrack',
        argsBuilder: (track) => ({ trackId: track.id, enabled: true }),
        labelBuilder: (track) => `Mute "${track.name}"`,
        successBuilder: (track) => `Muted "${track.name}".`
      });
    }

    if (/\bunsolo\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /\bunsolo\b/,
        actionType: 'soloTrack',
        argsBuilder: (track) => ({ trackId: track.id, enabled: false }),
        labelBuilder: (track) => `Unsolo "${track.name}"`,
        successBuilder: (track) => `Unsoloed "${track.name}".`
      });
    }

    if (/\bsolo\b/.test(text) && !/\bunsolo\b/.test(text)) {
      return routeTrackControl(text, {
        pattern: /\bsolo\b/,
        actionType: 'soloTrack',
        argsBuilder: (track) => ({ trackId: track.id, enabled: true }),
        labelBuilder: (track) => `Solo "${track.name}"`,
        successBuilder: (track) => `Soloed "${track.name}".`
      });
    }

    if (/\bmonitor(?:ing)?\b/.test(text)) {
      // "turn off monitoring on the lead vocal": the "on" there belongs to "on the
      // lead vocal", so off/disable/stop always wins (the same rule as typed chat).
      const enable = !/\b(off|disable|stop)\b/.test(text);
      return routeTrackControl(text, {
        pattern: /\b(?:turn|set)?\s*monitor(?:ing)?(?:\s*(on|off))?\b/,
        actionType: 'toggleMonitoring',
        argsBuilder: (track) => ({ trackId: track.id, enabled: enable }),
        labelBuilder: (track) => `${enable ? 'Enable' : 'Disable'} monitoring on "${track.name}"`,
        successBuilder: (track) => `${enable ? 'Enabled' : 'Disabled'} monitoring on "${track.name}".`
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
      let volume;
      if (/\b(up|louder)\b/.test(text)) {
        const sel = namedTrackOrSelected(text);
        volume = Math.min(2.0, ((sel && sel.volume) || 1.0) + 0.1);
      } else if (/\b(down|quieter|softer)\b/.test(text)) {
        const sel = namedTrackOrSelected(text);
        volume = Math.max(0, ((sel && sel.volume) || 1.0) - 0.1);
      }
      if (volume !== undefined) {
        const sel = namedTrackOrSelected(text);
        if (!sel) return { kind: 'handled', reply: noTrackReply(text) };
        const pct = Math.round(volume * 100);
        return {
          kind: 'execute',
          pending: makePendingAction('setTrackVolume', { trackId: sel.id, volume }, `Set "${sel.name}" volume to ${pct}%`),
          successMessage: `Set "${sel.name}" volume to ${pct}%.`
        };
      }
    }

    if (/\bpan\b/.test(text) || (/^(?:please )?(?:nudge|move|shift)\b/.test(text) && /\b(left|right)\b/.test(text))) {
      let pan;
      // "pan track 2 left": the 2 is the track, not the amount
      const panText = spokenTrackNumbers(text).replace(/\btracks? \d+\b/g, 'track');
      const after = panText.match(/\b(left|right)\s*(\d+)\s*(?:%|percent)/); // "left 30 percent"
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
          pending: makePendingAction('setTrackPan', { trackId: sel.id, pan }, `Pan "${sel.name}" ${panLabel}`),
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
        pending: makePendingAction('renameTrack', {
          trackId: resolvedTrack.id,
          name: rename.name
        }, `Rename "${resolvedTrack.name}" to "${rename.name}"`),
        successMessage: `Renamed "${resolvedTrack.name}" to "${rename.name}".`
      };
    }

    // --- Transport voice commands ---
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
    if (/\b(?:go|jump)\s*to\s*(?:the\s*)?(intro|verse|pre-?chorus|chorus|hook|bridge|outro|break|solo|interlude)/.test(text)) {
      const sectionMatch = text.match(/(?:go|jump)\s*to\s*(?:the\s*)?(intro|verse|pre-?chorus|chorus|hook|bridge|outro|break|solo|interlude)(?:\s*(\d+))?/);
      if (sectionMatch) {
        const name = sectionMatch[2] ? `${sectionMatch[1]} ${sectionMatch[2]}` : sectionMatch[1];
        return {
          kind: 'execute',
          pending: makePendingAction('goToMarker', { name }, `Go to "${name}"`),
          successMessage: `Navigated to "${name}".`
        };
      }
    }

    if (/\b(?:go|jump)\s*to\s*marker\s+/.test(text)) {
      const markerMatch = text.match(/(?:go|jump)\s*to\s*marker\s+(.+)/);
      if (markerMatch) {
        const name = markerMatch[1].trim();
        return {
          kind: 'execute',
          pending: makePendingAction('goToMarker', { name }, `Go to marker "${name}"`),
          successMessage: `Navigated to marker "${name}".`
        };
      }
    }

    if (/\b(marker|bookmark)\b/.test(text)) {
      const markerName = extractMarkerName(transcript);
      return {
        kind: 'execute',
        pending: makePendingAction('insertMarker', { name: markerName }, `Insert marker "${markerName}"`),
        successMessage: `Inserted marker "${markerName}".`
      };
    }

    if (/^(create|add|new)\b/.test(text) && /\btrack\b/.test(text)) {
      // "create a MIDI track", "add an instrument track with ReaSynth": the server
      // makes the right kind of track; here it would become a plain audio track.
      if (/\b(midi|instrument|synth)\b/.test(text)) {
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
    route
  };
})();
