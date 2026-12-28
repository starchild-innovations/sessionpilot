const { PLAN_KINDS, validatePlan } = require('./plannerSchema');
const { CLAUDE_MODEL, CLAUDE_CLIENT_OPTIONS } = require('./claudeModel');
// Last Claude error per chat session, so one session's error is not shown in another.
const lastLlmErrors = new Map();
const userProfileService = require('./userProfile');
const { SECTION, NUMBER, ORDINAL, AFTER_NAME, readNumber } = require('./sectionWords');

// LLM integration (optional — requires ANTHROPIC_API_KEY env var and @anthropic-ai/sdk)
let Anthropic = null;
try {
  Anthropic = require('@anthropic-ai/sdk');
} catch (_e) {
  // SDK not installed — LLM features unavailable, heuristic-only mode
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// The words of a section's name: "Pre-Chorus", "prechorus" and "pre chorus" are the same.
function sectionWords(value) {
  return normalizeText(value).replace(/-/g, ' ').replace(/\bpre ?chorus/g, 'pre chorus').replace(/\s+/g, ' ').trim();
}

const SECTION_IN_TEXT = new RegExp(`\\b(?:(${ORDINAL}|last|final)\\s+)?(${SECTION})${AFTER_NAME}(?![a-z])`);

/**
 * The section a message or a marker's name means: { label, number, last, display }.
 * "Verse 2", "verse two" and "the second verse" all read as verse, 2.
 */
function readSection(value) {
  const match = sectionWords(value).match(SECTION_IN_TEXT);
  if (!match) return null;
  const last = /^(?:last|final)$/.test(match[1] || '');
  return {
    label: match[2],
    number: readNumber(match[3]) || (last ? null : readNumber(match[1])),
    last,
    display: match[0].trim()
  };
}

function findSectionMatch(context, reference) {
  const same = (a, b) => a === b || (a === 'hook' && b === 'chorus') || (a === 'chorus' && b === 'hook');
  const seen = new Set();
  const named = (Array.isArray(context.sections) ? context.sections : [])
    .map((section) => ({ ...section, read: readSection(section.name) }))
    .filter((section) => section.read && same(section.read.label, reference.label))
    // A region and the marker it starts at are one place in the song.
    .filter((section) => {
      const place = `${section.read.label}|${section.read.number}|${section.startBar}`;
      return seen.has(place) ? false : seen.add(place);
    });
  // "The hook" is a section called Hook when there is one; otherwise it is the chorus.
  const literal = named.filter((section) => section.read.label === reference.label);
  const candidates = literal.length ? literal : named;
  if (candidates.length === 0) return null;
  if (reference.last) return candidates[candidates.length - 1];
  if (!reference.number) return candidates[0];

  const exact = candidates.find((section) => section.read.number === reference.number);
  if (exact) return exact;
  // Sections that carry no numbers are counted. Next to numbered ones, a plain "Chorus" is
  // the first. Anything else is not in this song: never answer with another section.
  const plain = candidates.filter((section) => !section.read.number);
  if (plain.length === candidates.length) return plain[reference.number - 1] || null;
  return reference.number === 1 && plain.length ? plain[0] : null;
}

function parsePreRollBeats(message) {
  const match = String(message || '').match(/(\d+)\s*beats?\s*pre-?roll|pre-?roll\s*(?:of\s*)?(\d+)\s*beats?/i);
  if (!match) return null;
  return parseInt(match[1] || match[2], 10);
}

// "Verse (bars 9-25), Chorus (from bar 48)": each section once (a region and the
// marker it starts at often share a name and bar), and no "null" for an open end.
function describeSections(sections) {
  const seen = new Set();
  const out = [];
  for (const s of Array.isArray(sections) ? sections : []) {
    if (!s || !s.name) continue;
    const key = `${String(s.name).toLowerCase()}|${s.startBar}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const hasStart = Number.isFinite(s.startBar);
    const hasEnd = Number.isFinite(s.endBar);
    if (hasStart && hasEnd) out.push(`${s.name} (bars ${s.startBar}-${s.endBar})`);
    else if (hasStart) out.push(`${s.name} (from bar ${s.startBar})`);
    else out.push(s.name);
  }
  return out.join(', ');
}

function describeLastPlan(plan) {
  if (!plan) return 'that action';
  if (plan.kind === PLAN_KINDS.WORKFLOW && plan.workflow) {
    return plan.workflow;
  }
  if (plan.kind === PLAN_KINDS.DIRECT_ACTION && plan.actionType) {
    return plan.actionType;
  }
  return 'that action';
}

function finalizePlan(plan) {
  const validated = validatePlan(plan);
  return validated.ok ? validated.data : null;
}

function planRepeatRequest(message, memory) {
  const normalized = normalizeText(message);
  const isRepeatRequest =
    /\b(do|run|try|repeat)\b.*\b(that|it)\b.*\bagain\b/.test(normalized) ||
    /\bsame thing\b/.test(normalized);

  if (!isRepeatRequest || !memory || !memory.lastPlan) {
    return null;
  }

  if (/\b(more|less)\s+reverb\b/.test(normalized) || /\b(reverb|echo)\b/.test(normalized)) {
    return finalizePlan({
      kind: PLAN_KINDS.CLARIFICATION,
      message: 'I can repeat the last setup, but reverb amount is not a direct control yet. Tell me the bars or track you want adjusted and I will keep it structured.',
      confidence: 0.73,
      metadata: {
        reason: 'unsupported_reverb_follow_up'
      }
    });
  }

  return finalizePlan({
    kind: memory.lastPlan.kind,
    workflow: memory.lastPlan.workflow || '',
    actionType: memory.lastPlan.actionType || '',
    args: memory.lastPlan.args || {},
    message: `I'll repeat ${describeLastPlan(memory.lastPlan)}.`,
    requiresConfirmation: Boolean(memory.lastPlan.requiresConfirmation),
    confidence: 0.88,
    metadata: {
      reason: 'memory_repeat',
      sectionRef: memory.lastPlan.sectionRef || undefined
    }
  });
}

function planSectionPunchRequest(message, context) {
  const normalized = normalizeText(message);
  const mentionsPunch = /\b(punch|drop in|drop-in|redo|re record|re-record|loop)\b/.test(normalized);
  const sectionReference = readSection(message);

  if (!mentionsPunch || !sectionReference) {
    return null;
  }

  const section = findSectionMatch(context, sectionReference);
  if (!section) {
    return finalizePlan({
      kind: PLAN_KINDS.CLARIFICATION,
      message: `I couldn't match "${sectionReference.display}" to the current markers or regions. Tell me the bar range you want to punch.`,
      confidence: 0.64,
      metadata: {
        reason: 'section_not_found'
      }
    });
  }

  if (!Number.isFinite(section.startBar) || !Number.isFinite(section.endBar) || section.endBar <= section.startBar) {
    return finalizePlan({
      kind: PLAN_KINDS.CLARIFICATION,
      message: `I found "${section.name}", but I still need a clear bar range. Tell me something like "bars 17 to 25".`,
      confidence: 0.66,
      metadata: {
        reason: 'section_missing_bar_range',
        sectionRef: {
          name: section.name
        }
      }
    });
  }

  const wantsLoop = /\b(loop|cleaner|tight|keep going|keep looping)\b/.test(normalized);
  const preRollBeats = parsePreRollBeats(message);
  const args = {
    startBar: section.startBar,
    endBar: section.endBar
  };

  if (wantsLoop && Number.isFinite(preRollBeats)) {
    args.preRollBeats = preRollBeats;
  }

  return finalizePlan({
    kind: PLAN_KINDS.WORKFLOW,
    workflow: wantsLoop ? 'quickPunchLoop' : 'preparePunchIn',
    args,
    message: wantsLoop
      ? `I can set up a loop punch for "${section.name}" on bars ${section.startBar} to ${section.endBar}.`
      : `I can set up a punch-in for "${section.name}" on bars ${section.startBar} to ${section.endBar}.`,
    confidence: 0.82,
    metadata: {
      reason: 'section_punch_lookup',
      sectionRef: {
        name: section.name,
        startBar: section.startBar,
        endBar: section.endBar
      }
    }
  });
}

const LLM_SYSTEM_PROMPT = `You are a REAPER DAW session assistant classifier. Classify the user's message into one of these action types.

WORKFLOWS (return kind: "workflow"):
- setupLeadVocal: Set up a lead vocal track for recording
- setupLeadDoubleAdlib: Set up lead, doubles, and adlib tracks
- preparePunchIn: Prepare a punch-in recording (args: startBar, endBar)
- quickPunchLoop: Set up loop punch recording (args: startBar, endBar, preRollBeats)
- organizeSessionTracks: Organize/clean up session tracks into folders
- colorCodeVocals: Color code vocal tracks for visual clarity
- diagnoseMonitoringIssue: Help with monitoring/hearing problems
- diagnoseLowInputIssue: Help with low input levels or gain
- setupHeadphoneMix: Set up headphone/cue mix with reverb
- compTakes: List the takes on a track (does not choose or split them)
- roughMix: Create a rough mix with panning and levels
- markSongStructure: Mark song sections with markers (args: sections, a list like [{"name":"Verse 1","startBar":9}])
- sessionNotes: Add session notes or bookmarks (args: note text)
- preflightCheck: Pre-session readiness check

DIRECT ACTIONS (return kind: "direct_action"):
- armTrack: Arm a track for recording
- disarmTrack: Disarm a track
- renameTrack: Rename a track (args: name)
- createTrack: Create a new track (args: name)
- duplicateTrack: Duplicate selected track
- insertMarker: Insert a marker (args: name)
- selectTrack: Select a track

ADVICE (return kind: "advice"): For general recording questions, technique tips, or greetings.
CLARIFICATION (return kind: "clarification"): When the request is too ambiguous to act on.

Respond with ONLY valid JSON:
{"kind":"...","workflow":"...","actionType":"...","args":{},"message":"natural response","confidence":0.0-1.0,"requiresConfirmation":false}

Omit workflow/actionType fields when not applicable. Keep message under 200 chars.`;

async function planWithLLM(message, context, sessionId = 'default') {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !Anthropic) {
    return null;
  }

  const tracks = (context.tracks || []).map(t => t.name).join(', ');
  const selectedTrack = context.selectedTrack ? context.selectedTrack.name : 'none';
  const sections = describeSections(context.sections);
  const session = context.session || {};

  const profileSummary = userProfileService.summarize(context.userProfile);
  const contextLine = `Session: "${session.projectName || 'Untitled'}" | ${(context.tracks || []).length} tracks [${tracks}] | Selected: ${selectedTrack} | Sections: ${sections || 'none'} | BPM: ${session.bpm || '?'}${profileSummary ? ` | Preferences: ${profileSummary}` : ''}`;

  try {
    const client = new Anthropic({ apiKey, ...CLAUDE_CLIENT_OPTIONS });
    const response = await client.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 8000, // room for the model's thinking as well as the reply
      system: LLM_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `${contextLine}\n\nUser: ${message}` }]
    });

    logUnusualStop(response);
    const text = responseText(response);
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      lastLlmErrors.set(sessionId, unusableReply(response));
      return null;
    }

    const parsed = readJson(jsonMatch[0], response);
    return finalizePlan(parsed);
  } catch (err) {
    console.error('LLM planner error:', err.message);
    lastLlmErrors.set(sessionId, err);
    return null;
  }
}

// A cut-off or declined reply falls back to built-in rules; say why in the log.
function logUnusualStop(response) {
  const stop = response && response.stop_reason;
  if (stop === 'max_tokens' || stop === 'refusal') {
    console.warn(`[llm] Claude stopped with ${stop}; using built-in rules for this message`);
  }
}

// Claude answered, but not with something that can be used. `replyProblem` is the reason in
// words for the chat.
function unusableReply(response) {
  const stop = response && response.stop_reason;
  const err = new Error('Claude sent no usable plan');
  err.replyProblem = stop === 'max_tokens'
    ? 'Claude\'s reply was cut off'
    : stop === 'refusal'
      ? 'Claude declined to answer this one'
      : 'Claude\'s reply could not be read';
  return err;
}

function readJson(text, response) {
  try {
    return JSON.parse(text);
  } catch (_e) {
    throw unusableReply(response);
  }
}

/**
 * The reply's text. Current Claude models may start with a thinking block,
 * so content[0] is not always the answer: join every text block instead.
 */
function responseText(response) {
  return (response && Array.isArray(response.content) ? response.content : [])
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text || '')
    .join('\n')
    .trim();
}

async function plan({ message, context, memory, sessionId = 'default' }) {
  const mode = (process.env.SESSIONPILOT_PLANNER_MODE || 'heuristic').toLowerCase();
  if (mode === 'off') {
    return null;
  }

  const repeatPlan = planRepeatRequest(message, memory);
  if (repeatPlan) {
    return repeatPlan;
  }

  const sectionPlan = planSectionPunchRequest(message, context);
  if (sectionPlan) {
    return sectionPlan;
  }

  // LLM fallback — only when heuristics cannot classify and API key is available
  if (mode !== 'heuristic-only') {
    const llmPlan = await planWithLLM(message, context, sessionId);
    if (llmPlan) {
      return llmPlan;
    }
  }

  return null;
}

const ADVISOR_SYSTEM_PROMPT = `You are a REAPER DAW session advisor. The user asked for session guidance ("what should I do next?", "now what?", etc.). Analyze their current session state and give ONE concrete, actionable suggestion tailored to where they are in the session.

Guidelines:
- If recording: encourage them to keep going or stop to review
- If armed but not recording: tell them they are set up and ready
- If takes exist but nothing armed: suggest comping or punching in
- If session is empty: suggest setting up a first track
- Keep it conversational and specific — mention track names or section names when available
- Max 2 sentences. Do not list multiple options.

Respond with ONLY valid JSON: {"kind":"advice","message":"your advice here","confidence":0.85}`;

async function planAdvisor({ message, context, sessionId = 'default' }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !Anthropic) {
    return null;
  }

  const mode = (process.env.SESSIONPILOT_PLANNER_MODE || 'heuristic').toLowerCase();
  if (mode === 'off' || mode === 'heuristic-only') {
    return null;
  }

  const tracks = (context.tracks || []).map(t => t.name).join(', ');
  const selectedTrack = context.selectedTrack ? context.selectedTrack.name : 'none';
  const sections = describeSections(context.sections);
  const session = context.session || {};
  const transport = context.transport || { state: 'stopped' };
  const recording = context.recording || { armedTrackCount: 0, totalTakeCount: 0 };
  const profileSummary = userProfileService.summarize(context.userProfile);

  const contextLine = [
    `Session: "${session.projectName || 'Untitled'}"`,
    `Tracks: [${tracks || 'none'}]`,
    `Selected: ${selectedTrack}`,
    `Transport: ${transport.state}`,
    `Armed: ${recording.armedTrackCount}`,
    `Takes: ${recording.totalTakeCount}`,
    sections ? `Sections: ${sections}` : null,
    profileSummary ? `Preferences: ${profileSummary}` : null
  ].filter(Boolean).join(' | ');

  try {
    const client = new Anthropic({ apiKey, ...CLAUDE_CLIENT_OPTIONS });
    const response = await client.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 8000, // room for the model's thinking as well as the reply
      system: ADVISOR_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `${contextLine}\n\nUser: ${message}` }]
    });

    logUnusualStop(response);
    const text = responseText(response);
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      lastLlmErrors.set(sessionId, unusableReply(response));
      return null;
    }

    const parsed = readJson(jsonMatch[0], response);
    return finalizePlan({ ...parsed, kind: 'advice' });
  } catch (err) {
    console.error('LLM advisor error:', err.message);
    lastLlmErrors.set(sessionId, err);
    return null;
  }
}

// The last Claude error from the planner or advisor, for the chat to explain.
function takeLastLlmError(sessionId = 'default') {
  const err = lastLlmErrors.get(sessionId) || null;
  lastLlmErrors.delete(sessionId);
  return err;
}

module.exports = {
  describeSections,
  plan,
  planAdvisor,
  readSection,
  findSectionMatch,
  responseText,
  takeLastLlmError
};
