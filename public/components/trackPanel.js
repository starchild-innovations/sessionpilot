window.SessionPilot = window.SessionPilot || {};

window.SessionPilot.TrackPanel = (() => {
  const State = () => window.SessionPilot.State;
  const API = () => window.SessionPilot.API;

  // What the panel shows now. The server sends the track every couple of seconds;
  // drawing it again when nothing changed would close an open plugin.
  let shown = null;
  let shownAs = '';
  // True while a slider is held, so an update does not take it out of the hand.
  let dragging = false;
  const PARAM_STEPS = 1000;

  // The fields are the ones the server sends for a track (server/models).
  function appearance(track) {
    return JSON.stringify(track && [
      track.id, track.name, track.color, track.trackType, track.isArmed, track.monitoringOn, track.isMuted, track.isSolo,
      track.inputLabel, track.midiInput, track.instrumentPlugin, track.itemCount, track.volume, track.pan, track.fxNames
    ]);
  }

  function openPlugins() {
    if (!shown) return [];
    return (shown.fxNames || [])
      .map((name, idx) => ({ name, idx, el: document.getElementById(`fx-params-${idx}`) }))
      .filter(({ el }) => el && el.style.display !== 'none');
  }

  function render(track) {
    const container = document.getElementById('selected-track-panel');
    if (!container) return;

    const sameTrack = Boolean(track && shown && track.id === shown.id && track.name === shown.name);
    const looks = appearance(track);
    if (sameTrack && (dragging || looks === shownAs)) return;
    const stillOpen = sameTrack ? openPlugins() : [];
    shown = track || null;
    shownAs = looks;
    dragging = false;

    if (!track) {
      container.innerHTML = `
        <div class="panel-header">SELECTED TRACK</div>
        <div class="no-track-selected">No track selected<br><span class="text-muted" style="font-size:11px;">Click a track in the sidebar</span></div>
      `;
      return;
    }

    const color = track.color || '#555';
    const fxList = track.fxNames || [];
    const inputLabel = track.inputLabel || (track.midiInput ? 'MIDI' : 'Not set');
    const itemCount = track.itemCount != null ? track.itemCount : '---';
    const trackType = track.trackType || 'audio';

    // Build status badges
    const badges = [];
    if (trackType !== 'audio') {
      badges.push(`<span class="track-badge track-type-badge">${trackType}</span>`);
    }
    badges.push(track.isArmed
      ? '<span class="track-badge armed">Armed</span>'
      : '<span class="track-badge not-armed">Not Armed</span>');
    badges.push(track.monitoringOn
      ? '<span class="track-badge monitoring-on">Monitor On</span>'
      : '<span class="track-badge monitoring-off">Monitor Off</span>');
    if (track.isMuted) {
      badges.push('<span class="track-badge muted-on">Muted</span>');
    }
    if (track.isSolo) {
      badges.push('<span class="track-badge solo-on">Solo</span>');
    }

    // Extra info rows for MIDI/instrument
    let extraRows = '';
    if (track.midiInput) {
      extraRows += `<div class="track-detail-row"><span class="track-detail-label">MIDI Input</span><span class="track-detail-value">${escapeHtml(track.midiInput)}</span></div>`;
    }
    if (track.instrumentPlugin) {
      extraRows += `<div class="track-detail-row"><span class="track-detail-label">Instrument</span><span class="track-detail-value">${escapeHtml(track.instrumentPlugin)}</span></div>`;
    }

    container.innerHTML = `
      <div class="panel-header">SELECTED TRACK</div>
      <div class="selected-track-content">
        <div class="track-detail-header">
          <div class="track-color-swatch" style="background: ${color}"></div>
          <div class="track-detail-name">${escapeHtml(track.name || 'Unnamed Track')}</div>
        </div>

        <div class="track-panel-meter" id="selected-track-meter">
          <div class="meter-channel"><div class="meter-fill left-fill"></div></div>
          <div class="meter-channel"><div class="meter-fill right-fill"></div></div>
        </div>

        <div class="track-detail-badges">
          ${badges.join('')}
        </div>

        <div class="track-detail-info">
          <div class="track-detail-row">
            <span class="track-detail-label">Input</span>
            <span class="track-detail-value">${escapeHtml(inputLabel)}</span>
          </div>
          ${extraRows}
          <div class="track-detail-row">
            <span class="track-detail-label">Items</span>
            <span class="track-detail-value">${itemCount}</span>
          </div>
          <div class="track-detail-row track-slider-row">
            <span class="track-detail-label">Volume</span>
            <input type="range" class="track-slider track-volume-slider" min="0" max="200" aria-label="Volume" value="${Math.round((track.volume != null ? track.volume : 1.0) * 100)}">
            <span class="track-slider-value">${Math.round((track.volume != null ? track.volume : 1.0) * 100)}%</span>
          </div>
          <div class="track-detail-row track-slider-row">
            <span class="track-detail-label">Pan</span>
            <input type="range" class="track-slider track-pan-slider" min="-100" max="100" aria-label="Pan" value="${Math.round((track.pan || 0) * 100)}">
            <span class="track-slider-value">${formatPan(track.pan)}</span>
          </div>
        </div>

        ${fxList.length > 0 ? `
          <div class="track-fx-list">
            <div class="track-detail-label" style="margin-bottom:4px;">FX Chain (${fxList.length}) <span class="text-muted" style="font-size:10px;">— click to expand</span></div>
            ${fxList.map((fxName, idx) => `<div class="track-fx-item expandable" role="button" tabindex="0" aria-expanded="false" data-fx-index="${idx}">${escapeHtml(fxName || 'Unknown FX')}</div>
                      <div class="fx-params-container" id="fx-params-${idx}" style="display:none;"></div>`).join('')}
          </div>
        ` : `
          <div class="track-fx-list">
            <div class="track-detail-label" style="margin-bottom:4px;">FX Chain</div>
            <div class="track-fx-item text-muted">No FX</div>
          </div>
        `}
      </div>
    `;

    // Bind volume and pan sliders
    bindSlider(container.querySelector('.track-volume-slider'), {
      show: (position) => `${position}%`,
      apply: (position) => change('setTrackVolume', track, { volume: position / 100 }, 'the volume')
    });
    bindSlider(container.querySelector('.track-pan-slider'), {
      show: (position) => formatPan(position / 100),
      apply: (position) => change('setTrackPan', track, { pan: position / 100 }, 'the pan')
    });

    // Put back the plugins that were open before this drawing
    stillOpen.forEach(({ name, idx, el }) => {
      const fresh = fxList[idx] === name && document.getElementById(`fx-params-${idx}`);
      if (!fresh) return;
      fresh.replaceWith(el);
      const item = container.querySelector(`.track-fx-item[data-fx-index="${idx}"]`);
      if (item) item.setAttribute('aria-expanded', 'true');
    });

    // Bind FX expand click handlers
    container.querySelectorAll('.track-fx-item.expandable').forEach(item => {
      item.addEventListener('click', () => togglePlugin(track, item));
      item.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        // Handled here, so Space does not also start playback.
        e.preventDefault();
        e.stopPropagation();
        togglePlugin(track, item);
      });
    });
  }

  function bindSlider(slider, { show, apply }) {
    if (!slider) return;
    slider.addEventListener('input', () => {
      dragging = true;
      slider.nextElementSibling.textContent = show(parseInt(slider.value, 10));
    });
    slider.addEventListener('change', () => {
      dragging = false;
      apply(parseInt(slider.value, 10));
    });
  }

  /**
   * Sends one change for the track the panel shows. The names go with it, so the
   * server refuses if that track or plugin has become a different one meanwhile.
   * A change that did not happen is said so, and the slider goes back.
   */
  async function change(actionType, track, args, what, fxName) {
    const expect = { trackName: track.name || '' };
    if (fxName) expect.fxName = fxName;
    try {
      const result = await API().executeAction({ actionType, args: { trackId: track.id, ...args, expect }, confirmed: true });
      if (result.ok === false) throw new Error(result.error || 'REAPER did not confirm the change.');
      return result;
    } catch (e) {
      console.error(`${actionType} failed:`, e);
      State().addChatMessage('assistant', `I could not change ${what} on "${track.name || 'this track'}": ${e.message}`);
      shownAs = '';
      render(State().get('selectedTrack'));
      refreshOpenPlugins();
      return null;
    }
  }

  async function loadParams(track, idx) {
    const res = await fetch(`/api/tracks/${encodeURIComponent(track.id)}/fx/${idx}/params`);
    const result = await res.json();
    if (!result.ok || !result.data) throw new Error(result.error || (result.errors || [])[0] || 'No answer from REAPER');
    return (result.data.params || []).slice(0, 12); // Show up to 12 params
  }

  // A setting runs from minValue to maxValue, which is 0 to 1 for most plugins but
  // not for all. The slider covers that range.
  function paramRange(param) {
    const min = Number.isFinite(param.minValue) ? param.minValue : 0;
    const max = Number.isFinite(param.maxValue) && param.maxValue > min ? param.maxValue : min + 1;
    return { min, max };
  }

  function paramPosition(param) {
    const { min, max } = paramRange(param);
    const value = Number.isFinite(param.value) ? param.value : min;
    return Math.round(Math.max(0, Math.min(1, (value - min) / (max - min))) * PARAM_STEPS);
  }

  function paramText(param) {
    return param.formattedValue || `${Math.round(paramPosition(param) / PARAM_STEPS * 100)}%`;
  }

  const note = (text) => `<div class="text-muted" style="padding:4px 8px;font-size:11px;">${escapeHtml(text)}</div>`;

  async function togglePlugin(track, item) {
    const idx = parseInt(item.dataset.fxIndex, 10);
    const fxName = (track.fxNames || [])[idx];
    const paramsEl = document.getElementById(`fx-params-${idx}`);
    if (!paramsEl) return;

    if (paramsEl.style.display !== 'none') {
      paramsEl.style.display = 'none';
      item.setAttribute('aria-expanded', 'false');
      return;
    }

    paramsEl.innerHTML = note('Loading...');
    paramsEl.style.display = 'block';
    item.setAttribute('aria-expanded', 'true');

    try {
      const params = await loadParams(track, idx);
      if (params.length === 0) {
        paramsEl.innerHTML = note('No parameters');
        return;
      }
      paramsEl.innerHTML = params.map(p => `
        <div class="fx-param-row">
          <span class="fx-param-name">${escapeHtml(p.name)}</span>
          <input type="range" class="fx-param-slider" min="0" max="${PARAM_STEPS}" value="${paramPosition(p)}" data-param-index="${p.index}">
          <span class="fx-param-value">${escapeHtml(paramText(p))}</span>
        </div>
      `).join('');

      paramsEl.querySelectorAll('.fx-param-slider').forEach((slider, i) => {
        const param = params[i];
        const { min, max } = paramRange(param);
        slider.setAttribute('aria-label', `${fxName} ${param.name}`);
        bindSlider(slider, {
          show: (position) => `${Math.round(position / PARAM_STEPS * 100)}%`,
          apply: async (position) => {
            const result = await change('setFxParameter', track, {
              fxIndex: idx,
              paramIndex: param.index,
              value: min + (position / PARAM_STEPS) * (max - min)
            }, `${fxName}'s ${param.name}`, fxName);
            if (result && result.data && result.data.formattedValue && !dragging) {
              slider.nextElementSibling.textContent = result.data.formattedValue;
            }
          }
        });
      });
    } catch (e) {
      paramsEl.innerHTML = note(`Could not load the settings: ${e.message}`);
    }
  }

  // An undo, or a command in the chat, may have changed a setting that is on screen.
  async function refreshOpenPlugins() {
    const track = shown;
    for (const { idx, el } of openPlugins()) {
      try {
        const params = await loadParams(track, idx);
        if (dragging || shown !== track && (!shown || shown.id !== track.id)) return;
        el.querySelectorAll('.fx-param-slider').forEach((slider) => {
          const param = params.find((p) => String(p.index) === slider.dataset.paramIndex);
          if (!param) return;
          slider.value = paramPosition(param);
          slider.nextElementSibling.textContent = paramText(param);
        });
      } catch (_e) { /* the values on screen stay as they were */ }
    }
  }

  function formatPan(pan) {
    if (pan == null || pan === 0) return 'Center';
    if (pan < 0) return `${Math.abs(Math.round(pan * 100))}% L`;
    return `${Math.round(pan * 100)}% R`;
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function updateSelectedMeter(data) {
    const selectedTrack = State().get('selectedTrack');
    if (!selectedTrack || !data || !data.peaks) return;
    const peak = data.peaks.find(p => p.trackIndex === selectedTrack.index);
    if (!peak) return;
    const leftFill = document.querySelector('#selected-track-meter .left-fill');
    const rightFill = document.querySelector('#selected-track-meter .right-fill');
    if (leftFill) leftFill.style.width = `${Math.min(peak.peakL * 100, 100)}%`;
    if (rightFill) rightFill.style.width = `${Math.min(peak.peakR * 100, 100)}%`;
  }

  function init() {
    State().on('selectedTrack', render);
    State().on('peakUpdate', updateSelectedMeter);
    State().on('actionExecuted', refreshOpenPlugins);
    // A slider put back where it was sends no "change", so letting go ends the drag.
    document.addEventListener('pointerup', () => { dragging = false; }, true);
    render(State().get('selectedTrack'));
  }

  return { init, render };
})();
