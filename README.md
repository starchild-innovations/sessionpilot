# SessionPilot for REAPER

Published by [Starchild Innovations](https://starchildinnovations.com).

AI Recording Workflow Assistant for REAPER DAW. SessionPilot's core promise is **your session never gets stuck** — it monitors your session health in real time, greets new sessions with a quick brief, guides you through recording workflows in natural language, and remembers your preferences across sessions.

## Features

### AI Workflow Intelligence
- Natural language recording assistant (text, voice, and quick-action buttons)
- **Two assistant modes** ([details](#assistant-modes)) — a fast, deterministic **Default** mode, and an **AI Engineer** mode where an LLM agent inspects live session state and proposes multi-step plans you confirm before anything runs
- Session intake flow — two quick questions at the start of each session (goal + genre)
- **"What should I do next?"** session advisor — context-aware suggestions based on current session state
- Persistent user profile — remembers your preferred track style, punch-in method, genre, octave and custom notes across sessions
- Optional Claude LLM fallback (Default mode) for ambiguous or complex messages
- Context-aware fallback suggestions based on live session state

### Session Health Monitoring
- **Real-time health warnings** in the sidebar — proactively flags issues on every state update:
  - Recording with no armed tracks
  - Armed tracks with input monitoring off
  - Duplicate inputs on multiple armed tracks
  - No input assigned to armed track
  - FX-heavy chains while tracking (latency risk)
  - No tracks in session
- Severities: error (red), warning (amber), info (blue)

### Recording Workflows
- Vocal session setup (lead, doubles, adlibs, full stack)
- Punch-in and loop-punch preparation (the punch loop also asks REAPER for a pre-roll, and says so if REAPER didn't confirm it)
- A list of a track's takes, with the one that plays now. Choosing and splitting takes is done in REAPER
- Song structure marking (verse/chorus/bridge markers and regions)
- Batch recording setup (playlist-style multi-song sessions)

### Track & Session Control
- Transport controls (play, stop, record, pause, go-to-bar) from chat, voice, keyboard, or UI
- Keyboard shortcuts (Space, R, Home, End, Esc)
- Volume and pan control via voice commands, chat, or UI sliders
- Plugin management per track: list ("show the plugins on lead vocal"), remove ("remove the delay from lead vocal"), bypass, and parameter control. SessionPilot can't add a plugin yet. Loading a saved FX chain or track template works in the simulated session only; the REAPER script can't load them yet, and SessionPilot says so instead of reporting it done
- FX parameter control with sliders (EQ freq, compressor threshold, etc.): click a plugin in the Selected Track panel to see its first 12 settings
- MIDI/instrument track creation, set to record from every MIDI input. If REAPER can't load the plugin you named, SessionPilot says so
- Session templates: save a session's track layout (names, colours, levels, pan), markers and regions, and add them to another session
- Track organization with folder management, color-coding, and rough mixing
- Checks for "I can't hear myself" and "my input level is low": the reply lists what is wrong in the session (nothing armed, monitoring off, no input, muted) and what to look at on your interface. SessionPilot can't measure your audio level
- Markers: add one ("add a marker called Hook at bar 12") and go to one ("go to chorus", "jump to verse 2"). A marker with exactly that name comes before one that only contains it, such as Pre-Chorus, and the reply names the one it went to. SessionPilot can't move, rename, recolour or delete a marker yet; it says so and changes nothing, so do that in REAPER
- Undo/redo with history log. With REAPER connected this is REAPER's own undo; the simulated session undoes its last 50 changes
- Start a render of the mix or stems with the settings last used in REAPER's Render window

### MIDI Composition
- Natural language MIDI composition — chord progressions, scale runs, and direct note entry
- Music theory engine powered by [tonal](https://github.com/tonaljs/tonal) (chords, scales, voicings)

### UI
- Peak meter visualization (per-track sidebar meters and selected track stereo meter)
- Track type detection and display (audio, MIDI, instrument, folder)
- Action preview and confirmation for destructive operations
- While REAPER is recording, SessionPilot refuses to remove a plugin, load a plugin preset or track template, start a render, or run Organize, Rough Mix or Batch Record. Other changes are still allowed
- Command chaining ("arm track then hit record")
- Action queue for sequential command execution
- Voice command help overlay (press ? or click help button)
- Real-time session state display via WebSocket with file-change-driven updates

## Assistant Modes

SessionPilot runs in one of two modes, switchable at any time from the **Mode: Default / Mode: AI Engineer** toggle in the UI. Your choice is saved per user in `user_profile.json`, so it persists across sessions.

### Default mode (default)

Deterministic, regex-first command routing with a narrow LLM fallback for ambiguous phrasing. Most commands never reach an LLM, so they are fast and free. With `ANTHROPIC_API_KEY` set, ambiguous messages and session-advisor requests go to Claude (see [Data and AI services](#data-and-ai-services)); with no key, nothing leaves your computer except voice audio, if you use voice control. Best when you want quick, predictable, hands-on control of the session.

### AI Engineer mode

Routes non-trivial requests to an LLM agent (`claude-sonnet-5-5` by default, set by `ANTHROPIC_MODEL`, with prompt caching to keep cost down) that can inspect live session state — tracks, FX, takes, transport — and propose a multi-step plan for you to review before anything runs. Trivial, unambiguous commands (play, stop, arm, mute, solo, undo/redo, transport navigation, etc.) still execute instantly and deterministically, typed or spoken, even while in AI mode — they don't need to go through the agent. Reads (inspecting the session) happen automatically as the agent reasons; any action the agent proposes always requires your confirmation first. Each step is listed with the track, plugin and value it will act on, worked out by SessionPilot and not taken from Claude's wording. If a plugin step names no track, you are asked which one.

Each message goes to Claude on its own, without the earlier chat. If Claude answers with a question, send the whole request again with the answer in it.

### Requirements and cost

AI Engineer mode requires `ANTHROPIC_API_KEY` to be set on an account with API credits. It uses `claude-sonnet-5-5` (or `ANTHROPIC_MODEL`) with prompt caching to keep per-request cost low. If the key is missing, the account has no credits, or Claude declines or cuts off a reply, AI mode falls back to Default-mode behavior for that message rather than failing. A cut-off plan is never shown, even if some of its steps arrived.

## Quick Start

Needs Node.js 22 or later. SessionPilot starts with a simulated REAPER session, so you can try it before connecting REAPER (see [Connecting to REAPER](#connecting-to-reaper)).

```
git clone https://github.com/starchild-innovations/sessionpilot.git
cd sessionpilot
npm install
cp .env.example .env    # Windows: copy .env.example .env
npm start
# Open http://localhost:3000
```

To use AI Engineer mode, put your key after `ANTHROPIC_API_KEY=` in `.env` and restart. Leave it empty to use the built-in rules only.

If another program already uses port 3000, SessionPilot says so and stops. Set another port in `.env` (for example `PORT=3001`) and open that address instead.

### Updating

Stop SessionPilot, then in its folder run:

```
git pull
npm install
npm start
```

Your preferences and templates are kept. Reload the page in your browser. If the release notes say the REAPER script changed, also stop the running script in REAPER and load it again (see [Connecting to REAPER](#connecting-to-reaper)).

Run the test suite (no extra dependencies — uses Node's built-in test runner):

```
npm test
```

## Architecture Overview

```
+----------------------------------------------------------------------+
|                      Frontend (Vanilla JS)                            |
|  Chat | Transport | Voice | Quick Actions | Shortcuts | Help Overlay  |
+----------------------------------+-----------------------------------+
                                   | REST + WebSocket
+----------------------------------+-----------------------------------+
|                       Express Backend                                |
|  Chat Orchestrator                                                   |
|   - Default mode: AI Orchestrator (regex) -> LLM Planner (fallback)  |
|   - AI mode: Agent Planner (Claude tool-use loop) + Tool Registry    |
|  Workflow Service (17 workflows) | Music Theory | Template Service    |
|  Action Routes (60+ bridge methods)                                  |
+----------------------------------+-----------------------------------+
                                   | Bridge Interface
+----------------------------------+-----------------------------------+
|                    REAPER Bridge Layer                                |
|  MockBridge (dev) | JsonQueueBridge (file IPC) | (future: WS/HTTP)   |
+----------------------------------+-----------------------------------+
                                   | JSON file queue
+----------------------------------+-----------------------------------+
|              SessionPilotBridge.lua (REAPER ReaScript)               |
+----------------------------------------------------------------------+
```

### Key Directories

- `server/` - Express backend
  - `bridge/` - REAPER bridge abstraction and implementations
  - `services/` - AI orchestrator, chat orchestrator, workflow service, music theory, template service, session health check, intake service, user profile, preference parser, action log, session memory, and the AI-mode agent (agent planner, agent context, tool registry)
  - `workflows/` - Individual workflow handlers
  - `routes/` - REST API endpoints
  - `models/` - Data model factories
  - `websocket/` - WebSocket server (broadcasts session state + health warnings)
- `public/` - Frontend
  - `components/` - UI components (sidebar with health warnings, chat, track panel, etc.)
  - `modules/` - State management, API client, WebSocket client
- `reaper/` - REAPER Lua bridge script

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `USE_REAL_BRIDGE` | `0` | Set to `1` to use the JSON queue bridge with a real REAPER instance |
| `REAPER_BRIDGE_DIR` | `./reaper_bridge` | Path to the bridge directory (commands/, results/, state.json; SessionPilot writes each command into outgoing/ first and moves it into commands/) |
| `ANTHROPIC_API_KEY` | (none) | Optional for Default mode (enables Claude LLM fallback and AI session advisor). **Required for AI Engineer mode** — see [Assistant Modes](#assistant-modes). |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Claude model for every request (planner, advisor and AI Engineer mode) |
| `SESSIONPILOT_PLANNER_MODE` | `heuristic` | `heuristic` (default): built-in planners first, then Claude for messages they cannot place. `heuristic-only`: built-in planners only, no LLM in Default mode. `off`: no planners at all, only direct commands and workflows. These settings apply to Default mode only: AI Engineer mode always uses Claude when a key is set. To send Claude nothing, stay in Default mode with `heuristic-only` or `off`, or leave `ANTHROPIC_API_KEY` empty. |
| `ANTHROPIC_TIMEOUT_SECONDS` | `150` | How long one Claude request may take; it is retried once, then SessionPilot answers from its built-in rules |
| `SESSIONPILOT_TEMPLATES_DIR` | `./templates` | Folder where session templates are saved |
| `USER_PROFILE_PATH` | `./user_profile.json` | File where your saved preferences and notes are kept |
| `PORT` | `3000` | Server port |
| `HOST` | `127.0.0.1` | Address to listen on. Only this computer can connect by default; to use it from another device (a tablet in the studio, say), set this computer's network address here, or `0.0.0.0` plus that address or name in `ALLOWED_HOSTS`. SessionPilot has no login. |
| `ALLOWED_HOSTS` | none | Extra host names SessionPilot answers to. By default it answers only `localhost`, `127.0.0.1` and `[::1]`, and refuses changes sent from other sites. |

## Connecting to REAPER

The app defaults to `MockReaperBridge` for easy first-run. To connect to a real REAPER instance:

### Option 1: JSON queue bridge

1. In REAPER, open **Actions > Show action list > New action > Load ReaScript**, and pick `reaper/SessionPilotBridge.lua` **from this folder**. Do not copy it elsewhere: it uses the `reaper_bridge` folder at the top of this repo, which is where the server looks by default.
2. Run the script. It keeps running in the background.
3. In `.env`, set `USE_REAL_BRIDGE=1`, then start the server with `npm start`.

If you do copy the script elsewhere, it uses a `reaper_bridge` folder one level above the folder it is in. Set `REAPER_BRIDGE_DIR` in `.env` to that folder so the server uses it too.

### Option 2: Custom bridge

Extend `ReaperBridge` base class and implement all methods. The bridge contract ensures the rest of the app works unchanged.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | /api/health | Health check with bridge status and system info |
| GET | /api/session | Project summary |
| GET | /api/tracks | All tracks |
| GET | /api/selected-track | Currently selected track |
| GET | /api/connection-status | Bridge connection status |
| GET | /api/markers | Markers and regions |
| GET | /api/workflows | Available workflows |
| POST | /api/chat | Send message to AI assistant |
| POST | /api/actions/execute | Execute action or workflow (a workflow that asks before it changes the session needs `"confirmed": true`; `GET /api/workflows` lists which with `requiresConfirmation`) |
| POST | /api/actions/preview | Preview workflow actions |
| GET | /api/transport | Current transport state (play/stop/record position) |
| GET | /api/tracks/:id/fx/:idx/params | FX parameters for a specific plugin |
| GET | /api/session-templates | List saved session templates |
| GET | /api/session-templates/:id | Get a specific template |
| POST | /api/session-templates | Save current session as template |
| POST | /api/session-templates/:id/load | Load a session template |
| DELETE | /api/session-templates/:id | Delete a session template |
| GET | /api/action-log | Recent action history |
| GET | /api/assistant-mode | Current assistant mode (`default` or `ai`) |
| POST | /api/assistant-mode | Switch assistant mode (`{ "mode": "default" \| "ai" }`) |

## WebSocket

Connect to `ws://localhost:3000` for real-time updates:

- `session_update` - session state push (file-change-driven + interval fallback)
- `initial_state` - sent on connection
- `transport_update` - transport state changes
- `action_executed` - sent when actions complete
- `peak_update` - track peak meter data (250ms poll)
- `health_warnings` - session health check results (sent on every state cycle)

## MCP Server Compatibility

The bridge layer is designed for future MCP server exposure:

- Bridge read methods -> MCP resources/read tools
- Bridge action methods -> MCP tools
- Workflow preview/execute -> Higher-level MCP tools

Method signatures use JSON-schema-friendly argument objects.

## Built-in Workflows

| Workflow | Description |
|----------|-------------|
| setupLeadVocal | Create and arm a lead vocal track |
| setupLeadDoubleAdlib | Full vocal stack with folder |
| preparePunchIn | Set up punch-in with markers and regions |
| organizeSessionTracks | Sort tracks into folders |
| colorCodeVocals | Color-code vocal tracks by role |
| diagnoseMonitoringIssue | Check why you can't hear yourself, and list what it found |
| diagnoseLowInputIssue | Check for causes of a low input level, and list what it found |
| setupHeadphoneMix | Create a "Cue Mix" track with a send from the selected vocal track. In REAPER you add the reverb yourself for now (see below) |
| compTakes | List a track's takes and say which one plays now |
| roughMix | Quick rough mix: levels for the lead and adlibs, panned doubles, and a new "Vocal Bus" with a send from each. It finds tracks with Lead Vocal, Double L, Double R or Adlib in their names, one for each part, and says which it didn't find and which similar ones it left alone |
| markSongStructure | Mark verse/chorus/bridge sections with markers and regions |
| sessionNotes | Add timestamped session notes as markers |
| preflightCheck | Check that the session is ready to record, list what isn't, and offer to arm the selected track or turn monitoring on |
| quickPunchLoop | Loop a bar range for punch-ins: time selection, loop, track armed, monitoring on. It asks REAPER for a pre-roll too; if the reply says that wasn't confirmed, turn pre-roll on in REAPER's "Metronome and pre-roll settings". Crossfades follow your REAPER settings |
| manageFxChain | List, remove, or bypass FX plugins on tracks (loading an FX chain: simulated session only) |
| batchRecording | Playlist-style multi-song recording setup with markers and regions |
| exportBounce | Start REAPER's render of the mix, stems, or both. Format, sample rate, bit depth, folder and the stems setting come from REAPER's Render window; set them there first |

A workflow you type is shown first and runs as a whole when you confirm it. Some run without that step: the **New Vocal Track** and **Color Vocals** buttons run when you click them, and so do these when you say them: a lead vocal track, vocal colors, a punch-in, a punch loop, a session note, and song sections you name with their bars. (**Song Map**, or "mark the song structure" with no sections named, shows a common layout and waits.) The checks and the take list change nothing, so they answer at once. Only one workflow runs at a time: a "yes" from another tab while one is running starts nothing and says so. If REAPER refuses a step or stops answering part-way, SessionPilot says which step did not work instead of reporting the workflow as done. Running "organize tracks" again reuses the Vocals and Instruments folders and moves only the tracks that are not in them yet; when every track is already in place it says so and changes nothing. Running "rough mix" again sets the levels and panning again but adds no sends once "Vocal Bus" exists, because a second send would double the level. The headphone mix creates the "Cue Mix" track and the send; with REAPER connected, add a reverb to that track yourself, because the REAPER script can't load plugin chains yet.

## Direct Actions

These actions have no workflow preview. Spoken, a safe action runs at once. Typed, these run at once too, in both modes, when the message is that command and nothing else: play, stop, pause, record, go to a bar, a section, the start or the end, arm, disarm, monitoring, mute, solo, undo and redo. Anything else you type is shown as a proposed action and runs when you click **Execute All** or type "yes"; type "cancel" to drop it. SessionPilot changes one track at a time: a command that names two tracks, or something that isn't a track ("mute the chorus"), changes nothing and is asked about. Mute and solo hold for the whole song, so "mute the bass for the chorus" changes nothing and says so. While REAPER is playing or recording, "stop" always means the transport:

| Action | Description |
|--------|-------------|
| play, stop, pause, record | Transport controls |
| goToPosition, goToStart, goToEnd | Cursor navigation (supports bar numbers) |
| goToMarker | Navigate to a named marker or region ("chorus", "verse 2") |
| armTrack, disarmTrack | Recording arm toggle |
| toggleMonitoring | Input monitoring on/off |
| muteTrack, soloTrack | Track mute/solo |
| setTrackVolume, setTrackPan | Volume and pan control |
| createTrack, renameTrack, duplicateTrack | Track management |
| createMidiTrack | Create MIDI/instrument track with optional plugin |
| moveTrackToFolder | Move track into a folder track |
| insertMarker, createRegion | Markers and regions |
| saveSessionTemplate, loadSessionTemplate | Save the session layout as a template, or add a saved one to the session |
| insertMidiNotes | Write MIDI notes into a track (chords, scales, melodies) |
| createMidiItem | Create an empty MIDI item on a track |
| getFxParameters, setFxParameter, setFxPreset | FX parameter control |
| getTrackFx, removeFx, toggleFxBypass | FX management |
| getTrackPeaks | Real-time peak meter data |
| undo, redo | Undo/redo history |
| renderProject, renderStems | Start a render with the settings last used in REAPER |

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| Space | Play / Pause toggle |
| Escape | Close an open dialog or the help window; otherwise stop transport |
| R | Toggle recording |
| Home | Go to start |
| End | Go to end |
| ? | Show help overlay |

Shortcuts are active when the chat input is not focused.

## Voice Commands

With voice control enabled (Web Speech API), you can say:

- "Hit play" / "Stop" / "Pause" / "Hit record" / "Roll tape"
- "Go to start" / "From the top" / "Go to bar 16"
- "Go to chorus" / "Go to verse 2" / "Jump to marker Bridge"
- "Play from the chorus" / "Play from bar 17" / "Start recording at bar 9" (the cursor goes there first)
- "Punch in on the chorus" / "Loop verse 2" (a section you have marked; one that isn't marked is asked about)
- "Mark verse 1 at bar 9 and chorus 1 at bar 25"
- "Arm this track" / "Disarm" / "Solo" / "Mute"
- "Volume up" / "Louder" / "Volume 80%" / "Turn down"
- "Pan left" / "Pan right" / "Pan center" / "Pan 50% left"
- "Set me up to record vocals" / "Punch loop bars 8 to 16"
- "Preflight check" / "Rough mix" / "Comp takes"
- "Create a MIDI track" / "Create a MIDI track with Serum" / "Add an instrument track with ReaSynth"
- "Chord progression with C, Am, F, G" / "Chords using C major and E minor"
- "Play a C major scale" / "Write A minor pentatonic scale in octave 3"
- "Write midi notes C4 E4 G4 B4"
- "Show me the parameters" / "Set mix to 0.5 on the delay" (plugin settings take values on the plugin's own scale, which "Show me the parameters" lists; SessionPilot does not convert dB, Hz or ms yet and says so)
- "Save template as My Session" / "Load template Vocal Session" / "List my templates"
- "What should I do next?" / "Now what?" / "What's the move?"
- "I always track dry" / "My genre is hip-hop" / "Remember that I punch in by region"
- "Undo" / "Redo"

## Session Health Monitoring

SessionPilot analyzes your session on every state update and surfaces warnings in the sidebar before they derail your workflow:

| Warning | Severity | Condition |
|---------|----------|-----------|
| Recording but no tracks armed | Error | Transport rolling, no armed tracks |
| Monitoring off on armed track | Warning | Armed track has input monitoring disabled |
| Same input on multiple armed tracks | Warning | Two armed tracks share an input — double-recording |
| No input assigned on armed track | Info | Armed track has no input source set |
| FX-heavy chain on armed track | Warning | 4+ plugins on a tracking chain (latency risk) |
| Session has no tracks | Info | Empty session |

Warnings appear color-coded in the left sidebar and clear automatically when resolved.

## Session Intake

At the start of each new session, SessionPilot asks two quick questions to brief itself on what you're working on:

1. **What are we working on today?** — goal (new song, overdubs, a hook, etc.)
2. **What's the genre or vibe?**

Say `skip` to bypass any question. If your first message is already a command (e.g. "arm the vocal track"), a question ("why does my vocal sound muddy?") or a request ("make the vocals sit better in the mix"), intake is skipped automatically and you go straight to work.

The answers are kept for this chat only. They are not sent to Claude and do not change the suggestions yet. To have your genre taken into account, save it as a preference: "my genre is hip-hop".

## Session Advisor

Ask "what should I do next?" (or "now what?", "what's the move?") at any point and SessionPilot gives one concrete, context-aware suggestion:

- Recording in progress → encourages you to stay focused
- Tracks armed but not rolling → confirms you're ready and suggests preflight or record
- Takes exist but nothing armed → suggests comping or punching in
- Fresh session → recommends setting up a first track
- No song sections marked → suggests running `markSongStructure`

When `ANTHROPIC_API_KEY` is set, the advisor uses Claude for richer, session-specific guidance. Otherwise a fast heuristic path runs locally.

## User Profile & Preferences

SessionPilot remembers your working preferences across sessions in `user_profile.json`:

| Preference | Example phrase |
|------------|----------------|
| Track style | "I always track dry" / "I prefer tracking wet" |
| Punch-in method | "I punch in by region" / "punch-ins by track" |
| Hook workflow | "My hook workflow is comp then tune" |
| Naming convention | "My naming convention is Artist_Title_Take" |
| Preferred octave | "preferred octave 3" |
| Genre | "I make hip-hop" / "my genre is R&B" |
| Freeform notes | "Remember that I always use a click with reverb" |

The preferred octave is used for every scale and chord that doesn't name one. The other preferences matter only with `ANTHROPIC_API_KEY` set: Claude is sent a summary of them (see [Data and AI services](#data-and-ai-services)); the built-in rules don't use them yet.

## MIDI Composition

SessionPilot can write MIDI notes directly into REAPER from natural language. The music theory engine uses [tonal](https://github.com/tonaljs/tonal) to resolve chord names, scales, and note names into MIDI data.

### Chord Progressions

```
"chord progression with C, Am, F, G"
"create a chord progression using C major, E minor, and G dominant 7"
"write chords Dm7, G7, Cmaj7 with half notes"
"chords using F sharp minor and B flat major in octave 3"
```

Supports major, minor, 7th, maj7, dim, aug, sus, and more. Natural language names like "C major", "E minor", "G dominant 7", "F sharp minor" are normalized automatically.

### Scale Runs

```
"play a C major scale"
"write A minor pentatonic scale in octave 3"
"create a D dorian scale"
"E flat blues scale"
```

Supports major, minor, pentatonic, blues, dorian, mixolydian, lydian, phrygian, locrian, harmonic minor, melodic minor, whole tone, and more.

### Direct Note Entry

```
"write midi notes C4 E4 G4 B4"
"insert midi notes D3 F#3 A3"
```

Notes are written sequentially as quarter notes. Chords, scales and notes go on the selected track when it is a MIDI or instrument track; otherwise a new MIDI track is created for them.

### Options

- **Octave**: "in octave 3" (default: your preferred octave, or 4)
- **Duration**: "whole notes", "half notes", "quarter notes", "2 beats each"
- **Velocity**: "soft" (60), "loud" (120), "velocity 100"

## Session Templates

Save a session's layout and add it to another session:

```
"save template as My Vocal Session"
"list my templates"
"load template My Vocal Session"
```

Templates are stored as JSON files in the `templates/` directory. A template holds each track's name, colour, type, level and pan, plus the markers and regions. It does not hold effect plugins, routing or audio (an instrument track keeps its instrument). Loading a template adds its tracks, markers and regions to the session that is open; it does not replace what is there.

## Command Chaining

You can chain multiple commands with "then":

- "Arm track then hit record"
- "Go to bar 8 then hit play"
- "Stop then go to start"

Typed, a chain becomes one plan that lists every step; click **Confirm plan**, or type "yes", and the steps run in the order you typed them. Spoken, each part runs in turn, as if you had said it on its own. Either way the chain stops at a part SessionPilot can't act on (a track it can't find, for example) and tells you what it left out. "It" means the track of the step before, so "select the bass then mute it" mutes the bass, and "create a track called Harmony then arm it" arms the new track. A step checks its track again just before it runs. If that place now holds another track, the step finds its own track by name or changes nothing and tells you.

## Data and AI services

- With `ANTHROPIC_API_KEY` set, your requests are sent to Anthropic (Claude) with a description of your session: project name, tempo, track names with their plugins and take counts, sections and health warnings, plus your saved preferences: track style, punch-in method, hook workflow, naming convention, genre, preferred octave and your three newest notes, word for word. In AI Engineer mode the agent can also fetch, while it plans, each track's volume, pan, mute, solo and arm state, markers, your recent SessionPilot actions, plugin settings and take lists. It is not sent the project's file path, your older notes, your intake answers or the earlier chat messages. Without a key, SessionPilot uses built-in rules and sends nothing to Anthropic.
- Voice control uses your web browser's speech recognition, which may send audio to Google or Microsoft, depending on the browser.
- Your profile and preferences are saved on your computer, in `user_profile.json`.

## Security

Please report security problems privately, as described in the [security policy](https://github.com/starchild-innovations/.github/blob/main/SECURITY.md), not in a public issue.

## Contributing

Issues and pull requests are welcome. See the [contributing guide](https://github.com/starchild-innovations/.github/blob/main/CONTRIBUTING.md).

## License

MIT. Copyright (c) 2026 Starchild Innovations LLC. See [LICENSE](LICENSE).
