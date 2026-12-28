/* The board as an installed app: keeps a copy for working without the internet, and offers the install button. */
(function () {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(e => window.HR && HR.log('שמירה לעבודה בלי אינטרנט נכשלה: ' + e.message));
  }
  // Ask the browser not to clear the trainees and workouts when the disk is short of space.
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  const btn = document.getElementById('btnInstall');
  let ask = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); ask = e; btn.hidden = false; });
  window.addEventListener('appinstalled', () => { ask = null; btn.hidden = true; });
  btn.addEventListener('click', async () => {
    if (!ask) return;
    const e = ask; ask = null; btn.hidden = true;      // the browser lets each offer be used once
    await e.prompt();
  });
})();
