window.SessionPilot = window.SessionPilot || {};

window.SessionPilot.API = (() => {
  const BASE = ''; // same origin

  async function request(method, path, body = null) {
    const opts = {
      method,
      headers: { 'Content-Type': 'application/json' }
    };
    if (body) opts.body = JSON.stringify(body);

    const res = await fetch(BASE + path, opts);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`API ${method} ${path} failed (${res.status}): ${text}`);
    }
    return res.json();
  }

  // A click on a track selects it in REAPER. What is asked for right after it ("Arm
  // Selected", "mute it") waits until REAPER has done so, or it would change the track
  // that was selected before. Stopping never waits.
  let selecting = Promise.resolve();
  const NEVER_WAITS = new Set(['stop', 'pause']);

  async function executeAction(payload) {
    if (payload && payload.actionType === 'selectTrack') {
      const sent = selecting.then(() => request('POST', '/api/actions/execute', payload));
      selecting = sent.catch(() => null);
      return sent;
    }
    if (!(payload && NEVER_WAITS.has(payload.actionType))) await selecting;
    return request('POST', '/api/actions/execute', payload);
  }

  async function sendChat(message, metadata = {}) {
    await selecting;
    return request('POST', '/api/chat', { message, ...metadata });
  }

  return {
    // Session & project data
    getSession:          () => request('GET', '/api/session'),
    getTracks:           () => request('GET', '/api/tracks'),
    getSelectedTrack:    () => request('GET', '/api/selected-track'),
    getConnectionStatus: () => request('GET', '/api/connection-status'),
    getMarkers:          () => request('GET', '/api/markers'),
    getTransport:        () => request('GET', '/api/transport'),
    getTemplates:        () => request('GET', '/api/templates'),
    getFxChains:         () => request('GET', '/api/fx-chains'),
    getWorkflows:        () => request('GET', '/api/workflows'),
    getHealth:     () => request('GET', '/api/health'),
    getActionLog: (limit = 50) => request('GET', `/api/action-log?limit=${limit}`),

    // Assistant mode
    getAssistantMode: () => request('GET', '/api/assistant-mode'),
    setAssistantMode: (mode) => request('POST', '/api/assistant-mode', { mode }),

    // Chat
    sendChat,

    // Actions
    executeAction,
    previewAction: (workflow, args) => request('POST', '/api/actions/preview', { workflow, args }),

    // Session Templates
    getSessionTemplates: () => request('GET', '/api/session-templates'),
    saveSessionTemplate: (name, description) => request('POST', '/api/session-templates', { name, description }),
    loadSessionTemplate: (id) => request('POST', `/api/session-templates/${id}/load`),
    deleteSessionTemplate: (id) => request('DELETE', `/api/session-templates/${id}`)
  };
})();
