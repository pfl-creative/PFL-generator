/**
 * Prompt Fashion Lab (PFL) - OpenAI / ChatGPT Ads Pixel Conversion & Attribution Helper
 *
 * Official docs:
 * - https://developers.openai.com/ads/measurement-pixel
 * - https://developers.openai.com/ads/supported-events
 *
 * Strict guarantees:
 * - Explicit opt-in marketing consent required via PFLConsent before firing any oaiq measure event
 *   or storing/forwarding oppref attribution parameters.
 * - Preserves genuine oppref values across internal navigation when marketing consent is granted;
 *   never fabricates oppref values and clears stored values on consent rejection/withdrawal.
 * - Implements deduplicated standard funnel events: page_viewed, contents_viewed, checkout_started,
 *   and optional custom event demo_clicked.
 * - NEVER fires an unverified browser order_created event from URL parameters alone.
 *   trackVerifiedOrderCreated() requires an independently server-verified paid Stripe Checkout
 *   Session payload (minor currency units + cs_live_ event_id + persistent localStorage deduplication).
 * - Does not modify Meta Pixel, Meta CAPI, Meta client_reference_id, GA4, or Stripe Payment Links.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PFLOpenAITracking = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var OPPREF_STORAGE_KEY = 'pfl_openai_attribution_v1';
  var ORDER_DEDUP_KEY = 'pfl_oaiq_tracked_orders_v1';
  var APPROVED_OPENAI_NOTICE_VERSION = '2026-12-23';
  var OPPREF_REGEX = /^[^\s;]{3,256}$/;
  var LIVE_SESSION_ID_REGEX = /^cs_live_[A-Za-z0-9]+$/;
  var TEST_SESSION_ID_REGEX = /^cs_test_[A-Za-z0-9]+$/;
  var ISO_CURRENCY_REGEX = /^[A-Z]{3}$/;

  var firedFlags = {
    page_viewed: false,
    contents_viewed: false,
    demo_clicked: false
  };

  function hasOpenAIConsent() {
    try {
      if (typeof window !== 'undefined' && (window.__PFL_ATTRIBUTION_CONSENT__ === false || window.__PFL_OPENAI_CONSENT__ === false)) {
        return false;
      }
      if (typeof window !== 'undefined' && window.PFLConsent && typeof window.PFLConsent.hasOpenAIConsent === 'function') {
        return window.PFLConsent.hasOpenAIConsent() === true;
      }
      if (typeof localStorage !== 'undefined') {
        var raw = localStorage.getItem('pfl_consent_v1');
        if (raw) {
          var parsed = JSON.parse(raw);
          // Requires BOTH valid Marketing consent AND explicit acceptance of the currently approved OpenAI notice
          return Boolean(
            parsed &&
            parsed.status === 'decided' &&
            parsed.marketing === true &&
            parsed.openaiNoticeAccepted === true &&
            parsed.openaiNoticeStatus === 'accepted' &&
            parsed.openaiNoticeVersion === APPROVED_OPENAI_NOTICE_VERSION
          );
        }
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function isValidOppref(val) {
    return typeof val === 'string' && OPPREF_REGEX.test(val.trim());
  }

  function readCookie(name, cookieString) {
    try {
      var source = typeof cookieString === 'string'
        ? cookieString
        : (typeof document !== 'undefined' && typeof document.cookie === 'string' ? document.cookie : '');
      if (!source) return null;

      var pairs = source.split(';');
      for (var i = 0; i < pairs.length; i++) {
        var pair = pairs[i];
        var eqIdx = pair.indexOf('=');
        if (eqIdx === -1) continue;
        var key = pair.slice(0, eqIdx).trim();
        if (key === name) {
          var rawVal = pair.slice(eqIdx + 1).trim();
          if (!rawVal) return null;
          try {
            return decodeURIComponent(rawVal);
          } catch (decodeErr) {
            return rawVal;
          }
        }
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function readStoredOppref() {
    try {
      if (typeof sessionStorage === 'undefined') return null;
      var raw = sessionStorage.getItem(OPPREF_STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && isValidOppref(parsed.oppref)) {
        return parsed.oppref.trim();
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function writeStoredOppref(oppref) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      sessionStorage.setItem(OPPREF_STORAGE_KEY, JSON.stringify({ oppref: oppref }));
    } catch (e) {}
  }

  function clear() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(OPPREF_STORAGE_KEY);
      }
    } catch (e) {}
  }

  /**
   * Captures genuine oppref from URL query string or __oppref cookie ONLY when
   * OpenAI-specific consent is granted (Marketing + updated OpenAI notice accepted).
   * Clears stored oppref if OpenAI consent is not granted. Never fabricates oppref.
   */
  function captureOppref(options) {
    var opts = options || {};
    var useStorage = opts.useStorage !== false;

    if (!hasOpenAIConsent()) {
      if (useStorage) clear();
      return null;
    }

    var search = typeof opts.searchString === 'string'
      ? opts.searchString
      : (typeof window !== 'undefined' && window.location ? window.location.search : '');
    var urlOppref = null;
    if (search) {
      try {
        var params = new URLSearchParams(search);
        var candidate = params.get('oppref');
        if (isValidOppref(candidate)) {
          urlOppref = candidate.trim();
        }
      } catch (e) {}
    }

    var cookieOppref = readCookie('__oppref', opts.cookieString);
    if (!isValidOppref(cookieOppref)) {
      cookieOppref = null;
    } else {
      cookieOppref = cookieOppref.trim();
    }

    var storedOppref = useStorage ? readStoredOppref() : null;
    var resolved = urlOppref || cookieOppref || storedOppref || null;

    if (useStorage && resolved) {
      writeStoredOppref(resolved);
    }

    return resolved;
  }

  function getOppref() {
    return captureOppref();
  }

  /**
   * Safely handles genuine oppref across internal navigation (e.g., index.html -> library.html):
   * - If OpenAI consent is explicitly granted: ensures genuine captured oppref is preserved.
   * - If Marketing was rejected OR OpenAI renewal was explicitly declined: deletes oppref immediately.
   * - If visitor is undecided/pending renewal: does not read/store anything in sessionStorage and never fabricates oppref.
   */
  function preserveOpprefOnParams(searchParams) {
    if (!searchParams) return;
    if (hasOpenAIConsent()) {
      var oppref = captureOppref();
      if (oppref && !searchParams.has('oppref')) {
        searchParams.set('oppref', oppref);
      }
      return;
    }
    try {
      if (typeof window !== 'undefined' && window.PFLConsent && typeof window.PFLConsent.getState === 'function') {
        var cState = window.PFLConsent.getState();
        if (cState && cState.status === 'decided' && (!cState.marketing || cState.openaiNoticeStatus === 'declined')) {
          searchParams.delete('oppref');
        }
      }
    } catch (e) {}
  }

  function getPageMetadata(pathnameOverride) {
    var path = typeof pathnameOverride === 'string'
      ? pathnameOverride
      : (typeof window !== 'undefined' && window.location ? window.location.pathname : '/');
    var normalized = String(path || '/').toLowerCase();

    if (normalized.indexOf('library.html') !== -1 || /\/library\/?$/.test(normalized)) {
      return {
        pageId: 'generator_upsell_library',
        pageName: 'PFL Photoshoot Generator Pre-Checkout Upgrade',
        viewContents: [
          {
            id: 'pfl_generator_v3',
            name: 'PFL Photoshoot Generator V3',
            content_type: 'product',
            quantity: 1
          },
          {
            id: 'pfl_creative_libraries_addon',
            name: 'PFL Creative Libraries (Visual Direction + Shot & Pose)',
            content_type: 'product',
            quantity: 1
          }
        ]
      };
    }

    if (normalized.indexOf('thank-you-complete') !== -1) {
      return {
        pageId: 'generator_bundle_thank_you',
        pageName: 'PFL Photoshoot Generator Bundle Order Confirmation',
        viewContents: null
      };
    }

    if (normalized.indexOf('thank-you') !== -1) {
      return {
        pageId: 'generator_thank_you',
        pageName: 'PFL Photoshoot Generator Order Confirmation',
        viewContents: null
      };
    }

    if (normalized.indexOf('privacy') !== -1) {
      return {
        pageId: 'privacy_policy',
        pageName: 'Prompt Fashion Lab Privacy & Cookie Notice',
        viewContents: null
      };
    }

    return {
      pageId: 'generator_landing',
      pageName: 'PFL Photoshoot Generator V3 Landing',
      viewContents: [
        {
          id: 'pfl_generator_v3',
          name: 'PFL Photoshoot Generator V3',
          content_type: 'product',
          quantity: 1
        }
      ]
    };
  }

  function canCallOaiq() {
    return hasOpenAIConsent() && typeof window !== 'undefined' && typeof window.oaiq === 'function';
  }

  /**
   * Fires page_viewed at most once per page load when marketing consent is granted.
   */
  function trackPageViewed(pathnameOverride) {
    if (firedFlags.page_viewed || !canCallOaiq()) {
      return false;
    }
    var meta = getPageMetadata(pathnameOverride);
    firedFlags.page_viewed = true;
    window.oaiq('measure', 'page_viewed', {
      type: 'contents',
      contents: [
        {
          id: meta.pageId,
          name: meta.pageName,
          content_type: 'page'
        }
      ]
    });
    return true;
  }

  /**
   * Fires contents_viewed at most once per page load on meaningful product pages
   * (index.html and library.html) when marketing consent is granted.
   */
  function trackContentsViewed(pathnameOverride) {
    if (firedFlags.contents_viewed || !canCallOaiq()) {
      return false;
    }
    var meta = getPageMetadata(pathnameOverride);
    if (!meta.viewContents || !meta.viewContents.length) {
      return false;
    }
    firedFlags.contents_viewed = true;
    window.oaiq('measure', 'contents_viewed', {
      type: 'contents',
      currency: 'THB',
      contents: meta.viewContents
    });
    return true;
  }

  /**
   * Fires checkout_started ONLY when the customer initiates actual Stripe checkout.
   * Amounts are passed in minor currency units (THB satang: 99000 or 124000).
   */
  function trackCheckoutStarted(plan) {
    if (!canCallOaiq()) {
      return false;
    }
    var isBundle = plan === 'bundle';
    var amountMinorUnits = isBundle ? 124000 : 99000;
    var contents = isBundle
      ? [
          {
            id: 'pfl_generator_v3',
            name: 'PFL Photoshoot Generator V3',
            content_type: 'product',
            quantity: 1
          },
          {
            id: 'pfl_creative_libraries_addon',
            name: 'PFL Creative Libraries (Visual Direction + Shot & Pose)',
            content_type: 'product',
            quantity: 1
          }
        ]
      : [
          {
            id: 'pfl_generator_v3',
            name: 'PFL Photoshoot Generator V3',
            content_type: 'product',
            quantity: 1
          }
        ];

    window.oaiq('measure', 'checkout_started', {
      type: 'contents',
      amount: amountMinorUnits,
      currency: 'THB',
      contents: contents
    });
    return true;
  }

  /**
   * Fires optional custom event demo_clicked for meaningful demo video playback.
   * Never classified as checkout_started or order_created.
   */
  function trackDemoClicked() {
    if (firedFlags.demo_clicked || !canCallOaiq()) {
      return false;
    }
    firedFlags.demo_clicked = true;
    window.oaiq('measure', 'custom', { type: 'custom' }, { custom_event_name: 'demo_clicked' });
    return true;
  }

  function getTrackedOrderIds() {
    try {
      if (typeof localStorage === 'undefined') return [];
      var parsed = JSON.parse(localStorage.getItem(ORDER_DEDUP_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function markOrderTracked(sessionId) {
    try {
      if (typeof localStorage === 'undefined') return;
      var list = getTrackedOrderIds();
      if (list.indexOf(sessionId) === -1) {
        list.push(sessionId);
        // Keep storage bounded to most recent 100 order IDs
        if (list.length > 100) {
          list = list.slice(list.length - 100);
        }
        localStorage.setItem(ORDER_DEDUP_KEY, JSON.stringify(list));
      }
    } catch (e) {}
  }

  /**
   * Strictly validated order_created emitter ready for server-verified Stripe responses
   * and future OpenAI CAPI deduplication (event_id = Stripe Checkout Session ID).
   *
   * IMPORTANT:
   * - Static thank-you pages MUST NOT call this using raw URL parameters alone.
   * - Requires verifiedOrder.verifiedByServer === true, paymentStatus === 'paid',
   *   valid Stripe Checkout Session ID (cs_live_..., never evt_... or random IDs),
   *   positive integer amountMinorUnits (Stripe amount_total directly; never * 100 again),
   *   and explicit marketing consent.
   */
  function trackVerifiedOrderCreated(verifiedOrder) {
    if (!canCallOaiq()) {
      return { fired: false, reason: 'no_marketing_consent_or_pixel' };
    }
    if (!verifiedOrder || typeof verifiedOrder !== 'object') {
      return { fired: false, reason: 'missing_order_payload' };
    }
    if (verifiedOrder.verifiedByServer !== true) {
      return { fired: false, reason: 'unverified_payment_source' };
    }
    if (verifiedOrder.paymentStatus !== 'paid') {
      return { fired: false, reason: 'payment_not_paid' };
    }

    var allowTestMode = verifiedOrder.allowTestMode === true;
    if (!allowTestMode && verifiedOrder.livemode !== true) {
      return { fired: false, reason: 'non_live_transaction' };
    }

    var sessionId = typeof verifiedOrder.sessionId === 'string' ? verifiedOrder.sessionId.trim() : '';
    var validSessionId = LIVE_SESSION_ID_REGEX.test(sessionId) ||
      (allowTestMode && TEST_SESSION_ID_REGEX.test(sessionId));
    if (!validSessionId) {
      return { fired: false, reason: 'invalid_stripe_checkout_session_id' };
    }

    var amountMinorUnits = verifiedOrder.amountMinorUnits;
    if (typeof amountMinorUnits !== 'number' || !Number.isSafeInteger(amountMinorUnits) || amountMinorUnits <= 0) {
      return { fired: false, reason: 'invalid_amount_minor_units' };
    }

    var currency = typeof verifiedOrder.currency === 'string' ? verifiedOrder.currency.trim().toUpperCase() : '';
    if (!ISO_CURRENCY_REGEX.test(currency)) {
      return { fired: false, reason: 'invalid_currency' };
    }

    if (getTrackedOrderIds().indexOf(sessionId) !== -1) {
      return { fired: false, reason: 'duplicate_session_id' };
    }

    markOrderTracked(sessionId);

    var eventData = {
      type: 'contents',
      amount: amountMinorUnits,
      currency: currency
    };
    if (Array.isArray(verifiedOrder.contents) && verifiedOrder.contents.length > 0) {
      eventData.contents = verifiedOrder.contents;
    }

    window.oaiq('measure', 'order_created', eventData, { event_id: sessionId });
    return {
      fired: true,
      eventId: sessionId,
      amount: amountMinorUnits,
      currency: currency
    };
  }

  function handleConsentState() {
    if (hasOpenAIConsent()) {
      captureOppref();
      trackPageViewed();
      trackContentsViewed();
    } else {
      clear();
    }
  }

  var initialized = false;

  function init() {
    if (initialized) return;
    initialized = true;
    if (typeof window !== 'undefined' && window.PFLConsent && typeof window.PFLConsent.onChange === 'function') {
      window.PFLConsent.onChange(function (nextState) {
        if (nextState && nextState.status === 'decided' && nextState.marketing === true && nextState.openaiNoticeAccepted === true) {
          handleConsentState();
        } else {
          clear();
        }
      });
    }
    handleConsentState();
  }

  // Register consent listener and evaluate current state immediately (consent.js runs synchronously before this file)
  init();

  return {
    OPPREF_STORAGE_KEY: OPPREF_STORAGE_KEY,
    ORDER_DEDUP_KEY: ORDER_DEDUP_KEY,
    hasOpenAIConsent: hasOpenAIConsent,
    hasMarketingConsent: hasOpenAIConsent,
    captureOppref: captureOppref,
    getOppref: getOppref,
    clear: clear,
    preserveOpprefOnParams: preserveOpprefOnParams,
    getPageMetadata: getPageMetadata,
    trackPageViewed: trackPageViewed,
    trackContentsViewed: trackContentsViewed,
    trackCheckoutStarted: trackCheckoutStarted,
    trackDemoClicked: trackDemoClicked,
    trackVerifiedOrderCreated: trackVerifiedOrderCreated
  };
});
