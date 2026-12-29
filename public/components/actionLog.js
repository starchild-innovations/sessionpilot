window.SessionPilot = window.SessionPilot || {};

window.SessionPilot.ActionLog = (() => {
  const State = () => window.SessionPilot.State;
  const API = () => window.SessionPilot.API;

  let refreshInterval = null;

  // Entries come from two places: this page writes { status, type, label }, and the
  // server's log has { kind, ok, type: the action's name, label } for something done
  // and { kind, source, actions } for something only proposed.
  function describeEntry(entry) {
    const proposal = entry.kind === 'proposal' || entry.type === 'proposal';
    const failed = entry.status ? entry.status !== 'success' : entry.ok === false;
    const label = entry.label || entry.source || entry.type;
    return {
      type: proposal ? 'proposal' : 'execution',
      icon: proposal && !entry.status ? '\u2022' : failed ? '\u2717' : '\u2713',
      statusClass: proposal && !entry.status ? '' : failed ? 'failure' : 'success',
      label: plainName(label) || 'Action'
    };
  }

  // "muteTrack" -> "Mute track"; a label already in words is left as it is.
  function plainName(name) {
    const text = String(name || '');
    if (!/^[a-z][A-Za-z0-9_]*$/.test(text)) return text;
    const words = text.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, (_m, a, b) => `${a} ${b.toLowerCase()}`);
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  function render(log) {
    const container = document.getElementById('action-log-panel');
    if (!container) return;

    const entries = log || [];

    const undoRedoBar = `
      <div class="action-log-undo-bar">
        <button class="action-log-undo-btn" title="Undo last action">Undo</button>
        <button class="action-log-redo-btn" title="Redo last action">Redo</button>
      </div>
    `;

    if (entries.length === 0) {
      container.innerHTML = `
        <div class="panel-header">ACTION LOG</div>
        ${undoRedoBar}
        <div class="action-log-empty">No actions yet</div>
      `;
      bindUndoRedo(container);
      return;
    }

    container.innerHTML = `
      <div class="panel-header">ACTION LOG (${entries.length})</div>
      ${undoRedoBar}
      <div class="action-log-list">
        ${entries.slice(0, 50).map(entry => {
          const shown = describeEntry(entry);
          const timeAgo = formatTimeAgo(entry.timestamp);

          return `
            <div class="action-log-entry">
              <div class="action-log-status ${shown.statusClass}">${shown.icon}</div>
              <div class="action-log-body">
                <div class="action-log-label">${escapeHtml(shown.label)}</div>
              </div>
              <span class="action-log-type-badge ${shown.type}">${shown.type}</span>
              <span class="action-log-time">${timeAgo}</span>
            </div>
          `;
        }).join('')}
      </div>
    `;
    bindUndoRedo(container);
  }

  function bindUndoRedo(container) {
    const undoBtn = container.querySelector('.action-log-undo-btn');
    const redoBtn = container.querySelector('.action-log-redo-btn');

    if (undoBtn) {
      undoBtn.addEventListener('click', async () => {
        undoBtn.disabled = true;
        try {
          const result = await API().executeAction({ actionType: 'undo', args: {}, confirmed: true });
          const ok = result.ok !== false;
          const desc = ok
            ? (result.data && result.data.description) || 'Undo performed'
            : result.error || 'Undo failed.';
          State().addChatMessage('assistant', desc);
          State().addActionLogEntry({ label: 'Undo', status: ok ? 'success' : 'failure', type: 'execution' });
          if (ok && window.SessionPilot.WS) window.SessionPilot.WS.refresh();
        } catch (e) {
          State().addChatMessage('assistant', 'Undo failed.');
        } finally {
          undoBtn.disabled = false;
        }
      });
    }

    if (redoBtn) {
      redoBtn.addEventListener('click', async () => {
        redoBtn.disabled = true;
        try {
          const result = await API().executeAction({ actionType: 'redo', args: {}, confirmed: true });
          const ok = result.ok !== false;
          const desc = ok
            ? (result.data && result.data.description) || 'Redo performed'
            : result.error || 'Redo failed.';
          State().addChatMessage('assistant', desc);
          State().addActionLogEntry({ label: 'Redo', status: ok ? 'success' : 'failure', type: 'execution' });
          if (ok && window.SessionPilot.WS) window.SessionPilot.WS.refresh();
        } catch (e) {
          State().addChatMessage('assistant', 'Redo failed.');
        } finally {
          redoBtn.disabled = false;
        }
      });
    }
  }

  function formatTimeAgo(timestamp) {
    if (!timestamp) return '';
    const now = Date.now();
    const then = new Date(timestamp).getTime();
    const diffMs = now - then;
    const diffSec = Math.floor(diffMs / 1000);

    if (diffSec < 5) return 'now';
    if (diffSec < 60) return `${diffSec}s ago`;

    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;

    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;

    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  async function fetchLog() {
    try {
      const result = await API().getActionLog(50);
      if (result.data) {
        State().set('actionLog', result.data);
      }
    } catch (e) {
      // Silently fail on periodic refresh
    }
  }

  function init() {
    State().on('actionLog', render);
    render(State().get('actionLog'));

    // Periodic refresh every 5 seconds
    refreshInterval = setInterval(fetchLog, 5000);

    // Also re-render periodically to update relative timestamps
    setInterval(() => {
      render(State().get('actionLog'));
    }, 10000);
  }

  return { init };
})();
