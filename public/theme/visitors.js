(() => {
  if (navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true) return;
  // The live view counts the last 5 minutes, and opening a page already counts as a visit.
  const every = 4 * 60000;
  let timer, last = Date.now();
  const schedule = () => {
    clearTimeout(timer);
    if (document.visibilityState === 'visible') timer = setTimeout(pulse, Math.max(0, last + every - Date.now()));
  };
  const pulse = async () => {
    last = Date.now();
    try { await fetch('/api/visit', { method: 'POST', credentials: 'same-origin', keepalive: true }); } catch { /* Shopping continues offline. */ }
    schedule();
  };
  schedule();
  document.addEventListener('visibilitychange', schedule);
  addEventListener('pagehide', () => clearTimeout(timer));
  addEventListener('pageshow', schedule);
})();
