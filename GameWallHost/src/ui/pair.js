'use strict';
// Pairing window: shows the 6-digit code a phone types into GameDay → Wall.
(() => {
  const api = window.gamewallPair;
  const el = id => document.getElementById(id);
  let expiresAt = 0;
  let paired = false;

  async function getCode() {
    paired = false;
    el('newCode').disabled = true;
    el('code').textContent = '······';
    el('hint').textContent = 'Getting a code…';
    el('status').textContent = '';
    try {
      const { code, expiresAt: until } = await api.requestCode();
      el('code').textContent = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
      expiresAt = new Date(until).getTime();
      tick();
    } catch (_) {
      expiresAt = 0;
      el('code').textContent = '------';
      el('hint').textContent = "Couldn't reach GameWall's server. Check the internet connection.";
    } finally {
      el('newCode').disabled = false;
    }
  }

  function tick() {
    if (paired || !expiresAt) return;
    const left = Math.floor((expiresAt - Date.now()) / 1000);
    if (left <= 0) {
      expiresAt = 0;
      el('code').textContent = '------';
      el('hint').textContent = 'Code expired. Click New code.';
      return;
    }
    el('hint').textContent = `Works for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} · one phone per code`;
  }

  api.onPaired(name => {
    paired = true;
    el('code').textContent = '✓';
    el('hint').textContent = '';
    el('status').textContent = `Paired with ${name}. You can control the wall from GameDay now.`;
  });
  api.getWelcome().then(text => { el('welcome').textContent = text || ''; });
  el('newCode').addEventListener('click', getCode);
  el('done').addEventListener('click', () => window.close());
  setInterval(tick, 1000);
  getCode();
})();
