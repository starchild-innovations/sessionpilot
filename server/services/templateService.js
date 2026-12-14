// SessionPilot for REAPER - Session Template Service
// Saves and loads full session configurations as JSON templates.

const fs = require('fs').promises;
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const TEMPLATES_DIR = path.resolve(process.env.SESSIONPILOT_TEMPLATES_DIR || './templates');

// A template id is the UUID SessionPilot gave it when it was saved. Anything else
// (a name, "../package", an empty string) is not a template, and must never
// become part of a file path.
const TEMPLATE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notFound() {
  const err = new Error('Template not found.');
  err.code = 'TEMPLATE_NOT_FOUND';
  return err;
}

function templatePath(templateId) {
  if (typeof templateId !== 'string' || !TEMPLATE_ID_RE.test(templateId)) throw notFound();
  return path.join(TEMPLATES_DIR, `${templateId.toLowerCase()}.json`);
}

async function ensureDir() {
  try {
    await fs.mkdir(TEMPLATES_DIR, { recursive: true });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
}

/**
 * List all saved session templates.
 */
async function listTemplates() {
  await ensureDir();
  try {
    const files = await fs.readdir(TEMPLATES_DIR);
    const templates = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(TEMPLATES_DIR, file), 'utf-8');
        const tpl = JSON.parse(raw);
        templates.push({
          id: tpl.id,
          name: tpl.name,
          description: tpl.description || '',
          createdAt: tpl.createdAt,
          trackCount: (tpl.tracks || []).length,
          markerCount: (tpl.markers || []).length
        });
      } catch (e) {
        // Skip invalid files
      }
    }
    return templates;
  } catch (e) {
    return [];
  }
}

/**
 * Get a specific template by ID.
 */
async function getTemplate(templateId) {
  const filePath = templatePath(templateId);
  await ensureDir();
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (e) {
    // Never pass the file system's message on: it holds the full path.
    throw notFound();
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error('That template file could not be read.');
  }
}

/**
 * Find a saved template by the name the user gave it. An exact name wins
 * (ignoring case); otherwise a single template whose name contains the words.
 * Returns { template } or { matches: [...] } when several fit, or {} for none.
 */
async function findTemplateByName(name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return {};
  const all = await listTemplates();
  const exact = all.filter((t) => String(t.name || '').toLowerCase() === wanted);
  if (exact.length === 1) return { template: exact[0] };
  if (exact.length > 1) return { matches: exact };
  const partial = all.filter((t) => String(t.name || '').toLowerCase().includes(wanted));
  if (partial.length === 1) return { template: partial[0] };
  if (partial.length > 1) return { matches: partial };
  return {};
}

/**
 * Save current session state as a template.
 */
async function saveTemplate(bridge, name, description) {
  if (name !== undefined && name !== null && typeof name !== 'string') throw new Error('Give the template a name. Nothing was saved.');
  await ensureDir();
  const id = uuidv4();

  const [sessionResult, tracksResult, markersResult] = await Promise.all([
    bridge.getProjectSummary(),
    bridge.listTracks(),
    bridge.getMarkersAndRegions()
  ]);

  // A list REAPER did not give is not an empty one: saving it would make a template
  // without tracks and call it done.
  const unread = [[tracksResult, 'tracks'], [markersResult, 'markers'], [sessionResult, 'tempo']]
    .find(([result]) => !result || result.ok === false || !result.data);
  if (unread) throw new Error(`REAPER did not answer when asked for the session's ${unread[1]}, so no template was saved. Try again.`);

  const session = sessionResult.data || {};
  const tracks = tracksResult.data || [];
  const markersData = markersResult.data || {};

  const template = {
    id,
    name: String(name || session.projectName || 'Untitled Template').trim().slice(0, 100),
    description: String(description || '').slice(0, 500),
    createdAt: new Date().toISOString(),
    bpm: session.bpm,
    sampleRate: session.sampleRate,
    tracks: tracks.map(t => ({
      name: t.name,
      color: t.color,
      trackType: t.trackType || 'audio',
      midiInput: t.midiInput || null,
      instrumentPlugin: t.instrumentPlugin || null,
      fxNames: t.fxNames || [],
      volume: t.volume,
      pan: t.pan,
      folderDepth: t.folderDepth || 0
    })),
    markers: (markersData.markers || []).map(m => ({
      name: m.name,
      position: m.position,
      bar: m.bar
    })),
    regions: (markersData.regions || []).map(r => ({
      name: r.name,
      start: r.start,
      end: r.end,
      startBar: r.startBar,
      endBar: r.endBar
    }))
  };

  await fs.writeFile(path.join(TEMPLATES_DIR, `${id}.json`), JSON.stringify(template, null, 2));
  return template;
}

/**
 * Load a template into the current session by creating tracks, markers, and regions.
 */
async function loadTemplate(bridge, templateId) {
  const template = await getTemplate(templateId);
  const results = [];
  let markersCreated = 0;
  let regionsCreated = 0;

  // Create tracks
  for (const t of (template.tracks || [])) {
    try {
      let result;
      if (t.trackType === 'midi' || t.trackType === 'instrument') {
        result = await bridge.createMidiTrack({
          name: t.name,
          color: t.color,
          instrument: t.instrumentPlugin
        });
      } else if (t.folderDepth >= 1) {
        result = await bridge.createFolderTrack({ name: t.name, color: t.color });
      } else {
        result = await bridge.createTrack({ name: t.name, color: t.color });
      }
      const made = !!(result && result.ok !== false);
      results.push({ action: 'createTrack', name: t.name, ok: made });
      // Put the saved level and pan back on the new track.
      const newId = made && result.data && result.data.id;
      if (newId && Number.isFinite(t.volume) && t.volume !== 1) {
        await bridge.setTrackVolume({ trackId: newId, volume: Math.max(0, Math.min(4, t.volume)) });
      }
      if (newId && Number.isFinite(t.pan) && t.pan !== 0) {
        await bridge.setTrackPan({ trackId: newId, pan: Math.max(-1, Math.min(1, t.pan)) });
      }
    } catch (e) {
      results.push({ action: 'createTrack', name: t.name, ok: false, error: e.message });
    }
  }

  // Create markers
  for (const m of (template.markers || [])) {
    try {
      const made = await bridge.insertMarker({ name: m.name, position: m.position, bar: m.bar });
      if (made && made.ok !== false) markersCreated += 1;
    } catch (e) { /* non-fatal */ }
  }

  // Create regions
  for (const r of (template.regions || [])) {
    try {
      const made = await bridge.createRegion({
        name: r.name, start: r.start, end: r.end,
        startBar: r.startBar, endBar: r.endBar
      });
      if (made && made.ok !== false) regionsCreated += 1;
    } catch (e) { /* non-fatal */ }
  }

  // Count what REAPER confirmed, not what was asked for.
  const tracksCreated = results.filter((r) => r.ok).length;
  return {
    template: template.name,
    tracksCreated,
    tracksFailed: results.length - tracksCreated,
    markersCreated,
    regionsCreated,
    results
  };
}

/**
 * Delete a template.
 */
async function deleteTemplate(templateId) {
  const filePath = templatePath(templateId);
  await ensureDir();
  try {
    await fs.unlink(filePath);
  } catch (e) {
    throw notFound();
  }
  return { deleted: templateId };
}

module.exports = {
  listTemplates,
  getTemplate,
  findTemplateByName,
  saveTemplate,
  loadTemplate,
  deleteTemplate
};
