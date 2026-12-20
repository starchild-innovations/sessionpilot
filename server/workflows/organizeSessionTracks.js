const { v4: uuidv4 } = require('uuid');

const VOCAL_KEYWORDS = ['vocal', 'vox', 'double', 'adlib', 'adlibs', 'lead vocal', 'harmony', 'bg vox', 'backing vocal'];
const VOCAL_COLOR = '#2ecc71';
const INSTRUMENT_COLOR = '#3498db';

function isVocalTrack(trackName) {
  const lower = trackName.toLowerCase();
  return VOCAL_KEYWORDS.some(keyword => lower.includes(keyword));
}

function isInstrumentTrack(trackName) {
  return !isVocalTrack(trackName);
}

module.exports = {
  name: 'organizeSessionTracks',
  description: 'Organize session tracks into labeled, color-coded folders by type.',

  async preview(bridge, args = {}) {
    const tracksResult = await bridge.listTracks();
    const tracks = tracksResult.data || [];
    const vocalTracks = tracks.filter(t => isVocalTrack(t.name));
    const instrumentTracks = tracks.filter(t => isInstrumentTrack(t.name));

    const proposedActions = [];

    if (vocalTracks.length > 0) {
      proposedActions.push({
        id: uuidv4(),
        type: 'createFolderTrack',
        label: 'Create "Vocals" folder',
        description: `Create a "Vocals" folder track to group ${vocalTracks.length} vocal track(s).`,
        riskLevel: 'medium',
        requiresConfirmation: true,
        args: { name: 'Vocals', color: VOCAL_COLOR }
      });

      for (const track of vocalTracks) {
        proposedActions.push({
          id: uuidv4(),
          type: 'moveTrackToFolder',
          label: `Move "${track.name}" into Vocals folder`,
          description: `Move "${track.name}" under the Vocals folder track.`,
          riskLevel: 'medium',
          requiresConfirmation: true,
          args: { trackId: track.id, folderName: 'Vocals' }
        });

        proposedActions.push({
          id: uuidv4(),
          type: 'setTrackColor',
          label: `Color-code "${track.name}"`,
          description: `Set "${track.name}" color to vocal green (${VOCAL_COLOR}).`,
          riskLevel: 'low',
          requiresConfirmation: false,
          args: { trackId: track.id, color: VOCAL_COLOR }
        });
      }
    }

    if (instrumentTracks.length > 0) {
      proposedActions.push({
        id: uuidv4(),
        type: 'createFolderTrack',
        label: 'Create "Instruments" folder',
        description: `Create an "Instruments" folder track to group ${instrumentTracks.length} instrument track(s).`,
        riskLevel: 'medium',
        requiresConfirmation: true,
        args: { name: 'Instruments', color: INSTRUMENT_COLOR }
      });

      for (const track of instrumentTracks) {
        proposedActions.push({
          id: uuidv4(),
          type: 'moveTrackToFolder',
          label: `Move "${track.name}" into Instruments folder`,
          description: `Move "${track.name}" under the Instruments folder track.`,
          riskLevel: 'medium',
          requiresConfirmation: true,
          args: { trackId: track.id, folderName: 'Instruments' }
        });

        proposedActions.push({
          id: uuidv4(),
          type: 'setTrackColor',
          label: `Color-code "${track.name}"`,
          description: `Set "${track.name}" color to instrument blue (${INSTRUMENT_COLOR}).`,
          riskLevel: 'low',
          requiresConfirmation: false,
          args: { trackId: track.id, color: INSTRUMENT_COLOR }
        });
      }
    }

    return {
      workflow: 'organizeSessionTracks',
      summary: 'Organize session tracks into labeled, color-coded folders.',
      requiresConfirmation: true,
      proposedActions,
      checklist: null,
      expectedOutcome: 'Tracks organized into vocal and instrument folders with consistent colors.'
    };
  },

  async execute(bridge, args = {}) {
    const tracksResult = await bridge.listTracks();
    const tracks = tracksResult.data || [];
    // Capture NAMES up front. Track ids are positional ("track_N") and every
    // moveTrackToFolder reorders tracks, invalidating the ids of tracks not yet
    // moved — so we re-resolve identity by name before each move.
    const vocalNames = tracks.filter(t => isVocalTrack(t.name)).map(t => t.name);
    const instrumentNames = tracks.filter(t => isInstrumentTrack(t.name)).map(t => t.name);

    // What really happened, so the reply says that and not just "organized".
    const moved = [];     // { name, folder }
    const notMoved = [];  // track names left where they were

    async function groupInto(folderName, color, names) {
      if (names.length === 0) return;
      await bridge.createFolderTrack({ name: folderName, color });
      for (const name of names) {
        const list = (await bridge.listTracks()).data || [];
        // The REAPER script reports a folder parent as trackType "folder".
        const folder = list.find(t => t.name === folderName && t.trackType === 'folder');
        const track = list.find(t => t.name === name && t.trackType !== 'folder');
        // No folder to move into, or the track is itself a folder (it stays, with its children).
        if (!folder || !track) {
          if (name !== folderName) notMoved.push(name); // an earlier run's folder is not a track to move
          continue;
        }
        // Colour first (no reorder), then nest (reorders — do it last per track).
        await bridge.setTrackColor({ trackId: track.id, color });
        const result = await bridge.moveTrackToFolder({ trackId: track.id, folderId: folder.id });
        if (result && result.ok === false) notMoved.push(name);
        else moved.push({ name, folder: folderName });
      }
    }

    await groupInto('Vocals', VOCAL_COLOR, vocalNames);
    await groupInto('Instruments', INSTRUMENT_COLOR, instrumentNames);

    const count = (folderName) => moved.filter(m => m.folder === folderName).length;
    const tracksWord = (n) => `${n} track${n === 1 ? '' : 's'}`;
    const parts = ['Vocals', 'Instruments'].filter(f => count(f) > 0).map(f => `${tracksWord(count(f))} into "${f}"`);
    const left = notMoved.length
      ? ` Left where ${notMoved.length === 1 ? 'it was' : 'they were'}: ${notMoved.map(n => `"${n}"`).join(', ')}.`
      : '';
    const result = {
      workflow: 'organizeSessionTracks',
      summary: `Moved ${parts.join(' and ')} and color-coded them.${left}`,
      requiresConfirmation: true,
      proposedActions: [],
      checklist: null,
      expectedOutcome: 'Tracks organized into vocal and instrument folders with consistent colors.',
      moved,
      notMoved
    };
    if (moved.length === 0) {
      // Nothing went into a folder: say so instead of reporting success.
      result.summary = tracks.length === 0
        ? 'There are no tracks to organize.'
        : 'No tracks were moved into folders.' + left;
      result.notDone = result.summary;
    }
    return result;
  }
};
