// sw_fix.js — o service worker (workbox) da Twitch serve cache corrompido
// (respostas HTTP 400 "fromDiskCache") para usher/playlists/segmentos de VOD,
// o que quebra a reprodução. Este script remove o SW existente, limpa os caches
// e bloqueia novo registro, de forma persistente.
(function () {
  if (!navigator.serviceWorker) return;
  try {
    // Bloqueia registro futuro do SW (evita re-corromper o cache).
    const origRegister = navigator.serviceWorker.register;
    navigator.serviceWorker.register = function () {
      console.log('[taf] blocked serviceWorker.register');
      return Promise.resolve();
    };

    // Remove SWs já registrados.
    navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((r) => {
        console.log('[taf] unregistering service worker', r.scope);
        r.unregister();
      });
    });

    // Limpa caches do workbox (cache corrompido).
    if (window.caches && caches.keys) {
      caches.keys().then((keys) => {
        keys.forEach((k) => {
          console.log('[taf] deleting cache', k);
          caches.delete(k);
        });
      });
    }
  } catch (e) {
    console.warn('[taf] sw_fix error', e);
  }
})();
export {};
