const { v4: uuidv4 } = require('uuid');

const VOCAL_KEYWORDS = ['vocal', 'vox', 'double', 'adlib', 'adlibs', 'lead vocal', 'harmony', 'bg vox', 'backing vocal'];
const VOCAL_COLOR = '#2ecc71';
const INSTRUMENT_COLOR = '#3498db';
const GROUPS = [
  { folder: 'Vocals', color: VOCAL_COLOR, colorWord: 'vocal green', kind: 'vocal' },
  { folder: 'Instruments', color: INSTRUMENT_COLOR, colorWord: 'instrument blue', kind: 'instrument' }
];

function isVocalTrack(trackName) {
  const lower = String(trackName || '').toLowerCase();
  return VOCAL_KEYWORDS.some(keyword => lower.includes(keyword));
}

// The REAPER script reports a folder parent as trackType "folder".
function isFolder(track) {
  return !!track && track.trackType === 'folder';
}

// Which folder each track sits in. The mock bridge says so (parentTrackId); the REAPER
// script gives each track's I_FOLDERDEPTH instead (1 opens a folder, -N closes N levels),
// so walk the list in order.
function folderOf(list) {
  const parent = new Map();
  const byId = new Map(list.map(t => [t.id, t]));
  if (list.some(t => t && t.parentTrackId !== undefined)) {
    for (const t of list) {
      if (t.parentTrackId && byId.has(t.parentTrackId)) parent.set(t.id, byId.get(t.parentTrackId));
    }
    return parent;
  }
  const stack = [];
  const ordered = [...list].sort((a, b) => (a.index || 0) - (b.index || 0));
  for (const t of ordered) {
    if (stack.length) parent.set(t.id, stack[stack.length - 1]);
    const depth = Number(t.folderDepth) || 0;
    if (depth >= 1) stack.push(t);
    else if (depth < 0) for (let i = 0; i < -depth && stack.length; i += 1) stack.pop();
  }
  return parent;
}

// What Organize would do now: per group, the tracks to move and those already in that
// folder. Folder tracks are never moved (they keep their own tracks).
function plan(list) {
  const parent = folderOf(list);
  const groups = GROUPS.map(g => ({ ...g, toMove: [], alreadyIn: [], folderExists: list.some(t => isFolder(t) && t.name === g.folder) }));
  const folders = [];
  for (const t of list) {
    if (isFolder(t)) {
      if (!GROUPS.some(g => g.folder === t.name)) folders.push(t.name);
      continue;
    }
    const g = groups[isVocalTrack(t.name) ? 0 : 1];
    const inFolder = parent.get(t.id);
    if (inFolder && inFolder.name === g.folder) g.alreadyIn.push(t.name);
    else g.toMove.push(t);
  }
  return { groups, folders };
}

const tracksWord = (n) => `${n} track${n === 1 ? '' : 's'}`;

function alreadyLine(groups) {
  const parts = groups.filter(g => g.alreadyIn.length).map(g => `${tracksWord(g.alreadyIn.length)} in "${g.folder}"`);
  return parts.length ? ` Already in place: ${parts.join(' and ')}.` : '';
}

module.exports = {
  name: 'organizeSessionTracks',
  description: 'Organize session tracks into labeled, color-coded folders by type.',

  async preview(bridge, args = {}) {
    const tracksResult = await bridge.listTracks();
    const tracks = (tracksResult && tracksResult.data) || [];
    const { groups } = plan(tracks);

    const proposedActions = [];
    for (const g of groups) {
      if (g.toMove.length === 0) continue;
      if (!g.folderExists) {
        proposedActions.push({
          id: uuidv4(),
          type: 'createFolderTrack',
          label: `Create "${g.folder}" folder`,
          description: `Create a "${g.folder}" folder track to group ${g.toMove.length} ${g.kind} track(s).`,
          riskLevel: 'medium',
          requiresConfirmation: true,
          args: { name: g.folder, color: g.color }
        });
      }
      for (const track of g.toMove) {
        proposedActions.push({
          id: uuidv4(),
          type: 'moveTrackToFolder',
          label: `Move "${track.name}" into ${g.folder} folder`,
          description: `Move "${track.name}" under the ${g.folder} folder track.`,
          riskLevel: 'medium',
          requiresConfirmation: true,
          args: { trackId: track.id, folderName: g.folder }
        });
        proposedActions.push({
          id: uuidv4(),
          type: 'setTrackColor',
          label: `Color-code "${track.name}"`,
          description: `Set "${track.name}" color to ${g.colorWord} (${g.color}).`,
          riskLevel: 'low',
          requiresConfirmation: false,
          args: { trackId: track.id, color: g.color }
        });
      }
    }

    const nothingToDo = proposedActions.length === 0;
    return {
      workflow: 'organizeSessionTracks',
      summary: nothingToDo
        ? (tracks.length === 0
          ? 'There are no tracks to organize.'
          : `Your tracks are already organized; there is nothing to move.${alreadyLine(groups)}`)
        : `Organize session tracks into labeled, color-coded folders.${alreadyLine(groups)}`,
      requiresConfirmation: !nothingToDo,
      nothingToDo,
      proposedActions,
      checklist: null,
      expectedOutcome: 'Tracks organized into vocal and instrument folders with consistent colors.'
    };
  },

  async execute(bridge, args = {}) {
    const tracksResult = await bridge.listTracks();
    if (!tracksResult || tracksResult.ok === false) {
      const why = tracksResult && (tracksResult.error || (tracksResult.errors || [])[0]);
      const summary = `Could not read the track list from REAPER${why ? ` (${why})` : ''}, so nothing was moved.`;
      return { workflow: 'organizeSessionTracks', summary, notDone: summary, proposedActions: [], moved: [], notMoved: [] };
    }
    const tracks = tracksResult.data || [];
    // Work from NAMES. Track ids are positional ("track_N") and every
    // moveTrackToFolder reorders tracks, invalidating the ids of tracks not yet
    // moved — so we re-resolve identity by name before each move.
    const { groups, folders } = plan(tracks);

    // What really happened, so the reply says that and not just "organized".
    const moved = [];     // { name, folder }
    const notMoved = [];  // track names left where they were
    const created = [];   // folders made this time

    for (const g of groups) {
      if (g.toMove.length === 0) continue;
      // Reuse a folder of that name from an earlier run instead of adding another.
      if (!g.folderExists) {
        await bridge.createFolderTrack({ name: g.folder, color: g.color });
        created.push(g.folder);
      }
      for (const { name } of g.toMove) {
        const list = (await bridge.listTracks()).data || [];
        const folder = list.find(t => t.name === g.folder && isFolder(t));
        const track = list.find(t => t.name === name && !isFolder(t));
        if (!folder || !track) {
          notMoved.push(name);
          continue;
        }
        // Colour first (no reorder), then nest (reorders — do it last per track).
        await bridge.setTrackColor({ trackId: track.id, color: g.color });
        const result = await bridge.moveTrackToFolder({ trackId: track.id, folderId: folder.id });
        if (result && result.ok === false) notMoved.push(name);
        else moved.push({ name, folder: g.folder });
      }
    }

    const count = (folderName) => moved.filter(m => m.folder === folderName).length;
    const parts = GROUPS.map(g => g.folder).filter(f => count(f) > 0).map(f => `${tracksWord(count(f))} into "${f}"`);
    const left = notMoved.length
      ? ` Left where ${notMoved.length === 1 ? 'it was' : 'they were'}: ${notMoved.map(n => `"${n}"`).join(', ')}.`
      : '';
    const already = alreadyLine(groups) + (folders.length
      ? ` Folder tracks were not moved: ${folders.map(n => `"${n}"`).join(', ')}.`
      : '');
    const result = {
      workflow: 'organizeSessionTracks',
      summary: `Moved ${parts.join(' and ')} and color-coded them.${left}${already}`,
      requiresConfirmation: true,
      proposedActions: [],
      checklist: null,
      expectedOutcome: 'Tracks organized into vocal and instrument folders with consistent colors.',
      moved,
      notMoved,
      alreadyIn: groups.flatMap(g => g.alreadyIn),
      foldersCreated: created,
      foldersLeft: folders
    };
    if (moved.length === 0) {
      const nothingToMove = groups.every(g => g.toMove.length === 0);
      if (nothingToMove) {
        // Already organized (an earlier run, or another tab's "yes"): nothing was created or moved.
        result.summary = tracks.length === 0
          ? 'There are no tracks to organize.'
          : `Your tracks are already organized; nothing was moved or created.${already}`;
      } else {
        // Nothing went into a folder: say so instead of reporting success.
        result.summary = 'No tracks were moved into folders.' + left;
        result.notDone = result.summary;
      }
    }
    return result;
  }
};
