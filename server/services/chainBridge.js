// SessionPilot for REAPER - Chained Commands
//
// "Select the bass then mute it": the page sends each part of a chain on its own, and
// nothing has run while the later parts are read. This wraps the bridge so that a part
// sees the session as the steps before it will leave it: "it" is the track of the step
// before, a track that was selected or created is the selected one, and a renamed track
// has its new name. Only what is read changes; every command still goes to the bridge.

const MAX_STEPS = 50;
const NEW_TRACK = new Set(['createTrack', 'createMidiTrack', 'createFolderTrack']);

const isText = (value) => typeof value === 'string';

/** The steps the page sent with a message, reduced to what is used here. */
function readChain(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_STEPS)
    .filter((step) => step && typeof step === 'object' && isText(step.type))
    .map((step) => ({ type: step.type, args: step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? step.args : {} }));
}

async function chainBridge(bridge, chain) {
  const steps = readChain(chain);
  if (!steps.length) return bridge;

  const [listed, selectedNow] = await Promise.all([bridge.listTracks(), bridge.getSelectedTrack()]);
  if (!listed || listed.ok === false || !Array.isArray(listed.data)) return bridge;

  const tracks = listed.data.map((track) => ({ ...track }));
  const same = (track, other) => Boolean(track && other) && (track.id ? track.id === other.id : track === other);
  let selected = tracks.find((track) => same(track, selectedNow && selectedNow.data)) || null;
  let subject = selected;

  const find = (args) => {
    if (args.trackId) return tracks.find((track) => track.id === args.trackId) || null;
    if (Number.isInteger(args.trackIndex)) return tracks.find((track) => track.index === args.trackIndex) || null;
    // a track that an earlier step creates: only its name is known
    const name = args.expect && args.expect.trackName;
    if (isText(name)) return tracks.find((track) => track.planned && track.name === name) || null;
    return selected;
  };

  for (const { type, args } of steps) {
    if (NEW_TRACK.has(type)) {
      const made = { id: null, index: tracks.length, name: isText(args.name) ? args.name : '', fxNames: [], planned: true };
      tracks.push(made);
      subject = made;
      if (type !== 'createFolderTrack') selected = made; // REAPER selects the track it makes
    } else if (type === 'runWorkflow') {
      // It may have made tracks of its own: "it" could be any of them.
      subject = null;
    } else if (args.trackId || Number.isInteger(args.trackIndex) || args.expect) {
      const track = find(args);
      if (!track) continue;
      subject = track;
      if (type === 'selectTrack') selected = track;
      if (type === 'renameTrack' && isText(args.name)) track.name = args.name;
    }
  }

  const read = (data) => ({ ...listed, ok: true, data });
  const changed = {
    listTracks: async () => read(tracks.map((track) => ({ ...track }))),
    getSelectedTrack: async () => read(selected && { ...selected }),
    getSubjectTrack: async () => read(subject && { ...subject })
  };
  return new Proxy(bridge, {
    get(target, prop) {
      if (Object.hasOwn(changed, prop)) return changed[prop];
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

module.exports = { chainBridge, readChain };
