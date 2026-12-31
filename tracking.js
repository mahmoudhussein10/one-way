(() => {
  const consentKey = 'owf_analytics_consent_v1';
  let consent = null;
  let pixelInstallPromise = null;
  let pixelInstalled = false;
  let pageViewSent = false;
  let leadEventQueued = false;
  let leadPending = false;

  // Attribution capture (Phase 2): UTM params, fbclid, and document.referrer
  // are captured once on page load. This is metadata only — applicant
  // answers are never included, and nothing here is sent to Meta or any ad
  // platform; the values are submitted with the form into leads.attribution.
  const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid'];
  function readQueryParam(search, key) {
    const query = String(search || '').replace(/^\?/, '');
    for (const part of query.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const name = eq === -1 ? part : part.slice(0, eq);
      try {
        if (decodeURIComponent(name.replace(/\+/g, ' ')) === key) {
          return decodeURIComponent((eq === -1 ? '' : part.slice(eq + 1)).replace(/\+/g, ' '));
        }
      } catch { /* malformed encoding: ignore this param */ }
    }
    return '';
  }
  function captureAttribution() {
    const params = {};
    try {
      const search = (window.location && window.location.search) || '';
      for (const key of ATTRIBUTION_KEYS) {
        const value = readQueryParam(search, key);
        if (value) params[key] = value.slice(0, 500);
      }
    } catch { /* attribution must never break the page */ }
    try {
      const referrer = document.referrer;
      if (referrer) params.referrer = String(referrer).slice(0, 500);
    } catch { /* ignore */ }
    return params;
  }
  const attribution = captureAttribution();
  if (typeof document !== 'undefined' && document.currentScript?.hasAttribute('data-attribution-only')) {
    window.metaTracking = Object.freeze({getAttribution: () => ({...attribution})});
    return;
  }

  try {
    const savedConsent = localStorage.getItem(consentKey);
    if (savedConsent === 'granted') consent = true;
    if (savedConsent === 'denied') consent = false;
  } catch { /* Keep consent in memory if browser storage is unavailable. */ }

  function setConsent(value) {
    consent = Boolean(value);
    try { localStorage.setItem(consentKey, consent ? 'granted' : 'denied'); } catch { /* In-memory choice remains active for this page. */ }
    if (consent) installPixel();
    else if (typeof window.fbq === 'function') window.fbq('consent', 'revoke');
  }

  async function installPixel() {
    if (consent !== true || pixelInstalled) return;
    if (pixelInstallPromise) return pixelInstallPromise;
    pixelInstallPromise = (async () => {
      try {
        const response = await fetch('/api/meta-pixel-config', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        const config = await response.json();
        const pixelId = String(config.pixelId || '');
        if (consent !== true || !/^\d{5,20}$/.test(pixelId)) return;

        if (!window.fbq) {
          const fbq = window.fbq = function () {
            if (fbq.callMethod) fbq.callMethod.apply(fbq, arguments);
            else fbq.queue.push(arguments);
          };
          if (!window._fbq) window._fbq = fbq;
          fbq.push = fbq;
          fbq.loaded = true;
          fbq.version = '2.0';
          fbq.queue = [];
          const script = document.createElement('script');
          script.async = true;
          script.src = 'https://connect.facebook.net/en_US/fbevents.js';
          document.head.appendChild(script);
        }

        window.fbq('set', 'autoConfig', false, pixelId);
        window.fbq('init', pixelId);
        if (!pageViewSent) {
          window.fbq('track', 'PageView');
          pageViewSent = true;
        }
        pixelInstalled = true;
        if (leadPending && !leadEventQueued) {
          window.fbq('track', 'Lead');
          leadEventQueued = true;
          leadPending = false;
        }
      } catch {
        // Analytics are optional; a blocked Pixel must never affect application submission.
      } finally {
        pixelInstallPromise = null;
      }
    })();
    return pixelInstallPromise;
  }

  function trackLead() {
    if (consent !== true || leadEventQueued || leadPending) return;
    if (pixelInstalled && typeof window.fbq === 'function') {
      leadEventQueued = true;
      window.fbq('track', 'Lead');
      return;
    }
    leadPending = true;
    installPixel();
  }

  if (consent === true) installPixel();

  window.metaTracking = Object.freeze({
    trackLead,
    setConsent,
    getAttribution: () => ({ ...attribution }),
    hasConsent: () => consent === true
  });
})();
