'use strict';
// Location settings window: automatic, typed in, or off.
(() => {
  const api = window.gamewallLocation;
  const el = id => document.getElementById(id);
  const radios = [...document.querySelectorAll('input[name=mode]')];
  const mode = () => radios.find(r => r.checked)?.value || 'auto';

  function show(state) {
    el('now').textContent = state.summary;
    for (const r of radios) r.checked = r.value === state.mode;
    if (state.mode === 'manual' && state.latitude != null) el('coords').value = `${state.latitude}, ${state.longitude}`;
  }

  el('coords').addEventListener('focus', () => { radios.find(r => r.value === 'manual').checked = true; });
  el('cancel').addEventListener('click', () => window.close());
  el('save').addEventListener('click', async () => {
    el('error').textContent = '';
    el('save').disabled = true;
    if (mode() === 'auto') el('now').textContent = 'Finding this computer…';
    try {
      const result = await api.save({ mode: mode(), coords: el('coords').value });
      if (result.error) { el('error').textContent = result.error; show(result.state); return; }
      window.close();
    } finally {
      el('save').disabled = false;
    }
  });
  api.get().then(show);
})();
