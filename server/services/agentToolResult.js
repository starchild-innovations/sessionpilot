// SessionPilot for REAPER - what a READ tool sends back to Claude
//
// Two jobs:
//  - scrubPaths: file and folder locations inside any text (an error from the
//    REAPER script, a bridge message) become "<path>", so they do not reach
//    Claude. They usually hold the OS user name.
//  - fitToolResult: the reply always fits the size limit and is always valid
//    JSON. A large session first loses fields Claude does not plan with (meter
//    peaks, colours), then the long lists inside its summaries (recording) are
//    shortened; then tracks are left off the end with a note saying how
//    many, never cut in the middle of the text.

const RESULT_LIMIT = 16000;
const PATH_MARK = '<path>';

// A Windows drive path (C:\Users\x\..., D:/Music/...), a network path
// (\\server\share\...), a home or drive path on macOS/Linux (/Users/x/...,
// /home/x/..., ~/..., /Volumes/Studio SSD/..., /mnt/..., /media/...), or the
// shortened script path Lua puts in its errors ("...s\Alice\reaper\Bridge.lua:812:").
// Middle folders may hold spaces; the last part stops at a space, a quote or
// a colon, so "...Bridge.lua:1588: attempt to index nil" keeps its message.
const SEGMENTS = String.raw`(?:[^\\/\r\n"'<>|*?:]*[\\/])*[^\s\\/"'<>|*?:,;)\]]*`;
const PATH_IN_TEXT = new RegExp(
  String.raw`(?<![A-Za-z0-9_])[A-Za-z]:[\\/]` + SEGMENTS +
  String.raw`|\\\\[^\\\s"']+\\` + SEGMENTS +
  String.raw`|(?<![A-Za-z0-9_.])(?:~|/Users|/home|/root|/Volumes|/mnt|/media)/` + SEGMENTS +
  // Lua's "..." (or "…") then a partial path with at least one folder separator.
  String.raw`|(?:\.\.\.|…)[^\s\\/"'<>|*?:]*[\\/]` + SEGMENTS,
  'g'
);

function scrubText(text) {
  return typeof text === 'string' ? text.replace(PATH_IN_TEXT, PATH_MARK) : text;
}

// A copy of any value with every path inside its text replaced.
function scrubPaths(value, depth = 0) {
  if (typeof value === 'string') return scrubText(value);
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => scrubPaths(v, depth + 1));
  const out = {};
  for (const [key, v] of Object.entries(value)) out[key] = scrubPaths(v, depth + 1);
  return out;
}

// Track fields Claude does not plan with: live meter peaks and the colour.
const TRACK_DROP = new Set(['peakL', 'peakR', 'peaks', 'color', 'colour', 'meta']);

function compactTrack(track) {
  if (!track || typeof track !== 'object') return track;
  const out = {};
  for (const [key, v] of Object.entries(track)) {
    if (TRACK_DROP.has(key) || v === null || v === undefined) continue;
    if (key === 'takes' && Array.isArray(v)) { out.takeCount = v.length; continue; }
    if ((key === 'volume' || key === 'pan') && typeof v === 'number') { out[key] = Math.round(v * 1000) / 1000; continue; }
    out[key] = v;
  }
  return out;
}

function compactSession(state) {
  const out = { ...state };
  delete out.generatedAt;
  if (Array.isArray(out.tracks)) out.tracks = out.tracks.map(compactTrack);
  if (out.selectedTrack && typeof out.selectedTrack === 'object') {
    const { id, index, name } = out.selectedTrack;
    out.selectedTrack = { id, index, name };
  }
  if (Array.isArray(state.tracks) && state.tracks.some(t => t && Array.isArray(t.takes))) {
    out.takesNote = 'Takes are given as takeCount; call list_takes for one track\'s takes.';
  }
  return out;
}

// Lists inside the session's summaries (recording.tracksWithTakes, recording.armedTracks)
// grow with the track count. Keep the first few of each, with how many were left off,
// before any track is dropped: the counts beside them (armedTrackCount, totalTakeCount) stay.
const SUMMARY_LIST_KEEP = 10;
function compactSummaries(state) {
  const out = { ...state };
  for (const [key, value] of Object.entries(state)) {
    if (key === 'tracks' || key === 'selectedTrack' || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    let changed = null;
    for (const [inner, list] of Object.entries(value)) {
      if (!Array.isArray(list) || list.length <= SUMMARY_LIST_KEEP) continue;
      changed = changed || { ...value };
      changed[inner] = list.slice(0, SUMMARY_LIST_KEEP);
      changed[`${inner}NotShown`] = list.length - SUMMARY_LIST_KEEP;
    }
    if (changed) out[key] = changed;
  }
  return out;
}

// Keep the first n items of value[key] and say how many were left off.
function withFirst(value, key, n, total) {
  const out = { ...value, [key]: value[key].slice(0, n) };
  if (n < total) {
    out.notShown = { ...(value.notShown || {}), [key]: total - n };
    const parts = Object.entries(out.notShown).map(([k, count]) => `${count} more ${k === 'tracks' ? 'tracks' : k + ' entries'}`);
    out.note = `${parts.join(' and ')} not shown (the reply has a size limit). Ask about them by name.`;
  }
  return out;
}

// The largest n (0..total) for which make(n) fits, or -1 when none does.
function largestFitting(total, make, limit) {
  if (JSON.stringify(make(0)).length > limit) return -1;
  let lo = 0, hi = total;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(make(mid)).length <= limit) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// Long strings cut to max characters, at any depth.
function shortenStrings(value, max, depth = 0) {
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) + '…' : value;
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => shortenStrings(v, max, depth + 1));
  const out = {};
  for (const [key, v] of Object.entries(value)) out[key] = shortenStrings(v, max, depth + 1);
  return out;
}

/**
 * The text of a READ tool's tool_result: path-free, valid JSON, at most `limit` characters.
 */
function fitToolResult(value, limit = RESULT_LIMIT) {
  let v = scrubPaths(value);
  let text = JSON.stringify(v === undefined ? null : v);
  if (text.length <= limit) return text;
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    v = Array.isArray(v) ? { items: v } : { value: v };
  }

  const isSession = Array.isArray(v.tracks);
  if (isSession) {
    v = compactSession(v);
    text = JSON.stringify(v);
    if (text.length <= limit) return text;
    v = compactSummaries(v);
    text = JSON.stringify(v);
    if (text.length <= limit) return text;
  }

  // Shorten the lists: for a session the tracks first (markers, sections,
  // warnings and recent actions are kept), otherwise the longest first.
  const lists = Object.keys(v)
    .filter(k => Array.isArray(v[k]) && v[k].length > 0)
    .sort((a, b) => {
      if (isSession && (a === 'tracks') !== (b === 'tracks')) return a === 'tracks' ? -1 : 1;
      return JSON.stringify(v[b]).length - JSON.stringify(v[a]).length;
    });
  for (const key of lists) {
    const total = v[key].length;
    const make = n => withFirst(v, key, n, total);
    const n = largestFitting(total, make, limit);
    if (n >= 0) return JSON.stringify(make(n));
    v = make(0);
  }

  // Still too large: long text is cut, and in the end only a note is sent.
  const short = shortenStrings(v, 300);
  text = JSON.stringify(short);
  if (text.length <= limit) return text;
  return JSON.stringify({ note: 'This reply was too large to send. Ask about one track or one item at a time.' });
}

module.exports = { scrubPaths, scrubText, fitToolResult, RESULT_LIMIT };
