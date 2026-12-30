// SessionPilot for REAPER - AI Orchestrator
// Rule-based intent classifier for deterministic session commands.

const workflowService = require('./workflowService');
const { switchWanted, withoutSwitchWords } = require('./switchWords');
const { SECTION, NUMBER, ORDINAL, AFTER_NAME, sectionName } = require('./sectionWords');

const DEFAULT_FALLBACK_MESSAGE =
  "I'm your recording engineer assistant. I can help set up vocal tracks, prepare punch-ins, diagnose monitoring issues, and organize your session. What do you need?";

// A hello and nothing else.
const BARE_GREETING = /^\s*(?:hey|hi|hello|sup|yo)(?:\s+there)?[\s!.,?]*$/i;

// A command about the plugins on a track: "remove the delay from lead vocal",
// "bypass the compressor", "take the reverb off the vocal". The voice router has the
// same list and sends these here.
const FX_WORDS = 'reverb|verb|delay|echo|eq|equali[sz]er|comp|compressor|compression|limiter|de-?esser|gate|saturator|saturation|distortion|synth|rea(?:comp|xcomp|eq|delay|verb|verbate|synth|gate|limit|tune|pitch|fir)';
const FX_THING = `(?:(?:${FX_WORDS})s?|plug-?ins?|fx|effects?)`;
const FX_COMMAND_RE = new RegExp(
  `^\\s*(?:(?:please|can|could|would|will|you)\\s+)*(?:(?:remove|delete|get\\s+rid\\s+of|bypass|un-?bypass|disable|enable|re-?enable)\\b.*\\b${FX_THING}\\b`
  + `|take\\s+(?:the|my|all|that|this)\\b.*\\b${FX_THING}\\b.*\\boff\\b)`, 'i');
const FX_LIST_QUESTION_RE = /\b(?:what|which)\s+(?:plug-?ins?|fx|effects?)\s+(?:are|is|do|does|has|have)\b/i;

// "Redo the chorus" asks to record it again, not to redo the last undone change. "Solo" and
// "break" are left out: "redo the solo" can mean the solo that was just undone.
const REDO_SECTION_RE = new RegExp(`\\bredo\\s+(?:(?:the|my|our|that|this)\\s+)?(?:(?:${ORDINAL}|last|final)\\s+)?(?:${SECTION.replace('|break|solo', '')})(?![a-z])(?!.*\\b(?:markers?|regions?|changes?|edits?|undone|undid)\\b)`, 'i');

// Intent patterns - array of { patterns: RegExp[], intent, workflow?, actionType }
const INTENT_PATTERNS = [
  // Plugin commands first: "remove the reverb from the cue mix" is about a plugin.
  {
    patterns: [FX_COMMAND_RE],
    intent: 'manage_fx_chain', actionType: 'needs_confirmation'
  },
  // "what plugins are on the vocal?": a question, answered from the session
  {
    patterns: [FX_LIST_QUESTION_RE],
    intent: 'list_fx', actionType: 'advice',
    skipIf: (message) => /\b(?:should|best|good|recommend|param\w*|knobs?)\b/i.test(message)
  },

  // Vocal setup intents
  {
    patterns: [/set\s*(me\s*)?up.*vocal/i, /create.*lead\s*vocal/i, /new.*vocal\s*track/i, /record\s*vocals?/i, /vocal\s*setup/i],
    intent: 'setup_lead_vocal', workflow: 'setupLeadVocal', actionType: 'safe_action',
    // "set up a full vocal stack", "set up my vocals with doubles": the stack, below
    skipIf: (message) => /vocal\s*stack|full\s*vocal|set\s*up.*(?:double|adlib)/i.test(message)
  },
  {
    patterns: [/lead.*double.*adlib/i, /vocal\s*stack/i, /doubles?\s*(and|&)\s*adlib/i, /full\s*vocal/i, /set\s*up.*(lead|double|adlib)/i, /make.*(lead|double|adlib)/i],
    intent: 'setup_vocal_stack', workflow: 'setupLeadDoubleAdlib', actionType: 'needs_confirmation',
    // "make the adlibs quieter", "make the lead louder": a level or pan change for a
    // track that exists, not a request to build a new stack
    skipIf: (message) => /\b(?:quieter|louder|softer|loud|quiet|up|down|left|right|cent(?:er|re)|mute|unmute|solo|unsolo|pan|db|decibels?|percent)\b|%/i.test(message) && !/\b(?:set\s*up|setup|create|build|stack|new|add)\b/i.test(message)
  },
  // Quick punch loop (must be before preparePunchIn so "loop punch" matches here)
  {
    patterns: [/loop.*punch/i, /punch.*loop/i, /loop\s*record/i, /loop.*bar/i, /keep\s*loop/i, /nail\s*(this|it|the)\s*(part|section)/i, /loop\s*(the|this)/i],
    intent: 'quick_punch_loop', workflow: 'quickPunchLoop', actionType: 'safe_action'
  },
  {
    patterns: [/punch\s*in/i, /punch.*bar/i, /re-?record.*section/i, /drop\s*in/i],
    intent: 'prepare_punch_in', workflow: 'preparePunchIn', actionType: 'safe_action'
  },
  {
    patterns: [/organize.*track/i, /organize.*session/i, /clean\s*up.*session/i, /folder.*track/i, /sort.*track/i],
    intent: 'organize_session', workflow: 'organizeSessionTracks', actionType: 'needs_confirmation'
  },
  {
    patterns: [/color.*vocal/i, /color.*track/i, /color\s*code/i],
    intent: 'color_code', workflow: 'colorCodeVocals', actionType: 'safe_action'
  },

  // Troubleshooting
  {
    patterns: [/can'?t.*hear/i, /no\s*(sound|audio|signal)/i, /monitor\w*\s+(issue|problem|not\s|isn'?t|won'?t|broke)/i, /hear\s*(my|the)\s*(voice|input|mic)/i, /why.*no\s*sound/i, /not\s*hearing/i],
    intent: 'diagnose_monitoring', workflow: 'diagnoseMonitoringIssue', actionType: 'advice'
  },
  // Monitoring on/off toggle. The diagnostic above was narrowed so plain
  // "turn on/off monitoring" falls through to this toggle instead of the
  // troubleshooter; "can't hear myself" still routes to the diagnostic.
  {
    patterns: [/\b(turn|switch)\s*(on|off)\s*(input\s*)?monitor/i, /\bmonitor(?:ing)?\s*(on|off)\b/i, /\benable\s*(input\s*)?monitor/i, /\bdisable\s*(input\s*)?monitor/i, /\bmonitor(?:ing)?\s*(this|the|my)\b/i, /\bstop\s+(input\s+)?monitoring\b/i, /\bmonitoring\s+back\s+(on|off)\b/i],
    intent: 'toggle_monitoring', actionType: 'safe_action'
  },
  {
    patterns: [/low\s*(input|level|volume|gain|signal)/i, /\bquiet\b/i, /too\s*low/i, /barely\s*hear/i, /weak\s*signal/i, /input.*low/i],
    intent: 'diagnose_low_input', workflow: 'diagnoseLowInputIssue', actionType: 'advice'
  },

  // Headphone / cue mix
  {
    patterns: [/headphone/i, /cue\s*mix/i, /hear\s*(myself|reverb).*while.*record/i, /monitor.*mix/i, /vocal.*reverb.*headphone/i],
    intent: 'setup_headphone_mix', workflow: 'setupHeadphoneMix', actionType: 'needs_confirmation',
    // "mute the cue mix", "headphones louder": a command for that track, not a new cue mix
    skipIf: (message) => /\b(?:mute|unmute|solo|unsolo|arm|disarm|pan|louder|quieter|softer|turn|bring|volume|level|fader|up|down|db|decibels?|percent|select|rename|lower|raise|reduce|boost|cut|loud|quiet|too)\b|%/i.test(message) && !/\b(?:set\s*up|setup|create|build|add|new|another|make\s+(?:a|me|my)|(?:need|want)\s+(?:a|an|my\s+own)\b|can'?t\s+hear|cannot\s+hear|reverb)\b/i.test(message)
  },

  // Comp takes
  {
    patterns: [/\bcomp\b/i, /comp.*take/i, /best\s*take/i, /pick.*take/i, /choose.*take/i, /review.*take/i, /which\s*take/i, /takes?\s*(on|for)/i, /show.*takes?/i],
    intent: 'comp_takes', workflow: 'compTakes', actionType: 'safe_action'
  },

  // Rough mix
  {
    patterns: [/rough\s*mix/i, /quick\s*mix/i, /balance.*vocals?/i, /pan.*double/i, /set.*levels?/i, /level.*vocal/i, /mix\s*it\s*quick/i],
    intent: 'rough_mix', workflow: 'roughMix', actionType: 'needs_confirmation',
    // "pan the double l left", "pan double r 30% right": one track's pan
    skipIf: (message) => /^\s*(?:please\s+)?pan\b/i.test(message) && /\b(?:left|right|cent(?:er|re)|middle)\b/i.test(message) && !/\b(?:doubles|mix|vocals|levels?)\b/i.test(message)
  },

  // Mark song structure
  {
    patterns: [/\bmark\b.*structure/i, /song\s*structure/i, /section\s*markers?\b/i, /\bmark\b.*sections?/i, /verse.*chorus/i, /\bmark\b.*verse/i, /\bmark\b.*chorus/i, /\bmark\b.*bridge/i, /map.*song/i],
    intent: 'mark_song_structure', workflow: 'markSongStructure', actionType: 'safe_action'
  },

  // Session notes
  {
    patterns: [/session\s*note/i, /add\s*(a\s*)?note/i, /mark\s*this/i, /remember\s*this/i, /note\s*(here|at)/i, /flag\s*this/i, /bookmark/i],
    intent: 'session_notes', workflow: 'sessionNotes', actionType: 'safe_action'
  },

  // Preflight check
  {
    patterns: [/pre-?flight/i, /ready\s*to\s*record/i, /check.*setup/i, /everything\s*(good|ready|set)/i, /session\s*check/i, /before\s*(we|I)\s*record/i, /am\s*I\s*good/i],
    intent: 'preflight_check', workflow: 'preflightCheck', actionType: 'advice'
  },

  // FX chain management
  {
    patterns: [/fx\s*chain/i, /plug-?ins?/i, /effect/i, /add.*(?:comp|eq|reverb|delay)/i, /remove.*fx/i, /bypass.*fx/i, /show.*fx/i, /what.*fx/i, /manage.*fx/i, /\b(remove|bypass|disable)\s+(the\s+)?\w*\s*(reverb|delay|eq|comp|compressor|limiter|saturator|plugin|effect)\b/i],
    intent: 'manage_fx_chain', actionType: 'needs_confirmation'
  },

  // Batch recording
  {
    patterns: [/batch\s*record/i, /multiple\s*songs?/i, /playlist\s*record/i, /song\s*list/i, /set\s*up\s*songs/i, /recording\s*session.*songs/i],
    intent: 'batch_recording', workflow: 'batchRecording', actionType: 'needs_confirmation'
  },

  // Export / bounce
  {
    patterns: [/\bexport\b/i, /\bbounce\b/i, /\brender\b/i, /mix\s*down/i, /\bstems?\b/i, /final\s*mix/i, /print.*mix/i],
    intent: 'export_bounce', workflow: 'exportBounce', actionType: 'needs_confirmation',
    // "turn the mix down": a level, not a mixdown
    skipIf: (message) => /^\s*(?:please\s+)?(?:turn|bring|pull)\s+(?:the\s+|my\s+)?(?:whole\s+|rough\s+|final\s+)?mix\s+(?:down|up)\b/i.test(message)
  },

  // MIDI composition (must be before transport so "play a scale" doesn't match transport_play)
  {
    patterns: [
      /chord\s*progression/i, /play\s*(some\s*)?chords/i, /write\s*(some\s*)?chords/i,
      /create\s*(a\s*)?chord\s*progression/i, /add\s*(a\s*)?chord\s*progression/i,
      /chords?\s*(with|using)\s/i, /progression\s*(with|using|in)\s/i,
      /chord\s*pattern/i
    ],
    intent: 'create_chord_progression', actionType: 'safe_action'
  },
  {
    patterns: [
      /scale\s*run/i, /play\s+.*\bscale\b/i, /write\s+.*\bscale\b/i,
      /create\s+.*\bscale\b/i, /add\s+.*\bscale\b/i,
      /run\s*(the\s*)?(major|minor|pentatonic|blues|chromatic|dorian|mixolydian)/i,
      /\b(major|minor|pentatonic|blues|dorian|mixolydian|lydian|phrygian)\s*scale/i
    ],
    intent: 'create_scale_run', actionType: 'safe_action'
  },
  {
    patterns: [
      /write\s*(some\s*)?midi\s*notes/i, /insert\s*midi\s*notes/i,
      /add\s*midi\s*notes/i, /create\s*midi\s*notes/i,
      /put\s*(some\s*)?notes\s*(on|in)/i, /write\s*notes\s/i
    ],
    intent: 'insert_midi_notes', actionType: 'safe_action'
  },

  // Transport controls (stop must be before play so "stop playback" doesn't match play)
  {
    patterns: [/\bstop\s*(play|record|it|the|every)?\b/i, /\bhit\s*stop\b/i, /\bstop\s*playback\b/i, /\bpress\s*stop\b/i],
    intent: 'transport_stop', actionType: 'safe_action',
    // "stop muting the drums", "stop soloing the bass": a track, not the transport
    skipIf: (message) => /\bstop\s+(?:the\s+)?(?:(?:un-?)?mut(?:e|ing)|solo(?:ing)?|arming|record[- ]?(?:arm|enable))\b/i.test(message)
  },
  {
    patterns: [/\bhit\s*play\b/i, /\bstart\s*play/i, /\bplay\s*(it|back|the)?\b/i, /\bplayback\b/i, /\bpress\s*play\b/i],
    intent: 'transport_play', actionType: 'safe_action'
  },
  {
    patterns: [/\bpause\s*(it|play|record)?\b/i, /\bhit\s*pause\b/i],
    intent: 'transport_pause', actionType: 'safe_action'
  },
  {
    patterns: [/\bstart\s*record/i, /\bhit\s*record\b/i, /\bpress\s*record\b/i, /\broll\s*tape\b/i, /\brecord\s*now\b/i, /\blet'?s?\s*record\b/i, /^\s*record[\s.!]*$/i,
      new RegExp(`^\\s*(?:please\\s+)?record\\s+(?:from|at)\\s+(?:the\\s+)?(?:bar|marker|top|start|beginning|(?:(?:${ORDINAL})\\s+)?(?:${SECTION}))\\b`, 'i')],
    intent: 'transport_record', actionType: 'safe_action'
  },
  {
    patterns: [/\bgo\s*to\s*(the\s*)?start\b/i, /\brewind\s*to\s*(the\s*)?(start|begin)/i, /\btop\s*of\s*(the\s*)?(song|project|session)\b/i, /\bgo\s*to\s*bar\s*1\b/i, /\bfrom\s*the\s*top\b/i],
    intent: 'transport_goto_start', actionType: 'safe_action'
  },
  {
    patterns: [/\bgo\s*to\s*(the\s*)?end\b/i, /\bjump\s*to\s*(the\s*)?end\b/i],
    intent: 'transport_goto_end', actionType: 'safe_action'
  },
  {
    patterns: [/\bgo\s*to\s*bar\s*(\d+)\b/i, /\bjump\s*to\s*bar\s*(\d+)\b/i, /\bbar\s*(\d+)\b/i],
    intent: 'transport_goto_bar', actionType: 'safe_action',
    // "add a marker at bar 12", "drop a marker on bar 9": a marker, not a cursor move
    skipIf: (message) => /\b(?:marker|bookmark)\b/i.test(message) && !/\b(?:go|jump)\s*to\b/i.test(message)
  },
  // Marker navigation ("go to chorus", "jump to verse 2")
  {
    patterns: [/\bgo\s*to\s*(the\s*)?(intro|verse|pre[-\s]?chorus|chorus|hook|bridge|outro|break|solo|interlude)/i, /\bjump\s*to\s*(the\s*)?(intro|verse|pre[-\s]?chorus|chorus|hook|bridge|outro|break|solo|interlude)/i, /\bgo\s*to\s*marker\s+/i, /\bjump\s*to\s*marker\s+/i],
    intent: 'goto_marker', actionType: 'safe_action'
  },

  // Volume / pan controls
  {
    patterns: [/\b(turn|set|bring)\s*(up|down)\s*(the\s*)?(volume|level|fader)/i, /\bvolume\b.*\b(up|down|\d)/i, /\b(louder|quieter|softer)\b/i, /\bset\s*(the\s*)?volume\b/i, /\bturn\s+(it\s+|the\s+\w+\s+)?(up|down)\b/i, /\bbring\s+(it\s+|the\s+\w+\s+)?(up|down)\b/i,
      /\b(turn|bring|drop|lower|raise|boost|cut|pull|push)\b.*\b(up|down|\d+(?:\.\d+)?\s*(?:db|decibels?))\b/i,
      /^\s*(?:please\s+)?set\s+.+?\s+(?:to|at)\s+[-+]?\s?\d+(?:\.\d+)?\s*(?:db|decibels?)\b/i,
      /^\s*(?:please\s+)?set\s+.+?\s+(?:to|at)\s+(?:-|minus\s+)/i,
      /^\s*(?:please\s+)?set\s+(?!(?:the\s+)?(?:tempo|bpm|time|key|grid|zoom|loop|metronome|count|pre-?roll|marker|region|project|session|sample|buffer|latency)\b)[a-z][a-z0-9 ]*?\s+(?:to|at)\s+\d+(?:\.\d+)?\s*(?:%|percent)?\s*$/i,
      /^\s*(?:please\s+)?[a-z][a-z0-9 ]*?\s+(?:up|down)\s+\d+(?:\.\d+)?\s*(?:db|decibels?)\s*$/i,
      /^\s*(?:please\s+)?(?!(?:pan|set|the\s+tempo|tempo)\b)[a-z][a-z0-9 ]*?\s+(?:to|at)\s+\d+(?:\.\d+)?\s*(?:%|percent)\s*$/i,
      /^\s*(?:please\s+)?set\s+(?:the\s+)?track\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:to|at)\s+\d+(?:\.\d+)?\s*$/i, /^\s*(?:please\s+)?set\s+(?:the\s+)?track\s+\d+\s+(?:to|at)\s+-\s?\d/i,
      /^\s*(?:please\s+)?(dip|tame|attenuate)\s+(the|my|it|this)\b/i, /^\s*(?:please\s+)?(?:lower|raise|reduce|boost)\s+(?:the|my|it|this)\b/i, /^\s*(?:the|my)\s+[a-z0-9 ]+?\s+(?:is|are)\s+too\s+(?:loud|hot)\b/i, /^\s*(?:please\s+)?trim\b.*\b\d+(?:\.\d+)?\s*(?:db|decibels?)\b/i],
    intent: 'set_volume', actionType: 'safe_action',
    // "set threshold to -20 on the compressor" is a plugin parameter (set_fx_parameter), not the fader
    skipIf: (message) => /\b(?:set|turn)\s+(?:the\s+)?(?:threshold|ratio|frequency|freq|gain|attack|release|feedback|mix|drive|time|decay|cutoff|resonance)\s+(?:to|at)\b/i.test(message)
  },
  {
    patterns: [/\bpan\s*(left|right|center|centre|\d)/i, /\bset\s*(the\s*)?pan\b/i, /\bpan\s*(it|the|this)/i, /\bpan\b.*\b(left|right|center|centre|hard|wide)/i,
      /^\s*(?:please\s+)?(?:nudge|move|shift)\b.*\b(?:left|right)\b/i],
    intent: 'set_pan', actionType: 'safe_action'
  },

  // Undo / redo
  { patterns: [/\bundo\b/i, /take\s*(that|it)\s*back/i, /reverse\s*(that|last)/i], intent: 'undo', actionType: 'safe_action' },
  {
    patterns: [/\bredo\b/i, /redo\s*(that|last)/i],
    intent: 'redo', actionType: 'safe_action',
    skipIf: (message) => REDO_SECTION_RE.test(message)
  },

  // MIDI / instrument track creation (must be before generic create_track)
  {
    patterns: [/create\s*(a\s*)?midi\s*track/i, /new\s*midi\s*track/i, /add\s*(a\s*)?midi\s*track/i, /midi\s*track/i],
    intent: 'create_midi_track', actionType: 'safe_action'
  },
  {
    patterns: [/create\s*(an?\s*)?instrument\s*track/i, /new\s*instrument\s*track/i, /add\s*(an?\s*)?instrument/i, /load\s*(a\s*)?synth/i, /add\s*(a\s*)?synth/i],
    intent: 'create_instrument_track', actionType: 'safe_action'
  },

  // FX parameter control
  {
    patterns: [/set\s*(the\s*)?(eq|comp|reverb|delay|fx|plugin)\s*param/i, /tweak\s*(the\s*)?(eq|comp|reverb|delay|fx|plugin)/i, /adjust\s*(the\s*)?(eq|comp|reverb|delay|fx|plugin)/i, /(?:set|turn)\s*(the\s*)?(threshold|ratio|frequency|freq|gain|attack|release|feedback|mix|drive|time|decay|cutoff|resonance)\s*(?:to|at)/i],
    intent: 'set_fx_parameter', actionType: 'safe_action'
  },
  {
    patterns: [/show\s*(me\s*)?(the\s*)?param/i, /what.*param/i, /list\s*param/i, /get\s*(the\s*)?param/i, /show\s*(me\s*)?(the\s*)?knobs/i],
    intent: 'get_fx_parameters', actionType: 'advice'
  },

  // Session templates
  {
    patterns: [/save\s*(session\s*)?template/i, /save\s*(this\s*)?session\s*as/i, /snapshot\s*(the\s*)?session/i],
    intent: 'save_session_template', actionType: 'safe_action'
  },
  {
    patterns: [/load\s*(session\s*)?template/i, /restore\s*(session\s*)?template/i, /apply\s*template/i, /use\s*template/i],
    intent: 'load_session_template', actionType: 'needs_confirmation'
  },
  {
    patterns: [/list\s*(session\s*)?templates?/i, /show\s*(me\s*)?(session\s*)?templates?/i, /what\s*templates?/i, /my\s*templates?/i],
    intent: 'list_session_templates', actionType: 'advice'
  },

  // Simple track actions
  // Arm/disarm — \barm\b avoids matching inside "disarm"/"unarm"
  { patterns: [/^\s*(?:please\s+)?(?:select|focus|highlight)\s+(?:the\s+|my\s+|track\b|tracks\b|[a-z0-9])/i], intent: 'select_track', actionType: 'safe_action' },
  { patterns: [/\barm\b.*\btrack\b/i, /\barm\s+(it|this|that|these|them)\b/i, /^\s*(?:please\s+)?arm\s+(?:the|my|tracks?\b|\d+\b|(?:one|two|three|four|five|six|seven|eight|nine|ten)\b)/i, /^\s*(?:please\s+)?arm\s+[a-z][a-z0-9 ]*[.!]?\s*$/i, /record[- ]?enable/i, /\b(?:off|stop)\s+(?:the\s+)?(?:record[- ]?)?arm(?:ing)?\b/i], intent: 'arm_track', actionType: 'safe_action' },
  { patterns: [/\bdisarm/i, /\bun-?arm/i, /record[- ]?disable/i], intent: 'disarm_track', actionType: 'safe_action' },
  // Mute/solo (enabled vs disabled resolved from the message in the handler)
  { patterns: [/\bmute\b/i, /\bunmute\b/i, /\bun-?mute\b/i, /\bstop\s+muting\b/i], intent: 'mute_track', actionType: 'safe_action' },
  { patterns: [/\bsolo\b/i, /\bunsolo\b/i, /\bun-?solo\b/i, /\bstop\s+soloing\b/i], intent: 'solo_track', actionType: 'safe_action' },
  { patterns: [/rename.*track/i, /^\s*(?:please\s+)?rename\s+\S/i, /\bcall\s+(it|this|that|the)\s+(track\b|\w+\s+track\b)/i], intent: 'rename_track', actionType: 'safe_action' },
  { patterns: [/create\s*(a\s*)?track/i, /new\s*track/i, /add\s*(a\s*)?track/i, /\b(?:create|add|new)\s+(?:(?:an?|another|one\s+more)\s+)?(?:(?:new|empty|blank|audio|mono|stereo)\s+)*track\b/i], intent: 'create_track', actionType: 'safe_action' },
  { patterns: [/duplicate/i, /\bcopy\s+(this|that|the)?\s*track/i], intent: 'duplicate_track', actionType: 'safe_action' },
  // Any other sentence asks for a new marker only with an adding word near "marker":
  // "let's drop a marker here", "I want a marker here", "new marker", "marker here".
  // "delete marker 3" and other changes to a marker are caught first (markerLead 'edit').
  {
    patterns: [
      /\b(?:add|drop|place|put|insert|create|want|need|new)\b(?:\s+[\w'-]+){0,2}?\s+(?:marker|bookmark)\b(?!\s+tracks?\b)/i,
      /^\s*(?:a\s+)?(?:new\s+)?marker(?:\s+here)?\s*[.!]*\s*$/i,
      /\bmarker\s+(?:here|(?:at|on)\s+bar\s*\d+)\b/i
    ],
    intent: 'insert_marker', actionType: 'safe_action'
  },
  // "delete marker 3", "make marker 2 red": the rules can't change a marker; say so.
  { patterns: [], intent: 'marker_edit', actionType: 'advice' },
  // "Is the vocal armed?" - answer from the session instead of acting
  {
    patterns: [/^(?:(?:ok(?:ay)?|so|um+|uh+|hey|well)\b[\s,]*)*(is|are)\b.*\b(armed|muted|soloed|solo'?d|monitoring|monitored)\b/i],
    intent: 'track_status', actionType: 'advice'
  },
  {
    patterns: [/what.*session/i, /session\s*(info|status|summary)/i, /project\s*(info|status|summary)/i, /show.*track/i],
    intent: 'session_info', actionType: 'advice'
  },

  // Preferences / memory
  {
    patterns: [
      /\bremember\s+that\b/i,
      /\balways\s+(?:track|use|prefer|do|record|start|keep)\b/i,
      /\bmy\s+(?:hook|chorus|punch[- ]in|naming|track)\s+(?:workflow|style|convention|format)\s+is\b/i,
      /\bi\s+(?:prefer|like\s+to)\s+track(?:ing)?\s+(?:dry|wet)\b/i,
      /\bpunch[- ]in(?:s)?\s+by\s+(?:region|track)\b/i,
      /\bsave\s+(?:this\s+)?preference\b/i
    ],
    intent: 'remember_preference', actionType: 'advice'
  },

  // Greeting / help
  {
    // A greeting is the whole message ("hi", "hey there!"). Matching the first
    // letters alone took "hip-hop", "highs are harsh…" and "hide the drums" for one.
    patterns: [BARE_GREETING, /what\s*can\s*you\s*do/i, /help\s*me/i],
    intent: 'greeting', actionType: 'advice'
  },

  // Session advisor — "what should I do next?"
  {
    patterns: [
      /\bwhat\s+(?:should|can)\s+(?:i|we)\s+do\s+(?:now|next|from\s+here)?\b/i,
      /\bwhat(?:'s|\s+is)\s+(?:next|the\s+(?:next\s+)?move|the\s+plan)\b/i,
      /\bnow\s+what\b/i,
      /\bwhat\s+do\s+(?:i|we)\s+do\s+(?:now|next|from\s+here)\b/i,
      /\badvise\s+me\b/i,
      /\bwhat\s+do\s+you\s+recommend\b/i,
      /\bwhere\s+do\s+(?:i|we)\s+(?:go|start)\s+from\s+here\b/i
    ],
    intent: 'session_advisor', actionType: 'advice'
  }
];

/**
 * Classify the user's message into an intent.
 * Returns the first matching pattern entry or null.
 */
// "How should I set up a vocal chain?" asks for advice; it must not run the
// vocal-setup workflow. Polite commands ("can you set up a vocal track") still do.
const LEADING_FILLER_RE = /^(?:(?:ok(?:ay)?|so|um+|uh+|and|hey|well|alright|right|hmm+|like|now)\b[\s,.!-]*)+/i;
const QUESTION_START_RE = /^(how|what|which|why|when|where|should|shall i|is|are|am i|have i|has|do i|do we|do you think|does|did|can i|could i|would it|would you say|will it|any reason)\b/i;
const QUESTION_ANYWHERE_RE = /\b(do you think|would you say|should i|should we|do i need|is it (a good idea|ok|okay|worth))\b/i;
const POLITE_COMMAND_RE = /^(can|could|would|will) you\b/i;
// "hi", "hey there!": a hello and nothing else.
function isBareGreeting(message) {
  return BARE_GREETING.test(String(message || ''));
}

function isQuestion(message) {
  const raw = String(message || '').trim();
  const text = raw.replace(LEADING_FILLER_RE, '').trim();
  if (POLITE_COMMAND_RE.test(text) && !QUESTION_ANYWHERE_RE.test(text)) return false;
  return QUESTION_START_RE.test(text) || QUESTION_ANYWHERE_RE.test(text) || /\?\s*$/.test(raw);
}

// The track a message names ("mute the drums"), or else the selected track.
// "this/that/current/selected track" and "it" mean the selected track; generic
// words and REAPER's default "Track N" names never match on their own; simple
// plurals match ("the doubles"); a name that fits several tracks asks which.
const GENERIC_TRACK_WORDS = new Set(['track', 'tracks', 'audio', 'midi', 'channel', 'input', 'group', 'folder', 'the', 'this', 'that']);

function trackAliases(track) {
  const name = String(track.name || '').toLowerCase().trim();
  if (/^track\s*\d+$/.test(name)) return [name]; // a default name only matches in full ("track 8")
  const aliases = new Set([name, name.replace(/\btrack\b/g, '').trim(), name.replace(/\s+bus$/, '').trim()]);
  name.split(/\s+/).filter((w) => w.length > 3 && !GENERIC_TRACK_WORDS.has(w)).forEach((w) => aliases.add(w));
  // The same nicknames the voice router knows, so typed and spoken agree.
  if (name.includes('lead') && /vocal|vox/.test(name)) ['lead', 'lead vocal', 'main vocal', 'main vox', 'lead vox', 'vox'].forEach((a) => aliases.add(a));
  if (/adlib|ad lib/.test(name)) ['adlib', 'adlibs', 'ad lib', 'ad libs'].forEach((a) => aliases.add(a));
  if (name.includes('cue mix')) ['cue mix', 'headphone mix', 'headphones'].forEach((a) => aliases.add(a));
  // "Vocal Double L" is also "double l" (two words or more, so "Vocal Bus" doesn't become "bus")
  const withoutVocal = name.replace(/^(?:vocal|vox)\s+/, '');
  if (withoutVocal !== name && withoutVocal.split(/\s+/).length >= 2) aliases.add(withoutVocal);
  return [...aliases].filter((a) => a.length > 2 && !GENERIC_TRACK_WORDS.has(a));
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

function messageText(message) {
  const words = ordinalTracks(spokenTrackNumbers(message)).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
  // add singular forms: "doubles" -> "double", "drums" stays matchable as "drum" and "drums"
  const extra = words.filter((w) => w.length > 3 && /s$/.test(w) && !/ss$/.test(w)).map((w) => w.slice(0, -1));
  return ' ' + words.join(' ') + ' ' + extra.join(' ') + ' ';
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

// Tracks whose names appear in a piece of text, best first, with the alias that matched.
function scoreNamedTracks(tracks, text) {
  const scored = [];
  for (const track of tracks) {
    const full = String(track.name || '').toLowerCase().trim();
    let score = 0;
    let alias = '';
    for (const a of trackAliases(track)) {
      if (text.includes(' ' + a + ' ')) {
        const s = a.length + (a === full ? 100 : 0);
        if (s > score) { score = s; alias = a; }
      }
    }
    if (score > 0) scored.push({ track, score, alias });
  }
  return scored.sort((x, y) => y.score - x.score);
}

// A second track named in the same message ("mute the bass, not the drums"), once the
// words that named the first are set aside. Words of the first track's own name, and
// words that belong to the command ("left"), don't count.
function otherNamedTrack(tracks, message, first) {
  const words = ordinalTracks(spokenTrackNumbers(message)).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
  const same = (word, wanted) => word === wanted || (word.length > 3 && /s$/.test(word) && word.slice(0, -1) === wanted);
  const used = new Array(words.length).fill(false);
  const find = (alias) => {
    const parts = alias.split(/\s+/);
    for (let i = 0; i + parts.length <= words.length; i += 1) {
      if (parts.every((part, j) => !used[i + j] && same(words[i + j], part))) return { at: i, length: parts.length };
    }
    return null;
  };
  const longestFirst = (track) => trackAliases(track).sort((a, b) => b.length - a.length);
  const own = new Set(String(first.name || '').toLowerCase().split(/\s+/));
  for (const alias of longestFirst(first)) {
    for (let hit = find(alias); hit; hit = find(alias)) used.fill(true, hit.at, hit.at + hit.length);
  }
  for (const track of tracks) {
    if (track === first) continue;
    for (const alias of longestFirst(track)) {
      const parts = alias.split(/\s+/);
      if (parts.every((part) => own.has(part) || COMMAND_WORDS.has(part))) continue;
      const hit = find(alias);
      // "the lead guitar": "lead" describes the guitar there
      if (hit && !(alias === 'lead' && used[hit.at + 1])) return track;
    }
  }
  return null;
}

// "mute the chorus", "solo the rest": what was said is a part of the song or a group,
// not a track, so it must not turn into the selected track. Null when nothing like that
// is the object: "turn it down in the chorus" is still about "it".
const NOT_ONE_TRACK = 'chorus|verse|bridge|hook|intro|outro|song|session|project|takes?|region|loop|bars?|beat|rest|others?|mix|output|top|bottom|end|start|beginning|whole|overall';
const PLACE_PHRASE_RE = new RegExp(`\\b(?:in|at|on|for|from|to|during|until|till|before|after|through|of)\\s+(?:the\\s+|this\\s+|that\\s+|my\\s+|last\\s+|next\\s+|whole\\s+)*(?:${NOT_ONE_TRACK})\\b`, 'gi');
function notOneTrack(message) {
  const said = String(message || '').toLowerCase().replace(PLACE_PHRASE_RE, ' ');
  const word = said.match(new RegExp(`\\b(?:${NOT_ONE_TRACK})\\b`));
  if (!word || /\b(?:it|track|(?:this|that|same) (?:one|thing))\b/.test(said)) return null;
  return /^(?:whole|overall)$/.test(word[0]) ? 'the whole mix' : word[0];
}

// The track "it" means. In a "… then …" chain that is the track of the step before
// (see chainBridge.js); otherwise it is the selected one.
function subjectTrack(bridge) {
  return typeof bridge.getSubjectTrack === 'function' ? bridge.getSubjectTrack() : bridge.getSelectedTrack();
}

// How a step names its track: by position and id, with the name it was shown under, so
// that the action route can tell when that place holds another track by now. `unique`
// lets it follow the track to its new place (a REAPER id is only a position).
async function pinTrack(bridge, track) {
  const name = track.name || '';
  const list = await bridge.listTracks();
  const sameName = ((list && Array.isArray(list.data) && list.data) || []).filter((tr) => (tr.name || '') === name).length;
  const expect = { trackName: name, ...(name && sameName === 1 ? { unique: true } : {}) };
  // A track that an earlier step of the same plan will create has no id or number yet.
  return track.planned ? { expect } : { trackIndex: track.index, trackId: track.id, expect };
}

/**
 * The track a message is about.
 * @param {Object} [options]
 * @param {string} [options.names] - the message without the words that belong to the
 *   command, for working out a name that no track has
 * @param {boolean} [options.placeIsFine] - "the takes for the chorus" may mean the
 *   selected track
 */
// The bridge's words for "REAPER did not answer" (as in workflowService's GONE_AWAY_RE).
const REAPER_GONE_RE = /timed out|failed to write command|not connected/i;
const REAPER_NOT_ANSWERING_MESSAGE = "REAPER isn't answering, so nothing was changed. Check that REAPER is open and the SessionPilot bridge script is running, then try again.";
function reaperNotAnswering() {
  const err = new Error(REAPER_NOT_ANSWERING_MESSAGE);
  err.reaperNotAnswering = true;
  return err;
}

async function targetTrack(bridge, message, options = {}) {
  const text = messageText(message);
  const names = options.names === undefined ? message : options.names;
  // "this/that/current/selected track" always means the selected track. "It" is
  // only a pronoun ("turn the bass down, it's too loud"): named tracks win, and
  // with no name the selected track is used anyway.
  if (/ (this|that|current|selected) track /.test(text)) return bridge.getSelectedTrack();
  const list = await bridge.listTracks();
  // REAPER stopped answering: say so, instead of asking for a selected track
  // (which would wait out a second timeout and give the wrong advice).
  if (list && list.ok === false && REAPER_GONE_RE.test(String((list.errors || [])[0] || list.error || ''))) {
    throw reaperNotAnswering();
  }
  if (list && list.ok && Array.isArray(list.data)) {
    // "mute tracks 3 and 4", "tracks 3 to 5", "track 3, 4": one track at a time.
    // "tracks 1-3", "track 3 & 4", "mute all": also one at a time.
    if (/ (?:tracks? \d+ (?:and|or) (?:track )?\d+|tracks \d+ (?:to|through|thru)? ?\d+) /.test(text)
      || /\btracks?\s+\d+\s*(?:,|&|\+|-|–)\s*(?:track\s+)?\d+(?![\d.])(?!\s*(?:db|decibels?|%|percent))/i.test(spokenTrackNumbers(message))
      || /\b(?:all\s+(?:the\s+)?tracks|every\s+track)\b|\b(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm)\s+(?:(?:everything|all)\s+(?:else|except|but)|all\s+the\s+others)\b|^\s*(?:please\s+)?(?:(?:un)?mute|(?:un)?solo|(?:dis|un)?arm|turn|bring|make|pan|select)\s+(?:(?:up|down)\s+)?(?:all|everything)\b/i.test(String(message || ''))) {
      return { ok: true, data: null, multi: true };
    }
    // "track 3": REAPER's track number (undefined: no number; null: no such track),
    // unless a track is literally named "Track 3".
    const num = text.match(/ tracks? (\d+) /);
    let byNumber;
    if (num && !list.data.some((tr) => String(tr.name || '').toLowerCase().trim() === `track ${num[1]}`)) {
      byNumber = list.data.find((tr) => tr.index === parseInt(num[1], 10) - 1) || null;
    }
    if (byNumber === null) return { ok: true, data: null, noNumber: parseInt(num[1], 10), trackCount: list.data.length };
    const scored = scoreNamedTracks(list.data, text);
    // "turn up the vocal in my headphones": a track named alongside the cue mix
    // means its level in the headphones (a send), which SessionPilot can't set yet.
    if (/ in (?:my |the )?(?:headphones?|headphone mix|cue mix|cans) /.test(text)) {
      const other = scored.find((s) => !/\bcue mix\b|\bheadphone/i.test(String(s.track.name || '')));
      const cueTrack = scored.find((s) => /\bcue mix\b|\bheadphone/i.test(String(s.track.name || '')));
      if (other && cueTrack) return { ok: true, data: null, sendAsk: { track: other.track.name, cue: cueTrack.track.name } };
    }
    // "solo bass and drums": two different tracks named, so one at a time.
    const parts = text.split(/ (?:and|plus) /).filter((part) => part.trim());
    if (parts.length > 1) {
      const tops = parts.map((part) => scoreNamedTracks(list.data, ' ' + part.trim() + ' ')[0]).filter(Boolean);
      if (new Set(tops.map((s) => s.track)).size > 1 && tops.every((s, i) => i === 0 || s.alias !== tops[0].alias)) {
        return { ok: true, data: null, multi: true };
      }
    }
    if (byNumber) {
      // "turn up track 6 to match the lead vocal": the number and a different
      // name disagree, so ask instead of guessing.
      if (!scored.length || scored.some((s) => s.track === byNumber)) return { ok: true, data: byNumber };
      return { ok: true, data: null, conflict: { number: parseInt(num[1], 10), numbered: byNumber.name, named: scored[0].track.name } };
    }
    // "mute the bass, not the drums", "make the adlibs quieter than the lead vocal"
    const second = scored.length ? otherNamedTrack(list.data, message, scored[0].track) : null;
    if (second) return { ok: true, data: null, multi: true, both: [scored[0].track.name, second.name] };
    if (scored.length > 1 && scored[0].score === scored[1].score) {
      const tied = scored.filter((s) => s.score === scored[0].score).map((s) => s.track);
      // "mute the vocals" with Lead Vocal and Vocal Double: a plural means several, so ask.
      const plural = text.includes(' ' + scored[0].alias + 's ');
      const selectedTied = !plural && tied.find((tr) => tr.isSelected);
      if (selectedTied) return { ok: true, data: selectedTied };
      return { ok: true, data: null, ambiguous: tied.map((tr) => tr.name) };
    }
    if (scored.length) return { ok: true, data: scored[0].track };
    // "mute kick" with no Kick track: say so, never fall back to the selected track.
    const unknown = unknownTrackName(names) || leftoverNameWords(names).join(' ');
    if (unknown) return { ok: true, data: null, unknown };
    const group = options.placeIsFine ? null : notOneTrack(names);
    if (group) return { ok: true, data: null, unknown: group, group };
  }
  // No track named: the selected one (or, in a chain, the one the step before used).
  const subject = await subjectTrack(bridge);
  return subject && subject.ok && subject.data ? { ...subject, fromSelection: true } : subject;
}

// "mute the delay on the vocal": the plugin was meant, not the whole track.
function pluginOnly(message, trackName, verb) {
  const fx = (String(message || '').match(/\b(?:reverb|verb|delay|echo|eq|equali[sz]er|compressor|compression|limiter|de-?esser|plug-?in|fx|effects?)\b/i) || [])[0];
  if (!fx || new RegExp(`\\b${fx}\\b`, 'i').test(trackName)) return null;
  return `That would ${verb} all of "${trackName}", not only the ${fx.toLowerCase()}, so nothing was changed. Say "bypass the ${fx.toLowerCase()} on ${trackName}" for the plugin, or "${verb} ${trackName}" for the whole track.`;
}

// "solo off" or "unmute" with no track named, while the selected track is not soloed or
// muted: say which tracks are, instead of changing nothing and reporting it as done.
// Not inside a chain, where an earlier step may change it first.
async function notSwitchedOn(bridge, selected, field, word, undo) {
  if (!selected.fromSelection || typeof bridge.getSubjectTrack === 'function') return null;
  const track = selected.data;
  if (!track || track.planned || track[field] !== false) return null;
  const list = await bridge.listTracks();
  const on = ((list && Array.isArray(list.data) && list.data) || []).filter((tr) => tr[field] === true);
  const name = track.name || 'Track ' + (track.index + 1);
  if (!on.length) return `Nothing is ${word}, so nothing was changed.`;
  const names = on.map((tr) => `"${tr.name}"`);
  const which = names.length === 1 ? `${names[0]} is` : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are`;
  return `"${name}" isn't ${word}; ${which}. Nothing was changed. Say "${undo} ${on[0].name}" to change it.`;
}

// "unmute … mute …" in one breath, about one track.
function onOrOff(trackName, on, off) {
  return `Do you want "${trackName}" ${on} or ${off}? I read both, so nothing was changed.`;
}

function whichTrackReply(selected) {
  if (selected.sendAsk) {
    return `Do you mean "${selected.sendAsk.track}" only in your headphones? That is its send to "${selected.sendAsk.cue}", which SessionPilot can't change yet; set it in REAPER's routing window. To change the whole headphone mix, say "headphones louder".`;
  }
  if (selected.both) return `You named "${selected.both[0]}" and "${selected.both[1]}". I change one track at a time, so nothing was changed. Which one first?`;
  if (selected.multi) return 'I change one track at a time. Which track first?';
  if (selected.conflict) {
    const c = selected.conflict;
    return `Track ${c.number} is "${c.numbered}", but you also said "${c.named}". Which one should I change?`;
  }
  if (selected.noNumber) {
    return `There is no track ${selected.noNumber}: this session has ${selected.trackCount} track${selected.trackCount === 1 ? '' : 's'}.`;
  }
  if (selected.unknown && /\b(?:click|metronome)\b/.test(selected.unknown)) {
    return "The click is REAPER's metronome, not a track. Change its volume in REAPER's metronome settings (Options > Metronome).";
  }
  if (selected.unknown && /\b(?:headphones?|cue)\b/.test(selected.unknown)) {
    return 'There is no headphone cue mix track yet. Say "set up a headphone mix" to create one.';
  }
  if (selected.group) {
    return `"${selected.group}" isn't a track, so nothing was changed. Name the track you mean, or select one and say "this track".`;
  }
  if (selected.unknown) {
    return `I don't see a track called "${selected.unknown}". Say a track's name, or select one and say "this track".`;
  }
  return `Which track do you mean: ${selected.ambiguous.map((n) => `"${n}"`).join(' or ')}?`;
}

// "turn the click up" with no Click track: the word the user named, so the
// selected track is not changed by mistake. Null when no name was given.
const NOT_TRACK_NAMES = new Set('volume fader faders level levels gain mix pan panning track tracks way selected current same whole overall sound signal output input one thing top bottom end start beginning chorus verse bridge hook intro outro song session project take takes region loop bar bars beat left right middle center centre rest other others bit little lot'.split(' '));
function unknownTrackName(message) {
  const re = /\b(?:the|my)\s+([a-z][a-z0-9'-]*)/gi;
  let m;
  while ((m = re.exec(String(message || ''))) !== null) {
    const word = m[1].toLowerCase();
    if (!NOT_TRACK_NAMES.has(word)) return word;
  }
  return null;
}

// "rename track 2 to bass", "rename the bass as sub", "rename track 2 "Lead Vox"",
// "rename track 2 bass": { target, name }. The new name is never the target.
function parseRename(message) {
  const text = spokenTrackNumbers(String(message || '')).trim();
  const m = text.match(/^(?:please\s+)?rename\s+(.*)$/i);
  if (!m) {
    const c = text.match(/call\s*(?:it|this|that|the\s*track)\s+["“']?(.+?)["”']?\s*$/i);
    return { target: '', name: c ? c[1].trim() : '' };
  }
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

// A sentence that opens by asking for a marker is about that marker, whatever words
// its name holds: "add marker guitar solo" names a marker, it does not solo the guitar.
// Only the opening words decide ("solo the guitar" and "mute the marker track" are
// untouched). The voice router has the same rule (public/modules/voiceRouter.js).
//   insert: "add marker X", "drop a marker called X", "marker here called X"
//   goto:   "go to marker X"
//   edit:   "delete marker 3", "move marker 2 to bar 40", "make marker 2 red", "clear all
//           markers". The rules can't change an existing marker: they say so, and never
//           add a new one instead.
//   other:  "add a region called X", "name the marker X". The rules can't do these,
//           and they are not track commands either.
const MARKER_LEAD_IN = '^\\s*(?:(?:ok(?:ay)?|so|hey|and|now|alright|well|um+|uh+)\\b[\\s,.!-]*)*(?:please\\s+)?(?:(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?)?(?:just\\s+)?';
// "set" and "make" add a marker only with "a"/"new" ("set a marker", "make a new marker"):
// "set marker 3 to chorus" and "make marker 2 red" are edits.
const MARKER_MAKE = '(?:(?:add|drop|place|put|insert|create)\\s+(?:me\\s+)?(?:(?:a|an|another|one\\s+more)\\s+)?(?:new\\s+)?|(?:set|make)\\s+(?:me\\s+)?(?:(?:a|an|another|one\\s+more)\\s+(?:new\\s+)?|new\\s+))';
// "add a marker track" is about a track, not a marker.
const MARKER_INSERT_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:${MARKER_MAKE}marker\\b(?!\\s+tracks?\\b)|marker\\s+(?:here\\s+)?(?:called|named)\\s)`, 'i');
const MARKER_GOTO_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:go|jump)\\s*to\\s*marker\\s+\\S`, 'i');
const MARKER_OTHER_LEAD_RE = new RegExp(`${MARKER_LEAD_IN}(?:${MARKER_MAKE}region\\b|(?:rename|name|call)\\s+(?:(?:the|this|that|my|a)\\s+)?(?:last\\s+|next\\s+)?(?:marker|region)\\b(?!\\s+tracks?\\b))`, 'i');
// A change to a marker that exists: a changing word, then at most two words, then "marker(s)".
// Anywhere in the sentence, but never "marker track" (a track) or "move to marker 2".
const MARKER_EDIT_DET = '(?:(?:the|this|that|my|these|those|all(?:\\s+(?:of\\s+)?the)?|every|each)\\s+)?(?:[\\w\'-]+\\s+){0,2}?';
const MARKER_EDIT_RE = new RegExp(
  `\\b(?:(?:delete|remove|clear|erase|get\\s+rid\\s+of|move|shift|drag|nudge|slide|rename|relabel|recolou?r|colou?r|edit|change|update)\\s+(?!to\\b)` +
  `|(?:set|make)\\s+(?!(?:me\\s+)?(?:a|an|another|one\\s+more|new)\\b))${MARKER_EDIT_DET}markers?\\b(?!\\s+tracks?\\b)`, 'i');
const MARKER_EDIT_REPLY = "I can add a marker or go to one, but I can't move, rename, recolour or delete markers yet. Please do that in REAPER for now.";
function markerLead(message) {
  const text = String(message || '');
  if (MARKER_INSERT_LEAD_RE.test(text)) return 'insert';
  if (MARKER_GOTO_LEAD_RE.test(text)) return 'goto';
  if (MARKER_EDIT_RE.test(text)) return 'edit';
  if (MARKER_OTHER_LEAD_RE.test(text)) return 'other';
  return null;
}

function classifyIntent(message) {
  // "don't mute the bass", "do not arm it": a negative is never a command.
  if (/^\s*(?:please\s+)?(?:don'?t|dont|do\s+not|never)\b/i.test(String(message || ''))) return null;
  let workflowMatch = null;
  const question = isQuestion(message);
  const lead = question ? null : markerLead(message);
  if (lead === 'insert') return INTENT_PATTERNS.find((e) => e.intent === 'insert_marker');
  if (lead === 'goto') return INTENT_PATTERNS.find((e) => e.intent === 'goto_marker');
  if (lead === 'edit') return INTENT_PATTERNS.find((e) => e.intent === 'marker_edit');
  if (lead === 'other') return null;
  for (const entry of INTENT_PATTERNS) {
    // A question gets advice only: skip every intent that would change the session.
    if (question && entry.actionType !== 'advice') continue;
    if (entry.skipIf && entry.skipIf(message)) continue;
    for (const pattern of entry.patterns) {
      if (pattern.test(message)) {
        workflowMatch = entry;
        break;
      }
    }
    if (workflowMatch) break;
  }

  // A structured preference should be saved rather than executed when it either
  // collides with a punch-in workflow keyword ("I punch in by region" would
  // otherwise run the punch-in workflow) or when nothing else matched at all
  // ("my genre is R&B"). It must NOT hijack a real command that merely contains
  // a preference-like token — e.g. "scale in octave 3" stays create_scale_run.
  const { parsePreference } = require('./preferenceParser');
  const pref = parsePreference(message);
  // A sentence that starts "remember that ..." is always something to save, whatever
  // command words follow ("remember that I comp then tune").
  if (pref && /^\s*(?:please\s+)?remember\s+that\b/i.test(message)) {
    return INTENT_PATTERNS.find((e) => e.intent === 'remember_preference') || workflowMatch;
  }
  if (pref && pref.field !== 'notes') {
    const punchCollision =
      workflowMatch &&
      (workflowMatch.intent === 'prepare_punch_in' || workflowMatch.intent === 'quick_punch_loop') &&
      pref.field === 'punchInStyle';
    // "My hook workflow is comp then tune" states a preference; the words after
    // "is" (comp, tune, punch...) must not start those workflows.
    const declaredHookWorkflow =
      pref.field === 'hookWorkflow' &&
      /^\s*(?:remember\s+that\s+)?my\s+(?:hook|chorus)\s+workflow\s+is\b/i.test(message);
    if (!workflowMatch || punchCollision || declaredHookWorkflow) {
      return INTENT_PATTERNS.find((e) => e.intent === 'remember_preference') || workflowMatch;
    }
  }

  return workflowMatch;
}

// "a midi track with Serum": the plugin to load on it. "with C major chords", "with my
// keyboard" and "with a synth" name no plugin.
function midiTrackInstrument(message) {
  const match = message.match(/\bmidi\s*track\b.*?\b(?:with|using)\s+["']?(.+?)["']?(?=\s+(?:on|and|then|at|for|to|in|called|named)\b|[,.!?]|\s*$)/i);
  if (!match) return null;
  const name = match[1]
    .replace(/^(?:(?:an?|the|some|my|no)\s+)+/i, '')
    .replace(/(?:^|\s+)(?:synth|synthesi[sz]er|plug-?in|vsti?|instrument)s?$/i, '')
    .trim();
  if (!name || /\b(?:notes?|chords?|melod(?:y|ies)|beats?|patterns?|scales?|progressions?|riffs?|arp\w*|bars?|names?|colou?rs?|monitoring|inputs?|outputs?|channels?|keyboard|controller|volume|pan)\b/i.test(name)) return null;
  return name;
}

// MIDI notes belong on a MIDI or instrument track. With an audio track selected
// (or none), plan a new MIDI track first: createMidiTrack selects the track it
// makes, so the insertMidiNotes that follows lands there and not among audio takes.
function midiTarget(selected, newTrackName) {
  const track = selected && selected.ok && selected.data ? selected.data : null;
  if (track && (track.trackType === 'midi' || track.trackType === 'instrument')) {
    return {
      useSelected: true,
      track,
      trackDesc: `on "${track.name || 'Track ' + track.index}"`,
      actions: []
    };
  }
  return {
    useSelected: false,
    trackDesc: `on a new MIDI track ("${newTrackName}")`,
    actions: [{
      type: 'createMidiTrack',
      args: { name: newTrackName },
      label: `Create MIDI track "${newTrackName}"`,
      requiresConfirmation: false
    }]
  };
}

// "the compressor" should find "ReaComp" or "VST: ReaComp (Cockos)".
const FX_WORD_STEMS = [
  [/^comp(?:ressor|ression)?$/, /comp/],
  [/^(?:eq|equali[sz]er)$/, /eq/],
  [/^(?:delay|echo)$/, /delay|echo/],
  [/^(?:reverb|verb)$/, /verb/],
  [/^limiter$/, /limit/],
  [/^de-?esser$/, /de-?ess/]
];
function fxNameMatches(fxName, wanted) {
  const name = String(fxName || '').toLowerCase();
  const word = String(wanted || '').trim().toLowerCase();
  if (!name || !word) return false;
  if (name.includes(word)) return true;
  const stem = FX_WORD_STEMS.find(([said]) => said.test(word));
  return !!stem && stem[1].test(name);
}

// "threshold" should find "Thresh"; "frequency" should find "Band 1 Freq".
const PARAM_WORD_STEMS = { threshold: 'thresh', frequency: 'freq', resonance: 'reso', feedback: 'feedb' };
function paramNameMatches(paramName, wanted) {
  const name = String(paramName || '').toLowerCase();
  const word = String(wanted || '').trim().toLowerCase();
  if (!name || !word) return false;
  return name.includes(word) || name.includes(PARAM_WORD_STEMS[word] || word);
}

// "verse 1 at bar 9, chorus at 25, the second verse at bar 41": each section and its bar. A
// section's own number is part of its name, never the bar.
const SECTION_AT_BAR = new RegExp(
  `(?:\\b(${ORDINAL})\\s+)?\\b(${SECTION})(?:\\s*(${NUMBER})\\b)?`
  + '\\s*[:=,-]?\\s*(?:(?:is|starts?|begins?)\\s+)?(?:(?:at|on|from)\\s+(?:bar\\s*)?|bar\\s*)(\\d+)\\b', 'gi');
const SECTION_THEN_BAR = new RegExp(`\\b(${SECTION})\\s*(\\d+)\\b`, 'gi');
function readSectionBars(message) {
  const said = [...String(message).matchAll(SECTION_AT_BAR)]
    .map(([, ordinal, section, number, bar]) => ({ name: sectionName(section, number || ordinal), startBar: Math.max(1, parseInt(bar, 10)) }));
  if (said.length || /\b(?:at|bars?)\b/i.test(message)) return said;
  // "verse 9, chorus 25, bridge 33": a plain list of bars goes up and past the numbers a
  // section has. "Verse 1, chorus 1, verse 2" gives no bars at all.
  const list = [...String(message).matchAll(SECTION_THEN_BAR)].map(([, name, bar]) => ({ name, startBar: parseInt(bar, 10) }));
  const rising = list.every((section, i) => section.startBar >= 1 && (i === 0 || section.startBar > list[i - 1].startBar));
  return list.length && rising && list[list.length - 1].startBar > 4 ? list : [];
}

// Where "play from the chorus" or "start recording at bar 9" should start: { bar }, { name }
// or { start: true }; { unread: true } when a place was named but not understood; null when
// none was named.
const PLACE_BAR = /\b(?:from|at|on|starting|play(?:\s*back)?)\s+(?:the\s+)?bars?\s*(\d+)(?:\s*(?:to|-|–|through|until)\s*(?:bar\s*)?(\d+))?/i;
const PLACE_SECTION = new RegExp(`\\b(?:from|at|on|play(?:\\s*back)?)\\s+(?:me\\s+)?(?:the\\s+)?(?:(${ORDINAL})\\s+)?(${SECTION})${AFTER_NAME}(?![a-z])`, 'i');
function transportPlace(message) {
  const said = String(message || '').replace(/[\s.!?]+$/, '').replace(/\s+(?:please|now|for me)$/i, '');
  if (/\b(?:from|at)\s+(?:the\s+)?(?:very\s+)?(?:top|start|beginning)\b/i.test(said)) return { start: true };
  const bars = said.match(PLACE_BAR);
  if (bars && parseInt(bars[1], 10) >= 1) return { bar: parseInt(bars[1], 10), endBar: bars[2] ? parseInt(bars[2], 10) : null };
  const marker = said.match(/\b(?:from|at)\s+(?:the\s+)?marker\s+["']?(.+?)["']?$/i);
  if (marker) return { name: marker[1] };
  const section = said.match(PLACE_SECTION);
  if (section) return { name: sectionName(section[2], section[3] || section[1]) };
  const elsewhere = /\b(?:from|at)\s+(?!(?:here|there|this|where\s+(?:i|we|it)|(?:the\s+)?(?:current|cursor|edit|play))\b)/i;
  return elsewhere.test(said) || new RegExp(`\\b(?:last|final|next|previous)\\s+(?:${SECTION})\\b`, 'i').test(said) ? { unread: true } : null;
}

// Play or record from a place: the cursor goes there first, and the reply says so.
function startAt(place, type, baseContext) {
  const doing = type === 'play' ? 'playback' : 'recording';
  if (place.unread) {
    return buildResponse(`I didn't catch where to start, so nothing was started. Say a bar or a section you have marked, like "${type} from bar 17" or "${type} from the chorus".`, [], 'advice', baseContext);
  }
  const go = place.start
    ? { type: 'goToStart', args: {}, label: 'Go to project start' }
    : place.bar
      ? { type: 'goToPosition', args: { bar: place.bar }, label: `Go to bar ${place.bar}` }
      : { type: 'goToMarker', args: { name: place.name }, label: `Go to "${place.name}"` };
  const where = place.start ? 'the top' : place.bar ? `bar ${place.bar}` : `"${place.name}"`;
  const started = `${type === 'play' ? 'Playback' : 'Recording'} started${place.name ? ' there' : ` from ${where}`}.`;
  const noEnd = place.endBar ? ` It does not stop at bar ${place.endBar} by itself.` : '';
  return buildResponse(
    `I'll go to ${where} and start ${doing}.${noEnd}${type === 'record' ? ' Make sure your tracks are armed!' : ''}`,
    [
      { ...go, riskLevel: 'low', requiresConfirmation: false },
      { type, args: {}, label: `Start ${doing}`, riskLevel: 'low', requiresConfirmation: false }
    ],
    'safe_action',
    { ...baseContext, doneMessage: started }
  );
}

// "Mute the bass for the chorus": mute and solo hold for the whole song, so that is not
// something to do at once. (A track that is called after a section is a track.)
const ONE_PART = new RegExp(`\\b(?:for|in|on|during|through|throughout|over|until|till)\\s+(?:the\\s+|this\\s+|that\\s+)?(?:(?:${ORDINAL}|last|next|whole)\\s+)?(${SECTION.replace('|solo', '')})\\b|\\b(?:for|in|during|from|at|until|till)\\s+bars?\\s*\\d+`, 'i');
async function onlyOnePart(bridge, message, word, baseContext) {
  const part = String(message || '').match(ONE_PART);
  if (!part) return null;
  if (part[1]) {
    const list = await bridge.listTracks();
    const named = new RegExp(`\\b${part[1]}`, 'i');
    if (list && Array.isArray(list.data) && list.data.some((track) => named.test(String(track.name || '')))) return null;
  }
  return buildResponse(`I can only ${word} a track for the whole song, not for one part of it, so nothing was changed. For one part, draw a mute envelope in REAPER. To ${word} it everywhere, leave the part out.`, [], 'advice', baseContext);
}

/**
 * Extract relevant arguments from the message text based on intent.
 */
function extractArgs(message, intent) {
  switch (intent) {
    case 'prepare_punch_in': {
      // Parse bar numbers from "bars X to Y" or "bar X-Y"
      const rangeMatch = message.match(/bars?\s*(\d+)\s*(?:to|-)\s*(\d+)/i);
      if (rangeMatch) {
        let startBar = parseInt(rangeMatch[1], 10);
        let endBar = parseInt(rangeMatch[2], 10);
        if (startBar < 1) startBar = 1;
        if (endBar < 1) endBar = 1;
        if (startBar > endBar) { const tmp = startBar; startBar = endBar; endBar = tmp; }
        return { startBar, endBar };
      }
      const singleMatch = message.match(/bar\s*(\d+)/i);
      if (singleMatch) {
        return { startBar: parseInt(singleMatch[1], 10) };
      }
      return {};
    }

    case 'rename_track': {
      const { name } = parseRename(message);
      return name ? { name } : {};
    }

    case 'create_track': {
      // Extract track name from patterns like 'create a track called X' or 'new track "X"'
      const calledMatch = message.match(/\btrack\s*(?:called|named)\s*["']?(.+?)["']?\s*$/i);
      if (calledMatch) return { name: calledMatch[1].trim() };
      const quotedMatch = message.match(/(?:create|new|add)\s*(?:a\s*)?track\s*["'](.+?)["']/i);
      if (quotedMatch) return { name: quotedMatch[1] };
      // "create track Harmony", as the Help window shows it. "create a track for the
      // bass" or "add a track here" describes the track; it doesn't name it.
      const plainMatch = message.match(/^\s*(?:please\s+)?(?:create|add|new)\s+(?:(?:an?|another|one\s+more)\s+)?(?:(?:new|empty|blank|audio|mono|stereo)\s+)*track\s+(?!(?:for|to|with|and|here|please|now|under|below|above|before|after|in|on|at|from|then|that|so)\b)(.+?)[\s.!?]*$/i);
      if (plainMatch) {
        const name = plainMatch[1].replace(/\s+(?:please|now|for me)$/i, '').trim();
        if (name) return { name };
      }
      return {};
    }

    case 'insert_marker': {
      // "at bar 12" / "on bar 12" says where; it is not part of the name
      const out = {};
      const barMatch = message.match(/\b(?:at|on|to)\s+bar\s*(\d+)\b/i);
      if (barMatch && parseInt(barMatch[1], 10) >= 1) out.bar = parseInt(barMatch[1], 10);
      const text = message.replace(/\s*\b(?:at|on|to)\s+bar\s*\d+\b/i, '').replace(/\s*\b(?:here|at\s+the\s+cursor)\b/i, '').trim();
      // Extract marker name
      const namedMatch = text.match(/marker\s*(?:called|named|:)?\s*["'](.+?)["']/i);
      if (namedMatch) return { ...out, name: namedMatch[1] };
      const labelMatch = text.match(/(?:drop\s*(?:a\s*)?)?marker\s+(?:called\s+|named\s+)?(.+)/i);
      if (labelMatch && labelMatch[1].trim()) return { ...out, name: labelMatch[1].trim() };
      return out;
    }

    case 'mark_song_structure': {
      const sections = readSectionBars(message);
      return sections.length > 0 ? { sections } : {};
    }

    case 'session_notes': {
      // Extract note text from the message
      const notePatterns = [
        /(?:session\s*note|add\s*(?:a\s*)?note|note\s*(?:here|at))[:\s]+["']?(.+?)["']?\s*$/i,
        /(?:mark\s*this|remember\s*this|flag\s*this|bookmark)[:\s]+["']?(.+?)["']?\s*$/i
      ];
      for (const pat of notePatterns) {
        const noteMatch = message.match(pat);
        if (noteMatch && noteMatch[1]) return { note: noteMatch[1].trim() };
      }
      return {};
    }

    case 'quick_punch_loop': {
      // Parse bar range like "bars X to Y" or "bar X-Y", and optional pre-roll
      const args = {};
      const rangeMatch = message.match(/bars?\s*(\d+)\s*(?:to|-)\s*(\d+)/i);
      if (rangeMatch) {
        args.startBar = parseInt(rangeMatch[1], 10);
        args.endBar = parseInt(rangeMatch[2], 10);
        if (args.startBar < 1) args.startBar = 1;
        if (args.endBar < 1) args.endBar = 1;
        if (args.startBar > args.endBar) { const tmp = args.startBar; args.startBar = args.endBar; args.endBar = tmp; }
      } else {
        const singleMatch = message.match(/bar\s*(\d+)/i);
        if (singleMatch) {
          args.startBar = parseInt(singleMatch[1], 10);
        }
      }
      // Extract pre-roll beats if mentioned, e.g. "2 beat pre-roll" or "pre-roll 4 beats"
      const preRollMatch = message.match(/(\d+)\s*beats?\s*pre-?roll|pre-?roll\s*(?:of\s*)?(\d+)\s*beats?/i);
      if (preRollMatch) {
        args.preRollBeats = parseInt(preRollMatch[1] || preRollMatch[2], 10);
      }
      return args;
    }

    case 'set_volume': {
      message = spokenTrackNumbers(message).replace(/\btracks?\s+\d+\b/gi, 'track'); // "track 3" is a name, not an amount
      message = message.replace(new RegExp(`\\bminus\\s+(${NUMBER_WORD_ALT})\\b`, 'gi'), (all, w) => `-${TRACK_NUMBER_WORDS[w.toLowerCase()]}`);
      // Parse volume like "volume 80%", "volume to 0.5", "turn up", "louder"
      // "80%", "80 percent" and a bare "volume 80" are percentages; "volume 0.5" is a gain.
      // Never more than 200% (+6 dB) from a chat message.
      const clampVol = (v) => Math.max(0, Math.min(2, v));
      // "3 dB", "-6 dB", "minus 6 decibels": a level in decibels (0 dB = unity gain).
      const dbMatch = message.match(/(-|minus\s+)?(\d+(?:\.\d+)?)\s*(?:db|decibels?)\b/i);
      if (dbMatch) {
        const n = parseFloat(dbMatch[2]);
        if (dbMatch[1]) return { volume: clampVol(Math.pow(10, -n / 20)) }; // "-6 dB": a level
        const absolute = /\b(to|at)\s+\d+(?:\.\d+)?\s*(?:db|decibels?)\b/i.test(message);
        const down = /\b(down|cut|lower|drop|reduce|decrease|quieter|softer|pull|dip|trim|attenuate|tame)\b/i.test(message);
        const up = /\b(up|boost|raise|increase|louder|push|add)\b/i.test(message);
        // "turn the vocal down 3 dB" / "boost the bass 2 dB": a change from the current level
        if (!absolute && (down || up)) return { volumeDeltaDb: down ? -n : n };
        return { volume: clampVol(Math.pow(10, n / 20)) };
      }
      const pctMatch = message.match(/(\d+(?:\.\d+)?)\s*(?:%|percent\b)/i);
      if (pctMatch) return { volume: clampVol(parseFloat(pctMatch[1]) / 100) };
      const negMatch = message.match(/(?:\bto|\bat|volume|level|fader)\s*(-\s?\d+(?:\.\d+)?)(?!\s*(?:%|percent))/i);
      if (negMatch) return { volume: clampVol(Math.pow(10, parseFloat(negMatch[1].replace(/\s/g, '')) / 20)) }; // "-6": dB
      const numMatch = message.match(/volume\s*(?:to\s*)?(\d+(?:\.\d+)?)/i);
      if (numMatch) {
        const n = parseFloat(numMatch[1]);
        if (n > 2 && n <= 12) return { askUnit: n }; // "volume 6": 6% or +6 dB?
        return { volume: clampVol(n > 2 ? n / 100 : n) };
      }
      // "set track 2 to 6", "set the bass to 80": the same reading as "volume N"
      const toMatch = message.match(/^\s*(?:please\s+)?set\b.*\b(?:to|at)\s+(\d+(?:\.\d+)?)\s*$/i);
      if (toMatch) {
        const n = parseFloat(toMatch[1]);
        if (n > 2 && n <= 12) return { askUnit: n };
        return { volume: clampVol(n > 2 ? n / 100 : n) };
      }
      if (/\btoo\s+(?:loud|hot)\b/i.test(message)) return { volumeDelta: -0.1 };
      if (/\b(up|louder|raise|boost|increase)\b/i.test(message)) return { volumeDelta: 0.1 };
      if (/\b(down|quieter|softer|dip|tame|attenuate|lower|reduce|decrease)\b/i.test(message)) return { volumeDelta: -0.1 };
      return {};
    }

    case 'set_pan': {
      message = spokenTrackNumbers(message).replace(/\btracks?\s+\d+\b/gi, 'track'); // "track 2" is a name, not an amount
      // Parse pan like "pan left", "pan right", "pan center", "pan -0.5", "pan 50% left"
      const after = message.match(/\b(left|right)\s*(?:by\s+|to\s+)?(\d+)\s*(?:%|percent\b|[\s.!]*$)/i); // "left 30%", "left 30"
      // "30% left", "30 percent right", "30 left"
      const pctPanMatch = message.match(/(\d+)\s*(?:%|percent\b)?\s*(?:to\s+the\s+)?(left|right)/i) || (after && [after[0], after[2], after[1]]);
      if (pctPanMatch) {
        const val = Math.min(1, parseInt(pctPanMatch[1], 10) / 100);
        return { pan: pctPanMatch[2].toLowerCase() === 'left' ? -val : val };
      }
      if (/\bcenter\b|\bcentre\b|\bmiddle\b/i.test(message)) return { pan: 0 };
      if (/\b(?:slightly|a\s+(?:little|bit|touch|tad|hair)|little|a\s+little\s+bit|nudge)\b/i.test(message) && /\b(left|right)\b/i.test(message)) {
        return { panDelta: /\bleft\b/i.test(message) ? -0.2 : 0.2 };
      }
      // "move/shift the bass right" without "hard": halfway, not all the way
      if (/^\s*(?:please\s+)?(?:move|shift)\b/i.test(message) && !/\b(?:hard|all the way|fully|completely)\b/i.test(message) && /\b(left|right)\b/i.test(message)) {
        return { pan: /\bleft\b/i.test(message) ? -0.5 : 0.5 };
      }
      if (/\bleft\b/i.test(message)) return { pan: -1.0 };
      if (/\bright\b/i.test(message)) return { pan: 1.0 };
      const numPan = message.match(/pan\s*(?:to\s*)?(-?\d+(?:\.\d+)?)/i);
      if (numPan) {
        const n = parseFloat(numPan[1]);
        return { pan: Math.max(-1, Math.min(1, Math.abs(n) > 1 ? n / 100 : n)) };
      }
      return {};
    }

    case 'transport_play':
    case 'transport_stop':
    case 'transport_pause':
    case 'transport_record':
    case 'transport_goto_start':
    case 'transport_goto_end':
    case 'comp_takes':
    case 'setup_headphone_mix': {
      const hpArgs = {};
      // Parse reverb type: "reverb ReaDelay", "with Valhalla", "use ReaVerbate"
      const reverbMatch = message.match(/(?:reverb|with|use)\s+["']?([A-Z][A-Za-z0-9_-]+)["']?/);
      if (reverbMatch) hpArgs.reverb = reverbMatch[1];
      // Parse volume: "at -3dB", "volume 50%", "cue level 0.3"
      const hpPctMatch = message.match(/(\d+)\s*%/);
      if (hpPctMatch) hpArgs.volume = parseInt(hpPctMatch[1], 10) / 100;
      const hpDbMatch = message.match(/-(\d+)\s*dB/i);
      if (hpDbMatch && !hpPctMatch) hpArgs.volume = Math.pow(10, -parseInt(hpDbMatch[1], 10) / 20);
      return hpArgs;
    }

    case 'rough_mix': {
      const rmArgs = {};
      // Parse lead volume: "lead at -2dB", "lead at 80%"
      const leadPct = message.match(/lead\s*(?:at|to)?\s*(\d+)\s*%/i);
      if (leadPct) rmArgs.leadVolume = parseInt(leadPct[1], 10) / 100;
      const leadDb = message.match(/lead\s*(?:at|to)?\s*-(\d+)\s*dB/i);
      if (leadDb && !leadPct) rmArgs.leadVolume = Math.pow(10, -parseInt(leadDb[1], 10) / 20);
      // Parse double pan: "pan doubles hard", "doubles wide", "doubles 80%"
      if (/\b(hard|wide|full)\b/i.test(message)) rmArgs.doublePan = 1.0;
      const dblPct = message.match(/doubles?\s*(?:at|to)?\s*(\d+)\s*%/i);
      if (dblPct) rmArgs.doublePan = parseInt(dblPct[1], 10) / 100;
      // Parse adlib volume: "adlibs at -6dB", "adlibs at 50%"
      const adPct = message.match(/adlib\s*(?:at|to)?\s*(\d+)\s*%/i);
      if (adPct) rmArgs.adlibVolume = parseInt(adPct[1], 10) / 100;
      const adDb = message.match(/adlib\s*(?:at|to)?\s*-(\d+)\s*dB/i);
      if (adDb && !adPct) rmArgs.adlibVolume = Math.pow(10, -parseInt(adDb[1], 10) / 20);
      return rmArgs;
    }

    case 'create_chord_progression': {
      const cpArgs = {};
      // Strip note-duration / velocity modifiers first so a trailing clause like
      // "with half notes" isn't mistaken for the "with <chords>" delimiter
      // (e.g. "write chords Dm7, G7, Cmaj7 with half notes"). Duration/velocity
      // are parsed separately below, off the original message.
      const chordText = message
        .replace(/\b(?:with|in|as|using)\s+(?:whole|half|quarter|eighth|sixteenth)\s*notes?\b/gi, ' ')
        .replace(/\b(?:whole|half|quarter|eighth|sixteenth)\s*notes?\b/gi, ' ')
        .replace(/\b\d+\s*beats?\s*(?:per|each)?\b/gi, ' ')
        .replace(/\b(?:soft|loud|velocity\s+\d+)\b/gi, ' ')
        // "in octave 3" is read separately below; it is not part of the last chord's name
        .replace(/[,\s]*\b(?:in|at|on)?\s*(?:the\s+)?octave\s*\d\b/gi, ' ');
      // Extract chord names: prefer "with/using" as delimiter, fall back to "chords:" or generic
      const withMatch = chordText.match(/(?:with|using)\s+(.+)/i);
      const colonMatch = !withMatch && chordText.match(/(?:chords?|progression)\s*[:]\s*(.+)/i);
      const chordSection = withMatch || colonMatch;
      if (chordSection) {
        const raw = chordSection[1]
          .replace(/\band\b/gi, ',')
          .replace(/\bthen\b/gi, ',')
          .split(/[,]+/)
          .map(s => s.trim())
          .filter(Boolean);
        cpArgs.chordNames = raw;
      } else {
        // Find chord-like tokens anywhere in the message.
        // Matched case-sensitively (uppercase A-G root + lowercase quality, e.g.
        // "Am", "Cmaj7") so the English article "a" in phrases like "write a
        // chord progression C Am F G" is not mistaken for an A chord.
        const chordPattern = /\b([A-G][#b]?\s*(?:maj|min|m|dim|aug|sus|add|dom|7|9|11|13|major|minor|diminished|augmented|suspended)*(?:\d*)?)\b/g;
        const found = [];
        let m;
        while ((m = chordPattern.exec(chordText)) !== null) {
          found.push(m[1].trim());
        }
        if (found.length > 0) cpArgs.chordNames = found;
      }
      // Beats per chord
      const bpcMatch = message.match(/(\d+)\s*beats?\s*(per|each)/i);
      if (bpcMatch) cpArgs.beatsPerChord = parseInt(bpcMatch[1], 10);
      if (/whole\s*notes?/i.test(message)) cpArgs.beatsPerChord = 4;
      if (/half\s*notes?/i.test(message)) cpArgs.beatsPerChord = 2;
      if (/quarter\s*notes?/i.test(message)) cpArgs.beatsPerChord = 1;
      // Octave
      const octMatch = message.match(/octave\s*(\d)/i);
      if (octMatch) cpArgs.octave = parseInt(octMatch[1], 10);
      // Velocity
      if (/\bsoft\b|\bquiet\b|\bpiano\b/i.test(message)) cpArgs.velocity = 60;
      if (/\bloud\b|\bhard\b|\bforte\b/i.test(message)) cpArgs.velocity = 120;
      const velMatch = message.match(/velocity\s*(\d+)/i);
      if (velMatch) cpArgs.velocity = parseInt(velMatch[1], 10);
      return cpArgs;
    }

    case 'create_scale_run': {
      const srArgs = {};
      // Normalize sharp/flat words before extraction (keep trailing space for regex)
      const normalizedMsg = message.replace(/\s*\bsharp\b/gi, '#').replace(/\s*\bflat\b/gi, 'b');
      // Extract scale name: "C major scale", "A minor pentatonic", "D dorian"
      // Note letter MUST be followed by a scale quality keyword to avoid matching "a" as article
      const scaleMatch = normalizedMsg.match(
        /\b([A-Ga-g][#b]?)\s+(minor\s*pentatonic|major\s*pentatonic|harmonic\s*minor|melodic\s*minor|whole\s*tone|major|minor|pentatonic|blues|chromatic|dorian|mixolydian|lydian|phrygian|locrian|aeolian|ionian|bebop)/i
      );
      if (scaleMatch) {
        srArgs.root = scaleMatch[1].charAt(0).toUpperCase() + scaleMatch[1].slice(1);
        srArgs.scaleType = scaleMatch[2].trim();
        srArgs.scaleName = `${srArgs.root} ${srArgs.scaleType}`;
      }
      const octMatch = message.match(/octave\s*(\d)/i);
      if (octMatch) srArgs.octave = parseInt(octMatch[1], 10);
      const bpnMatch = message.match(/(\d+)\s*beats?\s*(per|each)\s*note/i);
      if (bpnMatch) srArgs.beatsPerNote = parseInt(bpnMatch[1], 10);
      return srArgs;
    }

    case 'insert_midi_notes': {
      const mnArgs = {};
      const notePattern = /\b([A-G][#b]?\d)\b/gi;
      const found = [];
      let m;
      while ((m = notePattern.exec(message)) !== null) {
        found.push(m[1]);
      }
      if (found.length > 0) mnArgs.noteNames = found;
      return mnArgs;
    }

    case 'create_midi_track': {
      const instrument = midiTrackInstrument(message);
      const quotedName = message.match(/\b(?:called|named)\s*["'](.+?)["']/i);
      if (quotedName) return { name: quotedName[1].trim(), ...(instrument ? { instrument } : {}) };
      if (instrument) {
        const calledMatch = message.match(/\b(?:called|named)\s+(.+?)(?:\s+(?:with|using)\b.*)?$/i);
        return { ...(calledMatch ? { name: calledMatch[1].trim() } : {}), instrument };
      }
      const nameMatch = message.match(/(?:midi\s*track|track)\s*(?:called|named)\s*["']?(.+?)["']?\s*$/i);
      if (nameMatch) return { name: nameMatch[1].trim() };
      const quotedMatch = message.match(/["'](.+?)["']/);
      if (quotedMatch) return { name: quotedMatch[1] };
      return {};
    }

    case 'create_instrument_track': {
      const args = {};
      // Extract instrument/synth name: "add a synth called ReaSynth" or "instrument track with Kontakt"
      const instrMatch = message.match(/(?:with|using|called|named|load)\s*["']?([A-Z][A-Za-z0-9_ -]+)["']?/i);
      if (instrMatch) args.instrument = instrMatch[1].trim();
      // Extract track name if separate from instrument
      const trackNameMatch = message.match(/track\s*(?:called|named)\s*["']?(.+?)["']?(?:\s*with|\s*$)/i);
      if (trackNameMatch) args.name = trackNameMatch[1].trim();
      return args;
    }

    case 'set_fx_parameter': {
      const args = {};
      // Extract parameter name: "set threshold to -20" or "turn the frequency to 5000"
      const paramMatch = message.match(/(?:set|tweak|adjust|turn)\s*(?:the\s*)?(threshold|ratio|frequency|freq|gain|attack|release|feedback|mix|drive|time|decay|cutoff|resonance|bandwidth|output|input|wet|dry)\s*(?:to|at)\s*(-?\d+(?:\.\d+)?)/i);
      if (paramMatch) {
        args.paramName = paramMatch[1];
        args.value = parseFloat(paramMatch[2]);
      }
      // Extract FX name context: "on the compressor" or "on ReaComp". Whole words at the
      // end of the sentence only, so the "in" in "gain" or the "on" in "resonance" don't count.
      const fxMatch = message.match(/\b(?:on|for|in)\s+(?:the\s+|my\s+)?["']?([A-Za-z][A-Za-z0-9_ -]*?)["']?(?:\s+please)?\s*[.!?]*\s*$/i);
      if (fxMatch) args.fxName = fxMatch[1].trim();
      return args;
    }

    case 'get_fx_parameters': {
      // Extract FX index or name
      const fxMatch = message.match(/(?:for|on|of)\s*(?:the\s*)?(?:fx\s*)?["']?([A-Za-z][A-Za-z0-9_ -]+)["']?/i);
      if (fxMatch) return { fxName: fxMatch[1].trim() };
      const idxMatch = message.match(/(?:fx|plugin|slot)\s*(\d+)/i);
      if (idxMatch) return { fxIndex: parseInt(idxMatch[1], 10) };
      return {};
    }

    case 'save_session_template': {
      // Extract template name: 'save template as "My Template"' or 'save template My Session'
      const quotedMatch = message.match(/(?:as|called|named)\s*["'](.+?)["']/i);
      if (quotedMatch) return { name: quotedMatch[1] };
      // "save this session as a template called Demo": the name is "Demo".
      const unquotedMatch = message.match(/\b(?:template|session|it)\s+(?:called|named)\s+(.+)/i)
        || message.match(/(?:as|called|named)\s+(.+)/i);
      if (unquotedMatch) {
        // "... as a template" gives no name at all, so it is asked for.
        const name = unquotedMatch[1].replace(/^(?:an?|the)\s+(?:new\s+)?(?:session\s+)?template\b\s*/i, '').trim();
        if (name) return { name };
      }
      return {};
    }

    case 'load_session_template': {
      // Extract template name or ID
      const quotedMatch = message.match(/(?:template|load|restore|apply|use)\s*["'](.+?)["']/i);
      if (quotedMatch) return { name: quotedMatch[1] };
      const unquotedMatch = message.match(/(?:load|restore|apply|use)\s*(?:session\s*)?template\s+(.+)/i);
      if (unquotedMatch) return { name: unquotedMatch[1].trim() };
      return {};
    }

    case 'list_session_templates':
      return {};

    case 'preflight_check':
    case 'manage_fx_chain':
    case 'undo':
    case 'redo':
      return {};

    case 'transport_goto_bar': {
      const barMatch = message.match(/bar\s*(\d+)/i);
      if (barMatch) return { bar: parseInt(barMatch[1], 10) };
      return {};
    }

    case 'goto_marker': {
      // Extract marker/section name like "go to chorus", "go to verse 2", "go to marker Bridge"
      const sectionMatch = message.match(new RegExp(`(?:go|jump)\\s*to\\s*(?:the\\s*)?(${SECTION})${AFTER_NAME}`, 'i'));
      if (sectionMatch) return { name: sectionName(sectionMatch[1], sectionMatch[2]) };
      const markerMatch = message.match(/(?:go|jump)\s*to\s*marker\s+["']?(.+?)["']?\s*$/i);
      if (markerMatch) return { name: markerMatch[1].trim() };
      return {};
    }

    case 'batch_recording': {
      const songMatch = message.match(/songs?[:\s]+(.+)/i);
      if (songMatch) {
        const songNames = songMatch[1].split(/,\s*/).map(s => s.trim().replace(/^["']|["']$/g, ''));
        return { songs: songNames.filter(Boolean).map(name => ({ name })) };
      }
      return {};
    }

    case 'export_bounce': {
      const a = {};
      if (/stems?\b/i.test(message)) a.mode = 'stems';
      else if (/all|everything/i.test(message)) a.mode = 'all';
      else a.mode = 'mix';
      return a;
    }

    default:
      return {};
  }
}

const FX_ORDINALS = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3 };

/**
 * Read a plugin command: { verb, plugins, slot, all, track }.
 * verb is 'remove', 'bypass', 'enable', 'add' or 'list'; plugins are the names the
 * user said; track is the words that name the track ('' when none were said).
 */
function parseFxCommand(message) {
  const said = spokenTrackNumbers(String(message || ''))
    .replace(/[\s.!?]+$/, '')
    .replace(/\s+(?:please|now|for me)$/i, '')
    .replace(/^\s*(?:(?:please|can|could|would|will|you)\s+)*/i, '');
  const VERBS = [
    [/^(?:remove|delete|get\s+rid\s+of|take)\s+/i, 'remove'],
    [/^(?:un-?bypass|re-?enable|enable)\s+/i, 'enable'],
    [/^(?:bypass|disable)\s+/i, 'bypass'],
    [/^(?:add|load|put|insert|apply)\s+/i, 'add']
  ];
  const found = VERBS.find(([re]) => re.test(said));
  const verb = found ? found[1] : 'list';
  let rest = found ? said.replace(found[0], '') : said;

  let track = '';
  const split = rest.match(/^(.*?)\s+(?:off\s+of|from|off|onto|on|to|in|for)\s+(.+)$/i);
  if (split) { rest = split[1]; track = split[2]; }
  rest = rest.replace(/\s+off$/i, '');
  if (verb === 'list' || verb === 'add') return { verb, plugins: [], slot: null, all: false, track, said: rest };

  const slotMatch = rest.match(/\b(?:plug-?in|fx|effect|slot)\s+(?:number\s+)?(\d+)\b/i);
  const thing = new RegExp(`\\b${FX_THING}\\b`, 'gi');
  if (!track) {
    // "remove the lead vocal's delay": the words that are not the plugin name the track.
    track = rest.replace(thing, ' ').replace(/\b\d+\b/g, ' ')
      .replace(/\b(?:the|my|a|an|all|of|every|both|chain|number|slot|and|this|that|these|those|first|second|third|fourth|1st|2nd|3rd|4th)\b/gi, ' ')
      .replace(/'s?\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (track) rest = (rest.match(new RegExp(`(?:\\b(?:first|second|third|fourth|1st|2nd|3rd|4th)\\s+)?\\b${FX_THING}\\b`, 'gi')) || []).join(' and ');
  }
  const plugins = rest.split(/\s*,\s*|\s+and\s+/i)
    .map((part) => part.replace(/\b(?:the|my|a|an|all|of|every|both|this|that|these|those|plug-?ins?|fx|effects?|chain|number|slot)\b/gi, ' ').replace(/\s+/g, ' ').trim())
    .filter((part) => part && !(slotMatch && /^\d+$/.test(part)));
  const one = /\b(?:plug-?in|effect)\b/i.test(rest) && !/\b(?:all|every)\b/i.test(rest);
  return {
    verb,
    plugins,
    slot: slotMatch && !plugins.length ? parseInt(slotMatch[1], 10) : null,
    all: !plugins.length && !slotMatch && !one,
    track
  };
}

// The track a plugin command is for. Words that name no track are asked about;
// only "it", "this track" or no words at all mean the selected track.
async function fxTrack(bridge, words) {
  const phrase = String(words || '').trim();
  if (!phrase || /^(?:(?:this|that|the|my|selected|current)\s*)*(?:track|one|it|channel)?$/i.test(phrase)) {
    const selected = await (/\b(?:this|that|selected|current)\b/i.test(phrase) ? bridge.getSelectedTrack() : subjectTrack(bridge));
    return selected && selected.ok && selected.data
      ? { track: selected.data }
      : { ask: 'Which track? Name one, or select it first.' };
  }
  const target = await targetTrack(bridge, phrase, { placeIsFine: true });
  if (target.ambiguous || target.unknown || target.noNumber || target.multi || target.conflict || target.sendAsk) {
    return { ask: whichTrackReply(target) };
  }
  const numbered = / tracks? \d+ /.test(messageText(phrase));
  if (!target.ok || !target.data || (!numbered && !scoreNamedTracks([target.data], messageText(phrase)).length)) {
    return { ask: `I don't see a track called "${phrase}". Say a track's name or number.` };
  }
  return { track: target.data };
}

async function handleFxCommand(bridge, matched, message, baseContext) {
  const { listWords } = require('../workflows/manageFxChain');
  const reply = (text) => buildResponse(text, [], 'advice', baseContext);
  // "delete the reverb track": a track that is called after an effect, not a plugin.
  if (new RegExp(`\\b${FX_THING}\\s+(?:tracks?|bus|buss|return|send|channel|folder)\\s*[.!?]*\\s*$`, 'i').test(message)
    && !/\s(?:from|off|on|in|for|onto|to)\s/i.test(message)
    && /^\s*(?:(?:please|can|could|would|will|you)\s+)*(?:remove|delete|get\s+rid|bypass|un-?bypass|disable|enable|re-?enable|take)\b/i.test(message)) {
    return reply('That sounds like a track, and I can\'t remove or bypass a whole track; do that in REAPER. To change a plugin, name it and its track, like "remove the delay from Lead Vocal".');
  }
  const command = matched.intent === 'list_fx' ? { ...parseFxCommand(message), verb: 'list' } : parseFxCommand(message);

  let target = await fxTrack(bridge, command.track);
  if (command.verb === 'list' && !command.track) {
    // "show the lead vocal's plugins": a name without "on"
    const named = await bridge.listTracks();
    const scored = named && Array.isArray(named.data) ? scoreNamedTracks(named.data, messageText(command.said.replace(/'s\b/g, ''))) : [];
    if (scored.length) target = await fxTrack(bridge, scored[0].track.name);
  }
  if (target.ask) return reply(target.ask);
  const track = target.track;
  const trackName = track.name || `Track ${track.index + 1}`;

  const result = await bridge.getTrackFx({ trackId: track.id });
  if (!result || result.ok === false) return reply(`I couldn't read the plugins on "${trackName}", so nothing was changed.`);
  const fx = (result.data && result.data.fx) || [];
  const listed = listWords(trackName, fx);

  if (command.verb === 'list') {
    return reply(fx.length ? `${listed} To change one, say something like "bypass plugin 1 on ${trackName}" or "remove plugin 1 from ${trackName}".` : listed);
  }

  if (command.verb === 'add') {
    const chains = await bridge.listAvailableFxChains();
    const names = (chains && chains.ok !== false && Array.isArray(chains.data) && chains.data) || [];
    const chain = names.find((name) => String(message).toLowerCase().includes(name.toLowerCase()));
    if (!chain) {
      return reply(`I can't add a plugin yet; add it in REAPER's FX window. I can list, bypass or remove the plugins on a track, and change their settings.${names.length ? ` In this session I can also load a saved FX chain: ${names.join(', ')}.` : ''}`);
    }
    return buildResponse(`I'll load the "${chain}" FX chain onto "${trackName}".`, [{
      type: 'loadFxChain',
      args: { trackId: track.id, trackIndex: track.index, fxChainName: chain, expect: { trackName: track.name || '' } },
      label: `Load FX chain "${chain}" onto "${trackName}"`,
      riskLevel: 'medium',
      requiresConfirmation: true
    }], matched.actionType, baseContext);
  }

  const verb = command.verb;
  if (!fx.length) return reply(`"${trackName}" has no plugins, so there is nothing to ${verb}.`);

  const chosen = new Set();
  if (command.all) {
    fx.forEach((f, i) => chosen.add(i));
  } else if (command.slot !== null) {
    if (!fx[command.slot - 1]) return reply(`"${trackName}" has no plugin ${command.slot}, so nothing was changed. ${listed}`);
    chosen.add(command.slot - 1);
  } else if (!command.plugins.length) {
    if (fx.length > 1) return reply(`Which plugin should I ${verb}? ${listed}`);
    chosen.add(0);
  }
  for (const said of command.plugins) {
    const words = said.split(' ');
    const ordinal = words.length > 1 ? FX_ORDINALS[words[0].toLowerCase()] : undefined;
    const wanted = ordinal === undefined ? said : words.slice(1).join(' ');
    const single = wanted.replace(/s$/i, '');
    const hits = fx.map((f, i) => i).filter((i) => fxNameMatches(fx[i].name, wanted) || fxNameMatches(fx[i].name, single));
    if (!hits.length || (ordinal !== undefined && hits[ordinal] === undefined)) {
      return reply(`I don't see a plugin matching "${said}" on "${trackName}", so nothing was changed. ${listed}`);
    }
    if (ordinal === undefined && hits.length > 1) {
      return reply(`More than one plugin on "${trackName}" matches "${said}": ${hits.map((i) => `${fx[i].name} (plugin ${i + 1})`).join(', ')}. Say which, like "${verb} plugin ${hits[0] + 1} ${verb === 'remove' ? 'from' : 'on'} ${trackName}".`);
    }
    chosen.add(hits[ordinal === undefined ? 0 : ordinal]);
  }

  // Last plugin first, so removing one does not move the next.
  let slots = [...chosen].sort((a, b) => b - a);
  if (verb !== 'remove') {
    const already = verb === 'bypass';
    slots = slots.filter((i) => Boolean(fx[i].bypassed) !== already).reverse();
    if (!slots.length) return reply(`${already ? 'Already bypassed' : 'Not bypassed'}, so there is nothing to change. ${listed}`);
  }
  const doing = { remove: ['Remove', 'from'], bypass: ['Bypass', 'on'], enable: ['Enable', 'on'] }[verb];
  const actions = slots.map((i) => ({
    type: verb === 'remove' ? 'removeFx' : 'toggleFxBypass',
    args: {
      trackId: track.id,
      trackIndex: track.index,
      fxIndex: i,
      ...(verb === 'remove' ? {} : { bypassed: verb === 'bypass' }),
      expect: { trackName: track.name || '', fxName: fx[i].name }
    },
    label: `${doing[0]} "${fx[i].name}" (plugin ${i + 1}) ${doing[1]} "${trackName}"`,
    riskLevel: verb === 'remove' ? 'medium' : 'low',
    requiresConfirmation: true
  }));
  const names = slots.map((i) => `"${fx[i].name}"`).join(', ');
  return buildResponse(`${doing[0]} ${names} ${doing[1]} "${trackName}"? Click Confirm to apply.`, actions, matched.actionType, baseContext);
}

// The octave a scale or chord uses when the message names none.
async function defaultOctave() {
  const { preferredOctave } = await require('./userProfile').load();
  return Number.isInteger(preferredOctave) && preferredOctave >= 0 && preferredOctave <= 9 ? preferredOctave : 4;
}

/**
 * Handle non-workflow (direct action) intents.
 */
async function handleDirectAction(bridge, matched, message) {
  const args = extractArgs(message, matched.intent);
  const baseContext = {
    route: 'rule_based',
    intent: matched.intent
  };

  switch (matched.intent) {
    case 'manage_fx_chain':
    case 'list_fx':
      return handleFxCommand(bridge, matched, message, baseContext);

    case 'marker_edit':
      return buildResponse(MARKER_EDIT_REPLY, [], 'advice', baseContext);

    case 'arm_track': {
      const selected = await targetTrack(bridge, message, { names: withoutSwitchWords(message, 'arm') });
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse("Select a track first and I'll arm it for you.", [], 'advice');
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const wanted = switchWanted(message, 'arm');
      if (wanted === 'both') return buildResponse(onOrOff(trackName, 'armed', 'disarmed'), [], 'advice', baseContext);
      if (wanted === 'off') {
        return buildResponse(
          `I'll disarm "${trackName}" so it won't record.`,
          [{
            type: 'disarmTrack',
            args: await pinTrack(bridge, selected.data),
            label: `Disarm "${trackName}"`,
            requiresConfirmation: false
          }],
          matched.actionType,
          { ...baseContext, doneMessage: `"${trackName}" is disarmed, so it won't record.` }
        );
      }
      return buildResponse(
        `I'll arm "${trackName}" for recording.`,
        [{
          type: 'armTrack',
          args: await pinTrack(bridge, selected.data),
          label: `Arm "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `"${trackName}" is armed for recording.` }
      );
    }

    case 'disarm_track': {
      const selected = await targetTrack(bridge, message);
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) {
        return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      }
      if (!selected.ok || !selected.data) {
        return buildResponse("Select the track you want to disarm first.", [], 'advice');
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      return buildResponse(
        `I'll disarm "${trackName}" so it won't record.`,
        [{
          type: 'disarmTrack',
          args: await pinTrack(bridge, selected.data),
          label: `Disarm "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `"${trackName}" is disarmed, so it won't record.` }
      );
    }

    case 'toggle_monitoring': {
      // "turn off monitoring on the adlibs": the named track, not the selected one.
      const selected = await targetTrack(bridge, String(message || '').replace(/\b(?:switch|start|stop|input|record(?:ing)?)\b/gi, ' '));
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) {
        return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      }
      if (!selected.ok || !selected.data) {
        return buildResponse("Select a track first and I'll toggle its input monitoring.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const enabled = switchWanted(message, 'monitor') === 'on';
      return buildResponse(
        `I'll turn input monitoring ${enabled ? 'on' : 'off'} for "${trackName}".`,
        [{
          type: 'toggleMonitoring',
          args: { ...(await pinTrack(bridge, selected.data)), enabled },
          label: `Monitoring ${enabled ? 'on' : 'off'} for "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `Input monitoring is ${enabled ? 'on' : 'off'} for "${trackName}".` }
      );
    }

    case 'select_track': {
      const selected = await targetTrack(bridge, message);
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse('Which track should I select? Say its name or number.', [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + (selected.data.index + 1);
      return buildResponse(
        `I'll select "${trackName}".`,
        [{
          type: 'selectTrack',
          args: await pinTrack(bridge, selected.data),
          label: `Select "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `Selected "${trackName}".` }
      );
    }

    case 'mute_track': {
      const partOnly = await onlyOnePart(bridge, message, 'mute', baseContext);
      if (partOnly) return partOnly;
      const selected = await targetTrack(bridge, message, { names: withoutSwitchWords(message, 'mute') });
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse("Select the track you want to mute or unmute first.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const wanted = switchWanted(message, 'mute');
      if (wanted === 'both') return buildResponse(onOrOff(trackName, 'muted', 'unmuted'), [], 'advice', baseContext);
      const enabled = wanted === 'on';
      const plugin = pluginOnly(message, trackName, enabled ? 'mute' : 'unmute');
      if (plugin) return buildResponse(plugin, [], 'advice', baseContext);
      const notOn = !enabled && await notSwitchedOn(bridge, selected, 'isMuted', 'muted', 'unmute');
      if (notOn) return buildResponse(notOn, [], 'advice', baseContext);
      return buildResponse(
        `I'll ${enabled ? 'mute' : 'unmute'} "${trackName}".`,
        [{
          type: 'muteTrack',
          args: { ...(await pinTrack(bridge, selected.data)), enabled },
          label: `${enabled ? 'Mute' : 'Unmute'} "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `${enabled ? 'Muted' : 'Unmuted'} "${trackName}".` }
      );
    }

    case 'solo_track': {
      const partOnly = await onlyOnePart(bridge, message, 'solo', baseContext);
      if (partOnly) return partOnly;
      const selected = await targetTrack(bridge, message, { names: withoutSwitchWords(message, 'solo') });
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse("Select the track you want to solo or unsolo first.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const wanted = switchWanted(message, 'solo');
      if (wanted === 'both') return buildResponse(onOrOff(trackName, 'soloed', 'unsoloed'), [], 'advice', baseContext);
      const enabled = wanted === 'on';
      const plugin = pluginOnly(message, trackName, enabled ? 'solo' : 'unsolo');
      if (plugin) return buildResponse(plugin, [], 'advice', baseContext);
      const notOn = !enabled && await notSwitchedOn(bridge, selected, 'isSolo', 'soloed', 'unsolo');
      if (notOn) return buildResponse(notOn, [], 'advice', baseContext);
      return buildResponse(
        `I'll ${enabled ? 'solo' : 'unsolo'} "${trackName}".`,
        [{
          type: 'soloTrack',
          args: { ...(await pinTrack(bridge, selected.data)), enabled },
          label: `${enabled ? 'Solo' : 'Unsolo'} "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `${enabled ? 'Soloed' : 'Unsoloed'} "${trackName}".` }
      );
    }

    case 'rename_track': {
      // The track is the part between "rename" and "to" ("rename track 2 to
      // bass", "rename the bass to sub"); never the new name.
      const what = parseRename(message).target;
      const plain = what.trim().replace(/^(?:the|my)\s+/i, '');
      const selected = !plain || /^(?:(?:this|that|current|selected)\s+)?track$|^(?:it|this|that)$/i.test(plain)
        ? await (/track$/i.test(plain) ? bridge.getSelectedTrack() : subjectTrack(bridge))
        : await targetTrack(bridge, `rename the ${plain}`);
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) {
        return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      }
      if (!selected.ok || !selected.data) {
        return buildResponse("Select the track you want to rename first.", [], 'advice', baseContext);
      }
      if (!args.name) {
        return buildResponse(
          "What do you want to call it? Say something like \"rename track to Lead Vocal\".",
          [],
          'advice',
          baseContext
        );
      }
      const oldName = selected.data.name || 'Track ' + selected.data.index;
      return buildResponse(
        `I'll rename "${oldName}" to "${args.name}".`,
        [{
          type: 'renameTrack',
          args: { ...(await pinTrack(bridge, selected.data)), name: args.name },
          label: `Rename "${oldName}" to "${args.name}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'create_track': {
      const trackName = args.name || 'New Track';
      return buildResponse(
        `I'll create a new track called "${trackName}".`,
        [{
          type: 'createTrack',
          args: { name: trackName },
          label: `Create track "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'duplicate_track': {
      // "duplicate the adlibs": the named track, not the selected one.
      const selected = await targetTrack(bridge, String(message || '').replace(/\b(?:duplicate|copy|clone|make|once|again|for\s+me)\b/gi, ' '));
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) {
        return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      }
      if (!selected.ok || !selected.data) {
        return buildResponse("Select the track you want to duplicate first.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      return buildResponse(
        `I'll duplicate "${trackName}" for you.`,
        [{
          type: 'duplicateTrack',
          args: await pinTrack(bridge, selected.data),
          label: `Duplicate "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'insert_marker': {
      const markerName = args.name || 'Marker';
      const atBar = Number.isFinite(args.bar);
      return buildResponse(
        `I'll drop a marker called "${markerName}" at ${atBar ? `bar ${args.bar}` : 'the current cursor position'}.`,
        [{
          type: 'insertMarker',
          args: atBar ? { name: markerName, bar: args.bar } : { name: markerName },
          label: `Insert marker "${markerName}" at ${atBar ? `bar ${args.bar}` : 'cursor'}`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'transport_play': {
      const from = transportPlace(message);
      if (from) return startAt(from, 'play', baseContext);
      return buildResponse(
        "I'll start playback.",
        [{
          type: 'play',
          args: {},
          label: 'Start playback',
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: 'Playback started.' }
      );
    }

    case 'transport_stop': {
      return buildResponse(
        "I'll stop the transport.",
        [{
          type: 'stop',
          args: {},
          label: 'Stop transport',
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: 'Transport stopped.' }
      );
    }

    case 'transport_pause': {
      return buildResponse(
        "I'll pause the transport.",
        [{
          type: 'pause',
          args: {},
          label: 'Pause transport',
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: 'Transport paused.' }
      );
    }

    case 'transport_record': {
      const from = transportPlace(message);
      if (from) return startAt(from, 'record', baseContext);
      return buildResponse(
        "I'll start recording. Make sure your tracks are armed!",
        [{
          type: 'record',
          args: {},
          label: 'Start recording',
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: 'Recording started.' }
      );
    }

    case 'transport_goto_start': {
      return buildResponse(
        "I'll move the cursor to the top of the project.",
        [{
          type: 'goToStart',
          args: {},
          label: 'Go to project start',
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: 'Cursor at the top.' }
      );
    }

    case 'transport_goto_end': {
      return buildResponse(
        "I'll move the cursor to the end of the project.",
        [{
          type: 'goToEnd',
          args: {},
          label: 'Go to project end',
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: 'Cursor at the end.' }
      );
    }

    case 'transport_goto_bar': {
      const bar = args.bar;
      if (!bar) {
        return buildResponse("Which bar do you want to jump to?", [], 'advice', baseContext);
      }
      return buildResponse(
        `I'll move the cursor to bar ${bar}.`,
        [{
          type: 'goToPosition',
          args: { bar },
          label: `Go to bar ${bar}`,
          requiresConfirmation: false
        }],
        matched.actionType,
        { ...baseContext, doneMessage: `Cursor moved to bar ${bar}.` }
      );
    }

    case 'goto_marker': {
      if (!args.name) {
        return buildResponse("Which marker or section? Say something like \"go to chorus\" or \"go to verse 2\".", [], 'advice', baseContext);
      }
      return buildResponse(
        `I'll go to "${args.name}".`,
        [{
          type: 'goToMarker',
          args: { name: args.name },
          label: `Go to "${args.name}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext // the reply names the marker REAPER went to, which the server reports
      );
    }

    case 'set_volume': {
      // "lower the reverb on the vocal", "boost the highs": an effect or tone, not the fader
      const fxWord = (String(message || '').match(/\b(?:reverb|verb|delay|echo|compress(?:ion|or)?|eq|equali[sz]er|highs|lows|low\s+end|top\s+end|treble|mids|pitch|octave|tuning|noise|gain|input|sends?|plugin|plug-in|fx|effects?|saturation|distortion|de-?esser|sibilance|attack|release|threshold|ratio)\b/i) || [])[0];
      if (fxWord) {
        // unless a track is named for it ("Reverb Return", "FX Bus")
        const fxList = await bridge.listTracks();
        const fxRe = new RegExp(`\\b${fxWord}\\b`, 'i');
        const namedFor = fxList && fxList.ok && Array.isArray(fxList.data) && fxList.data.some((tr) => fxRe.test(String(tr.name || '')));
        if (!namedFor) return buildResponse('That sounds like an effect or tone setting, not the track\'s volume. To change a plugin on the selected track, say "show me the parameters" to see its settings and their ranges, then name one with a value in that range, like "set mix to 0.5 on the delay"; or adjust it in the track\'s FX window. To change the track\'s level, say something like "turn the vocal down".', [], 'advice', baseContext);
      }
      const selected = await targetTrack(bridge, message);
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse("Select a track first to adjust its volume.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const currentVol = selected.data.volume !== undefined ? selected.data.volume : 1.0;
      // Already at or over the most a message can set: "up" must not turn it down to that.
      if (currentVol >= 2 && args.volume === undefined && (args.volumeDelta > 0 || args.volumeDeltaDb > 0)) {
        return buildResponse(`"${trackName}" is already at ${Math.round(currentVol * 100)}%. I don't raise a track above 200% (+6 dB), so nothing was changed; use its fader in REAPER.`, [], 'advice', baseContext);
      }
      let targetVolume = args.volume;
      if (targetVolume === undefined && args.volumeDeltaDb !== undefined) {
        targetVolume = Math.max(0, Math.min(Math.max(2.0, currentVol), currentVol * Math.pow(10, args.volumeDeltaDb / 20)));
      }
      if (targetVolume === undefined && args.volumeDelta !== undefined) {
        targetVolume = Math.max(0, Math.min(Math.max(2.0, currentVol), currentVol + args.volumeDelta));
      }
      if (targetVolume === undefined && args.askUnit !== undefined) {
        return buildResponse(`Did you mean ${args.askUnit}% or ${args.askUnit} dB? Say "${args.askUnit} percent" or "${args.askUnit} dB".`, [], 'advice', baseContext);
      }
      if (targetVolume === undefined) {
        return buildResponse("What volume level? Say something like \"volume 80%\" or \"turn up\".", [], 'advice', baseContext);
      }
      const pctDisplay = Math.round(targetVolume * 100);
      // A boost of 3 dB or more is never applied without a click.
      const bigBoost = targetVolume > currentVol * 1.41;
      const boostDb = currentVol > 0 ? Math.round(20 * Math.log10(targetVolume / currentVol) * 10) / 10 : null;
      const reply = bigBoost
        ? `Raise "${trackName}" from ${Math.round(currentVol * 100)}% to ${pctDisplay}%${boostDb !== null ? ` (+${boostDb} dB)` : ''}? Click Confirm to apply.`
        : `I'll set "${trackName}" volume to ${pctDisplay}%.`;
      return buildResponse(
        reply,
        [{
          type: 'setTrackVolume',
          args: { ...(await pinTrack(bridge, selected.data)), volume: targetVolume },
          label: `Set "${trackName}" volume to ${pctDisplay}%`,
          requiresConfirmation: bigBoost
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'set_pan': {
      const selected = await targetTrack(bridge, message);
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse("Select a track first to adjust its pan.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      let panVal = args.pan;
      if (panVal === undefined && args.panDelta !== undefined) {
        const current = Number(selected.data.pan) || 0;
        panVal = Math.max(-1, Math.min(1, Math.round((current + args.panDelta) * 100) / 100));
      }
      if (panVal === undefined) {
        return buildResponse("Which direction? Say \"pan left\", \"pan right\", or \"pan center\".", [], 'advice', baseContext);
      }
      const panLabel = panVal === 0 ? 'center' : panVal < 0 ? `${Math.round(Math.abs(panVal) * 100)}% left` : `${Math.round(panVal * 100)}% right`;
      return buildResponse(
        `I'll pan "${trackName}" ${panLabel}.`,
        [{
          type: 'setTrackPan',
          args: { ...(await pinTrack(bridge, selected.data)), pan: panVal },
          label: `Pan "${trackName}" ${panLabel}`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'undo':
    case 'redo': {
      if (/\b(?:two|three|four|five|six|seven|eight|nine|ten|twice|both|few|couple|several|all|everything|\d+)\b/i.test(message)) {
        return buildResponse(`I ${matched.intent} one step at a time, so nothing was changed. Say "${matched.intent}" once for each step.`, [], 'advice', baseContext);
      }
      if (matched.intent === 'undo') {
        return buildResponse(
          "I'll undo the last action in REAPER.",
          [{
            type: 'undo',
            args: {},
            label: 'Undo last action',
            requiresConfirmation: false
          }],
          matched.actionType,
          baseContext
        );
      }
      return buildResponse(
        "I'll redo the last undone action.",
        [{
          type: 'redo',
          args: {},
          label: 'Redo last action',
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'track_status': {
      const selected = await targetTrack(bridge, message);
      if (selected.ambiguous || selected.unknown || selected.noNumber || selected.multi || selected.conflict || selected.sendAsk) return buildResponse(whichTrackReply(selected), [], 'advice', baseContext);
      if (!selected.ok || !selected.data) {
        return buildResponse('Which track? Name it or select it first.', [], 'advice', baseContext);
      }
      const tr = selected.data;
      const yn = (v, yes, no) => (v ? yes : no);
      return buildResponse(
        `"${tr.name}" is ${yn(tr.isArmed, 'armed', 'not armed')}, ${yn(tr.isMuted, 'muted', 'not muted')}, ` +
        `${yn(tr.isSolo || tr.isSoloed, 'soloed', 'not soloed')}, with monitoring ${yn(tr.monitoringOn, 'on', 'off')}.`,
        [], 'advice', baseContext);
    }

    case 'session_info': {
      const summary = await bridge.getProjectSummary();
      if (!summary.ok || !summary.data) {
        return buildResponse("Couldn't pull up the session info. Is REAPER running?", [], 'advice', baseContext);
      }
      const s = summary.data;
      // The bridge reports projectName and projectPath; it has no time signature or length.
      // Show the file by name only: the folder path usually holds the computer's user name.
      const fileName = String(s.projectPath || '').split(/[\\/]/).pop();
      const lines = [
        `Here's what we're working with:`,
        ``,
        `Project: ${s.projectName || 'Untitled'}`,
        `Tracks: ${s.trackCount || 0}`,
        `BPM: ${s.bpm || '?'}`,
        `Sample Rate: ${s.sampleRate ? (s.sampleRate / 1000) + ' kHz' : '?'}`,
        `Markers: ${s.markerCount || 0}, regions: ${s.regionCount || 0}`,
        `File: ${fileName || 'Not saved yet'}`
      ];
      return buildResponse(lines.join('\n'), [], 'advice', baseContext);
    }

    case 'greeting': {
      return buildResponse(
        "Hey! I'm your session engineer. I can set up vocal tracks, prepare punch-ins, troubleshoot monitoring, organize your session \u2014 you name it. What are we working on?",
        [],
        'advice',
        baseContext
      );
    }

    case 'remember_preference': {
      const { parsePreference } = require('./preferenceParser');
      const userProfile = require('./userProfile');
      const update = parsePreference(message);
      if (!update) {
        return buildResponse(
          "I didn't catch that clearly. Try something like: \"remember that I always track dry\", \"my punch-in style is by region\", or \"my hook workflow is lead then doubles then adlibs\".",
          [], 'advice', baseContext
        );
      }
      try {
        if (update.field === 'notes') {
          await userProfile.addNote(update.value);
          return buildResponse(
            `Got it — I'll remember: "${update.value}". With an Anthropic key set, Claude is sent your three newest notes; the built-in rules don't use them.`,
            [], 'advice', { ...baseContext, profileUpdated: true }
          );
        }
        await userProfile.updateField(update.field, update.value);
        const labels = {
          preferredTrackStyle: 'track style',
          punchInStyle: 'punch-in style',
          hookWorkflow: 'hook workflow',
          namingConventions: 'naming convention',
          preferredOctave: 'preferred octave',
          genre: 'genre'
        };
        const label = labels[update.field] || update.field;
        const usedFor = update.field === 'preferredOctave'
          ? 'Scales and chords will use it unless you name another octave.'
          : 'With an Anthropic key set, Claude takes it into account; the built-in rules don\'t use it yet.';
        return buildResponse(
          `Got it — I'll remember your ${label}: "${update.value}". ${usedFor}`,
          [], 'advice', { ...baseContext, profileUpdated: true }
        );
      } catch (e) {
        return buildResponse(
          `Couldn't save that preference: ${e.message}`,
          [], 'advice', baseContext
        );
      }
    }

    case 'create_chord_progression': {
      const musicTheory = require('./musicTheory');

      if (!args.chordNames || args.chordNames.length === 0) {
        return buildResponse(
          "What chords do you want? Try: \"chord progression with C, Am, F, G\" or \"chords using C major and E minor\".",
          [], 'advice', baseContext
        );
      }

      const octave = args.octave ?? await defaultOctave();
      let normalizedChords;
      try {
        normalizedChords = args.chordNames.map(name => musicTheory.normalizeChordName(name));
        normalizedChords.forEach(name => musicTheory.resolveChord(name, octave));
      } catch (e) {
        return buildResponse(
          `Couldn't resolve one of those chords: ${e.message}. Try standard names like C, Am, Dm7, G7.`,
          [], 'advice', baseContext
        );
      }

      const progression = musicTheory.buildChordProgression(normalizedChords, {
        octave,
        beatsPerChord: args.beatsPerChord || 4,
        velocity: args.velocity || 96,
        channel: 0
      });

      const allNotes = musicTheory.flattenProgression(progression);
      const chordDisplay = progression.map(c => c.displayName).join(' — ');
      const totalBeats = progression.reduce((sum, c) => sum + c.durationQN, 0);

      const midi = midiTarget(await bridge.getSelectedTrack(), 'Chords');
      const trackDesc = midi.trackDesc;

      const actions = [...midi.actions];
      actions.push({
        type: 'insertMidiNotes',
        args: {
          ...(midi.useSelected ? await pinTrack(bridge, midi.track) : {}),
          notes: allNotes,
          itemName: `Chords: ${chordDisplay}`,
          startPositionQN: null
        },
        label: `Write ${chordDisplay} (${allNotes.length} notes, ${totalBeats} beats)`,
        requiresConfirmation: false
      });

      return buildResponse(
        `I'll write a **${chordDisplay}** chord progression ${trackDesc} — ${allNotes.length} notes across ${totalBeats} beats.`,
        actions,
        matched.actionType,
        baseContext
      );
    }

    case 'create_scale_run': {
      const musicTheory = require('./musicTheory');

      if (!args.scaleName) {
        return buildResponse(
          "Which scale? Try \"C major scale\", \"A minor pentatonic\", or \"D dorian\".",
          [], 'advice', baseContext
        );
      }

      let scaleNotes;
      try {
        scaleNotes = musicTheory.buildScaleRun(args.scaleName, {
          octave: args.octave ?? await defaultOctave(),
          beatsPerNote: args.beatsPerNote || 1,
          velocity: args.velocity || 80,
          channel: 0
        });
      } catch (e) {
        return buildResponse(
          `Couldn't resolve that scale: ${e.message}. Try \"C major\", \"A minor pentatonic\", etc.`,
          [], 'advice', baseContext
        );
      }

      const allNotes = musicTheory.flattenNoteSequence(scaleNotes);
      const midi = midiTarget(await bridge.getSelectedTrack(), args.scaleName + ' Scale');
      const trackDesc = midi.trackDesc;

      const actions = [...midi.actions];
      actions.push({
        type: 'insertMidiNotes',
        args: {
          ...(midi.useSelected ? await pinTrack(bridge, midi.track) : {}),
          notes: allNotes,
          itemName: `${args.scaleName} Scale Run`
        },
        label: `Write ${args.scaleName} scale (${allNotes.length} notes)`,
        requiresConfirmation: false
      });

      return buildResponse(
        `I'll write a **${args.scaleName}** scale run ${trackDesc} — ${allNotes.length} notes.`,
        actions,
        matched.actionType,
        baseContext
      );
    }

    case 'insert_midi_notes': {
      const musicTheory = require('./musicTheory');

      if (!args.noteNames || args.noteNames.length === 0) {
        return buildResponse(
          "Which notes? Specify like \"C4 E4 G4\" or \"notes D3, F#3, A3\".",
          [], 'advice', baseContext
        );
      }

      let allNotes;
      try {
        allNotes = musicTheory.buildMelodyFromNotes(args.noteNames).map(n => ({
          pitch: n.pitch, velocity: n.velocity, channel: n.channel,
          startQN: n.startQN, durationQN: n.durationQN
        }));
      } catch (e) {
        return buildResponse(
          `Couldn't resolve those notes: ${e.message}. Use format like C4, E4, G4.`,
          [], 'advice', baseContext
        );
      }

      const midi = midiTarget(await bridge.getSelectedTrack(), 'MIDI Notes');

      return buildResponse(
        `I'll write ${allNotes.length} MIDI notes ${midi.trackDesc}: ${args.noteNames.join(', ')}.`,
        [...midi.actions, {
          type: 'insertMidiNotes',
          args: {
            ...(midi.useSelected ? await pinTrack(bridge, midi.track) : {}),
            notes: allNotes,
            itemName: 'MIDI Notes'
          },
          label: `Insert ${allNotes.length} MIDI notes`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'create_midi_track':
    case 'create_instrument_track': {
      if (matched.intent === 'create_instrument_track' || args.instrument) {
        const instrumentTrackName = args.name || args.instrument || 'Instrument Track';
        const instrument = args.instrument || null;
        return buildResponse(
          instrument
            ? `I'll create an instrument track "${instrumentTrackName}" with ${instrument}.`
            : `I'll create an instrument track called "${instrumentTrackName}". You can load a plugin on it afterwards.`,
          [{
            type: 'createMidiTrack',
            args: { name: instrumentTrackName, instrument },
            label: `Create instrument track "${instrumentTrackName}"`,
            requiresConfirmation: false
          }],
          matched.actionType,
          baseContext
        );
      }
      const trackName = args.name || 'MIDI Track';
      return buildResponse(
        `I'll create a new MIDI track called "${trackName}".`,
        [{
          type: 'createMidiTrack',
          args: { name: trackName },
          label: `Create MIDI track "${trackName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'get_fx_parameters': {
      const selected = await bridge.getSelectedTrack();
      if (!selected.ok || !selected.data) {
        return buildResponse("Select a track first so I can show its FX parameters.", [], 'advice', baseContext);
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const fxList = selected.data.fxNames || [];
      if (fxList.length === 0) {
        return buildResponse(`"${trackName}" has no FX loaded. Add some plugins first!`, [], 'advice', baseContext);
      }
      // Determine which FX to show params for
      let fxIndex = 0;
      if (args.fxIndex !== undefined) {
        fxIndex = args.fxIndex;
      } else if (args.fxName) {
        const idx = fxList.findIndex(name => fxNameMatches(name, args.fxName));
        if (idx >= 0) fxIndex = idx;
      }
      const fxName = fxList[fxIndex] || `FX ${fxIndex}`;
      try {
        const paramResult = await bridge.getFxParameters({ trackId: selected.data.id, fxIndex });
        const params = (paramResult.data && paramResult.data.params) || [];
        const lines = [`**${fxName}** on "${trackName}" — ${params.length} parameters:\n`];
        params.slice(0, 20).forEach((p, i) => {
          lines.push(`  ${i}. **${p.name}**: ${p.formattedValue || (p.value !== undefined ? p.value.toFixed(2) : '?')} (${p.minValue ?? p.min ?? 0}–${p.maxValue ?? p.max ?? 1})`);
        });
        if (params.length > 20) lines.push(`  ...and ${params.length - 20} more`);
        return buildResponse(lines.join('\n'), [], 'advice', baseContext);
      } catch (e) {
        return buildResponse(`Couldn't read parameters for ${fxName}: ${e.message}`, [], 'advice', baseContext);
      }
    }

    case 'set_fx_parameter': {
      const selected = await bridge.getSelectedTrack();
      if (!selected.ok || !selected.data) {
        return buildResponse("Select a track first so I can adjust its FX.", [], 'advice', baseContext);
      }
      if (!args.paramName || args.value === undefined) {
        return buildResponse(
          "Tell me which setting and a value on the plugin's own scale, like \"set mix to 0.5 on the delay\". Say \"show me the parameters\" to see a plugin's settings and their ranges.",
          [], 'advice', baseContext
        );
      }
      const trackName = selected.data.name || 'Track ' + selected.data.index;
      const fxList = selected.data.fxNames || [];
      if (fxList.length === 0) {
        return buildResponse(`"${trackName}" has no plugins loaded, so there's no ${args.paramName} to set.`, [], 'advice', baseContext);
      }
      // Find the plugin and the setting by name. The bridge only takes indexes, and a
      // name it can't find must not be reported as done.
      let candidates = fxList.map((name, index) => ({ name, index }));
      if (args.fxName) {
        candidates = candidates.filter((fx) => fxNameMatches(fx.name, args.fxName));
        if (candidates.length === 0) {
          return buildResponse(
            `I couldn't find a plugin matching "${args.fxName}" on "${trackName}", so nothing was changed. Its plugins are: ${fxList.join(', ')}. (Plugin settings are changed on the selected track.)`,
            [], 'advice', baseContext
          );
        }
      }
      const hits = [];
      for (const fx of candidates) {
        let params = [];
        try {
          const paramResult = await bridge.getFxParameters({ trackId: selected.data.id, fxIndex: fx.index });
          params = (paramResult && paramResult.ok && paramResult.data && paramResult.data.params) || [];
        } catch (_e) { /* treated as no settings found */ }
        params.forEach((param, position) => {
          if (paramNameMatches(param.name, args.paramName)) {
            hits.push({ fx, param, paramIndex: Number.isInteger(param.index) ? param.index : position });
          }
        });
      }
      if (hits.length === 0) {
        const where = args.fxName ? candidates.map((fx) => fx.name).join(', ') : `the plugins on "${trackName}"`;
        return buildResponse(
          `I couldn't find a "${args.paramName}" setting on ${where}, so nothing was changed. Say "show me the parameters" to see what's there.`,
          [], 'advice', baseContext
        );
      }
      if (hits.length > 1) {
        const names = hits.slice(0, 6).map((hit) => `${hit.fx.name}: ${hit.param.name}`).join('; ');
        return buildResponse(
          `More than one setting matches "${args.paramName}" on "${trackName}" (${names}), so nothing was changed. Name the plugin too, like "set ${args.paramName} to ${args.value} on the compressor", or use the plugin's window.`,
          [], 'advice', baseContext
        );
      }
      const hit = hits[0];
      const min = Number.isFinite(hit.param.minValue) ? hit.param.minValue : 0;
      const max = Number.isFinite(hit.param.maxValue) ? hit.param.maxValue : 1;
      const current = hit.param.formattedValue || (Number.isFinite(hit.param.value) ? String(hit.param.value) : 'unknown');
      if (args.value < min || args.value > max) {
        return buildResponse(
          `I haven't changed anything. ${hit.fx.name}'s "${hit.param.name}" on "${trackName}" is at ${current}. REAPER takes this setting on the plugin's own scale (${min} to ${max}), and I can't convert ${args.value} to that scale yet. Give a value from ${min} to ${max}, or set it in the plugin's window.`,
          [], 'advice', baseContext
        );
      }
      return buildResponse(
        `I'll set ${hit.fx.name}'s "${hit.param.name}" to ${args.value} on "${trackName}". That's on the plugin's own scale (${min} to ${max}); it was at ${current}.`,
        [{
          type: 'setFxParameter',
          args: {
            ...(await pinTrack(bridge, selected.data)),
            fxIndex: hit.fx.index,
            paramIndex: hit.paramIndex,
            fxName: hit.fx.name,
            paramName: hit.param.name,
            value: args.value
          },
          label: `Set ${hit.fx.name} ${hit.param.name} to ${args.value}`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'save_session_template': {
      const templateName = args.name || null;
      if (!templateName) {
        return buildResponse(
          "What should I call this template? Say something like: save template as \"My Vocal Session\".",
          [], 'advice', baseContext
        );
      }
      return buildResponse(
        `I'll save the current session as template "${templateName}".`,
        [{
          type: 'saveSessionTemplate',
          args: { name: templateName },
          label: `Save session template "${templateName}"`,
          requiresConfirmation: false
        }],
        matched.actionType,
        baseContext
      );
    }

    case 'load_session_template': {
      if (!args.name) {
        return buildResponse(
          "Which template do you want to load? Say something like: load template \"My Vocal Session\".",
          [], 'advice', baseContext
        );
      }
      const found = await require('./templateService').findTemplateByName(args.name);
      if (found.matches) {
        return buildResponse(
          `More than one template matches "${args.name}": ${found.matches.map((t) => `"${t.name}"`).join(', ')}. Say the full name.`,
          [], 'advice', baseContext
        );
      }
      if (!found.template) {
        return buildResponse(
          `I don't see a saved template called "${args.name}". Say "list my templates" to see what's saved.`,
          [], 'advice', baseContext
        );
      }
      return buildResponse(
        `I'll load the "${found.template.name}" template. This adds its ${found.template.trackCount} track${found.template.trackCount === 1 ? '' : 's'} and its markers and regions to the current session.`,
        [{
          type: 'loadSessionTemplate',
          args: { id: found.template.id, name: found.template.name },
          label: `Load template "${found.template.name}"`,
          requiresConfirmation: true
        }],
        'needs_confirmation',
        baseContext
      );
    }

    case 'list_session_templates': {
      try {
        const templateService = require('./templateService');
        const templates = await templateService.listTemplates();
        if (templates.length === 0) {
          return buildResponse("No saved templates yet. Save one with: save template as \"My Session\".", [], 'advice', baseContext);
        }
        const lines = [`You have **${templates.length}** saved template(s):\n`];
        templates.forEach(t => {
          lines.push(`  - **${t.name}** (${t.trackCount} tracks, ${t.markerCount} markers) — ${t.description || 'no description'}`);
        });
        return buildResponse(lines.join('\n'), [], 'advice', baseContext);
      } catch (e) {
        return buildResponse(`Couldn't list templates: ${e.message}`, [], 'advice', baseContext);
      }
    }

    default:
      return buildResponse(DEFAULT_FALLBACK_MESSAGE, [], 'advice', baseContext);
  }
}

/**
 * Build a standardized AssistantResponse object.
 */
function buildResponse(message, proposedActions, actionType, context) {
  const normalizedContext = context ? { ...context } : {};
  if (!normalizedContext.workflow && !normalizedContext.actionType && proposedActions && proposedActions.length === 1) {
    const [firstAction] = proposedActions;
    if (firstAction && firstAction.type) {
      normalizedContext.actionType = firstAction.type;
      normalizedContext.args = firstAction.args || {};
    }
  }

  return {
    message,
    proposedActions: proposedActions || [],
    requiresConfirmation: actionType === 'needs_confirmation' || (proposedActions || []).some(a => a.requiresConfirmation),
    actionType: actionType || 'advice',
    context: normalizedContext
  };
}

module.exports = {
  isQuestion,
  isBareGreeting,
  DEFAULT_FALLBACK_MESSAGE,
  classifyIntent,
  extractArgs,
  buildResponse,

  async processMessage(bridge, message, options = {}) {
    try {
      return await processClassified(bridge, message, options);
    } catch (err) {
      // A track command whose track list REAPER never sent (see targetTrack).
      if (err && err.reaperNotAnswering) {
        return buildResponse(REAPER_NOT_ANSWERING_MESSAGE, [], 'advice', { route: 'rule_based', reaperNotAnswering: true });
      }
      throw err;
    }
  }
};

async function processClassified(bridge, message, options = {}) {
  {
    // 1. Classify intent
    const matched = options.matchedIntent || classifyIntent(message);

    // 2. Generate response based on intent
    if (!matched) {
      return buildResponse(
        DEFAULT_FALLBACK_MESSAGE,
        [],
        'advice',
        {
          route: 'fallback',
          intent: null
        }
      );
    }

    // Handle workflow-based intents
    if (matched.workflow) {
      if (matched.intent === 'setup_headphone_mix' && !/\b(?:another|second|new)\b/i.test(message)) {
        const list = await bridge.listTracks();
        const cue = list && list.ok && Array.isArray(list.data)
          ? list.data.find((tr) => /\bcue mix\b|\bheadphone/i.test(String(tr.name || '')))
          : null;
        if (cue) {
          return buildResponse(
            `You already have a cue mix track, "${cue.name}". To change it, say something like "headphones louder" or "mute the cue mix". To build another anyway, say "set up a new headphone mix".`,
            [], 'advice'
          );
        }
      }
      const args = extractArgs(message, matched.intent);
      // "Mark verse 2", "mark the chorus": which section, but not where. Ask, instead of
      // offering a whole layout. "Mark a verse chorus structure" does ask for a layout.
      const unplaced = matched.intent === 'mark_song_structure' && !args.sections
        && /^\s*(?:please\s+)?mark\b/i.test(message) && !/\b(?:structure|layout|map)\b/i.test(message)
        ? [...String(message).matchAll(new RegExp(`\\b(?:(${ORDINAL})\\s+)?(${SECTION})${AFTER_NAME}(?![a-z])`, 'gi'))]
          .map(([, ordinal, section, number]) => sectionName(section, number || ordinal))
        : [];
      if (unplaced.length) {
        const [name, next] = unplaced;
        const ask = next
          ? `Which bars do they start at? Say it like "mark ${name} at bar 9 and ${next} at bar 25".`
          : `Which bar does ${/\d$/.test(name) ? name : `the ${name}`} start at? Say it like "mark ${name} at bar 41", or "drop a marker called ${name}" to put one at the cursor.`;
        return buildResponse(ask, [], 'advice', { route: 'rule_based', intent: matched.intent });
      }
      // A punch loop needs a start and an end bar. Without them, ask: never show
      // a plan for "bars undefined-undefined". (A plain punch-in has its own default.)
      if (matched.intent === 'quick_punch_loop' && !(Number.isFinite(args.startBar) && Number.isFinite(args.endBar))) {
        return buildResponse(
          'Which bars should I loop? Say the range, like "punch loop bars 8 to 16".',
          [], 'advice', { route: 'rule_based', intent: matched.intent }
        );
      }
      // "comp the takes on the drums": the track named, not the selected one.
      const compOn = matched.intent === 'comp_takes' && message.match(/\b(?:on|for|from|of)\s+(.+)$/i);
      if (compOn) {
        const named = await targetTrack(bridge, `select ${compOn[1]}`, { placeIsFine: true });
        if (named.ambiguous || named.unknown || named.noNumber || named.multi || named.conflict || named.sendAsk) {
          return buildResponse(whichTrackReply(named), [], 'advice', { route: 'rule_based', intent: matched.intent });
        }
        if (named.ok && named.data) args.trackId = named.data.id;
      }
      const preview = await workflowService.previewWorkflow(bridge, matched.workflow, args);
      if (!preview.ok) {
        return buildResponse(`Had trouble with that: ${preview.error}`, [], 'advice');
      }
      const wfResult = preview.data;
      // A check has run by now: its reply is what it found, and what it offers are actions of
      // their own. (Running the workflow again would only repeat the check.)
      if (wfResult.report) {
        return buildResponse(wfResult.summary, wfResult.proposedActions, matched.actionType, {
          route: 'rule_based', intent: matched.intent, check: matched.workflow, checkArgs: args, checklist: wfResult.checklist
        });
      }
      return buildResponse(
        wfResult.summary,
        wfResult.proposedActions,
        matched.actionType,
        {
          route: 'rule_based',
          intent: matched.intent,
          workflow: matched.workflow,
          args,
          checklist: wfResult.checklist,
          expectedOutcome: wfResult.expectedOutcome
        }
      );
    }

    // Handle direct action intents
    return await handleDirectAction(bridge, matched, message);
  }
}
