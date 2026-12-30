// SessionPilot for REAPER - Session Intake Service
// Lightweight session briefing: 2 quick questions at the start of each new session.
// Keeps the answers in sessionMemory for this chat. They are not sent to Claude and
// do not change the suggestions; README.md says so.

const { SECTION, ORDINAL } = require('./sectionWords');

const INTAKE_QUESTIONS = [
  {
    id: 'goal',
    question: 'What are we working on today? (new song, overdubs, a hook, etc.)'
  },
  {
    id: 'genre',
    question: 'What\'s the genre or vibe? (hip-hop, R&B, rock... or say "skip")'
  }
];

const SKIP_RE = /^\s*(skip|s|n\/a|pass|no|nah|idk|not sure|dunno|nothing|whatever|nm|nvm)\s*$/i;

function isSkipCommand(text) {
  return SKIP_RE.test(String(text || '').trim());
}

// A message that wants an answer or some work done, and so is not the answer to
// "What are we working on?" or "What's the genre?". Deliberately narrow: "a new
// song", "make a beat" and "maybe hip-hop?" are still taken as answers.
const REQUEST_RE = /^(?:please\s+)?(?:(?:can|could|would|will) you\b|help\b|fix\b|explain\b|tell me\b|show me\b|give me\b|make (?:the|my|it|this|that|these|those|everything)\b)/i;
const PROBLEM_RE = /\b(?:is|are|sounds?|feels?)\s+(?:(?:a bit|a little|kind of|really|very|so)\s+)?(?:too|not|muddy|harsh|thin|boomy|boxy|dull|quiet|loud|distorted|clipping|off)\b/i;

// "Punch the chorus", "loop verse 2": a command that opens the message. "Loops for the
// verse" and "a punchy chorus" are answers.
const SECTION_PUNCH_RE = new RegExp(`^(?:please\\s+|let'?s\\s+)?(?:punch|loop|redo|re-?record)\\s+(?:(?:the|my|our|that|this)\\s+)?(?:(?:${ORDINAL}|last|final)\\s+)?(?:${SECTION})(?![a-z])`, 'i');

function wantsAnAnswer(message, isQuestion) {
  const text = String(message || '').trim();
  return Boolean(isQuestion) || REQUEST_RE.test(text) || PROBLEM_RE.test(text) || SECTION_PUNCH_RE.test(text);
}

function getNextQuestion(answers) {
  return INTAKE_QUESTIONS.find(q => !(q.id in answers)) || null;
}

function buildFirstMessage() {
  return `Hey! Quick session brief — ${INTAKE_QUESTIONS[0].question}`;
}

/**
 * Handles one turn of the intake flow.
 *
 * @param {string} message - user's message
 * @param {Object|null} intake - current intake state from sessionMemory
 * @param {boolean} isCommandMessage - true if the message matched a non-advice intent
 * @param {Object} [options]
 * @param {boolean} [options.greeting] - true if the message is only a hello
 * @returns {{ message: string|null, newIntakeState: Object }}
 *   message = null means bypass intake and proceed to normal processing.
 */
function handleIntakeMessage(message, intake, isCommandMessage, options = {}) {
  if (!intake) {
    intake = { started: false, complete: false, answers: {}, currentQuestion: null };
  }

  // If the user issues a real command at ANY point during intake, honor it:
  // bypass intake and let the command run rather than absorbing it as an answer
  // (e.g. "punch the chorus" typed instead of answering the genre question).
  if (isCommandMessage) {
    return {
      message: null,
      newIntakeState: { started: true, complete: true, answers: intake.answers || {}, currentQuestion: null }
    };
  }

  // First message, and not a command. The page opens by asking "What are we
  // working on?", so anything but a hello is the answer to that: keep it as the
  // goal and move on to the genre, rather than asking the same thing again.
  if (!intake.started && !options.greeting && String(message || '').trim()) {
    const answers = { goal: isSkipCommand(message) ? null : String(message).trim().slice(0, 150) };
    const nextQuestion = getNextQuestion(answers);
    return {
      message: nextQuestion.question,
      newIntakeState: {
        started: true,
        complete: false,
        answers,
        currentQuestion: nextQuestion.id
      }
    };
  }

  // First message is a hello: start with the first question
  if (!intake.started) {
    return {
      message: buildFirstMessage(),
      newIntakeState: {
        started: true,
        complete: false,
        answers: {},
        currentQuestion: INTAKE_QUESTIONS[0].id
      }
    };
  }

  // Intake is already in progress — record the answer to the current question
  const currentId = intake.currentQuestion;
  const answers = { ...intake.answers };

  if (currentId) {
    answers[currentId] = isSkipCommand(message) ? null : message.trim().slice(0, 150);
  }

  const nextQuestion = getNextQuestion(answers);

  if (!nextQuestion) {
    // All questions answered — wrap up intake
    const plain = (text) => text.replace(/[\s.!?,;:]+$/, '');
    const goalAck = answers.goal && plain(answers.goal) ? `Got it — ${plain(answers.goal)}.` : 'Got it.';
    const genreAck = answers.genre && plain(answers.genre) ? ` ${plain(answers.genre)} session, noted.` : '';
    return {
      message: `${goalAck}${genreAck} Let's make it happen — what do you need first?`,
      newIntakeState: { started: true, complete: true, answers, currentQuestion: null }
    };
  }

  return {
    message: nextQuestion.question,
    newIntakeState: {
      started: true,
      complete: false,
      answers,
      currentQuestion: nextQuestion.id
    }
  };
}

/**
 * Returns true when intake is done (either completed or bypassed by a command).
 */
function isComplete(intake) {
  return Boolean(intake && intake.complete);
}

module.exports = { handleIntakeMessage, isComplete, wantsAnAnswer };
