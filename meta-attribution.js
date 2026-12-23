/**
 * Prompt Fashion Lab (PFL) - Meta Attribution & Consent Propagation Helper
 *
 * Captures genuine Meta attribution identifiers (_fbp, _fbc) ONLY when explicit marketing
 * consent has been granted, preserves them across the landing page -> upsell page journey,
 * clears stored attribution immediately upon consent rejection/withdrawal, and encodes
 * consent + attribution into a Stripe-compatible client_reference_id (max 200 chars,
 * strictly [A-Za-z0-9_-]).
 *
 * Strict guarantees:
 * - Explicit opt-in only: missing, rejected, or unknown consent never captures or sends data.
 * - Never fabricates _fbp, _fbc, or fbclid.
 * - Correctly parses _fbc cookies including fbclid values containing periods ('.').
 * - Never truncates identifiers; uses lossless priority fallback if oversized.
 * - Never places raw email addresses, phone numbers, or access tokens into URLs.
 * - Strips optional ad click IDs (fbclid, gclid, fbp, fbc, etc.) when marketing consent is not granted.
 * - Never blocks or breaks checkout when optional cookies are rejected or unavailable.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PFLMetaAttribution = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERSION_PREFIX = 'pfl1';
  var DEFAULT_POLICY_VERSION = 'v1';
  var DELIMITER = '__';
  var MAX_STRIPE_CLIENT_REF_LENGTH = 200;
  var STRIPE_CLIENT_REF_REGEX = /^[A-Za-z0-9_-]{1,200}$/;
  var STORAGE_KEY = 'pfl_meta_attribution_v1';
  var CONSENT_STORAGE_KEY = 'pfl_consent_v1';

  // Keys that must NEVER be forwarded to Stripe Payment Link URLs
  var SENSITIVE_PARAM_KEYS = {
    email: true,
    prefilled_email: true,
    access_token: true,
    token: true,
    api_key: true,
    apikey: true,
    secret: true,
    password: true,
    phone: true,
    customer_email: true
  };

  // Optional advertising identifiers that must NOT be forwarded when marketing consent is not granted
  var OPTIONAL_AD_PARAM_KEYS = {
    fbclid: true,
    gclid: true,
    fbp: true,
    fbc: true,
    oppref: true,
    msclkid: true,
    ttclid: true,
    wbraid: true,
    gbraid: true,
    dclid: true
  };

  /**
   * Returns current marketing consent status using strict explicit opt-in semantics.
   * Returns { granted: boolean, status: 'granted'|'rejected'|'unset', policyVersion: string }.
   */
  function getMarketingConsentInfo() {
    var fallback = { granted: false, status: 'unset', policyVersion: DEFAULT_POLICY_VERSION };
    try {
      // Explicit in-memory denial always takes highest priority
      if (typeof window !== 'undefined' && window.__PFL_ATTRIBUTION_CONSENT__ === false) {
        return { granted: false, status: 'rejected', policyVersion: DEFAULT_POLICY_VERSION };
      }

      // Primary source: live PFLConsent manager
      if (typeof window !== 'undefined' && window.PFLConsent && typeof window.PFLConsent.getState === 'function') {
        var cState = window.PFLConsent.getState();
        var policyVer = (cState && typeof cState.version === 'string' && /^[A-Za-z0-9]+$/.test(cState.version))
          ? cState.version
          : DEFAULT_POLICY_VERSION;
        if (cState && cState.status === 'decided' && cState.marketing === true) {
          return { granted: true, status: 'granted', policyVersion: policyVer };
        }
        return {
          granted: false,
          status: (cState && cState.status === 'decided') ? 'rejected' : 'unset',
          policyVersion: policyVer
        };
      }

      // Fallback source: persisted first-party localStorage consent record
      if (typeof localStorage !== 'undefined') {
        var raw = localStorage.getItem(CONSENT_STORAGE_KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && parsed.status === 'decided') {
            var pVer = (typeof parsed.version === 'string' && /^[A-Za-z0-9]+$/.test(parsed.version))
              ? parsed.version
              : DEFAULT_POLICY_VERSION;
            return {
              granted: parsed.marketing === true,
              status: parsed.marketing === true ? 'granted' : 'rejected',
              policyVersion: pVer
            };
          }
        }
      }

      // Explicit test/programmatic opt-in override (only when strictly true)
      if (typeof window !== 'undefined' && window.__PFL_ATTRIBUTION_CONSENT__ === true) {
        return { granted: true, status: 'granted', policyVersion: DEFAULT_POLICY_VERSION };
      }

      return fallback;
    } catch (e) {
      return fallback;
    }
  }

  /**
   * Strict opt-in permission check for marketing attribution capture and propagation.
   */
  function isAttributionPermitted() {
    return getMarketingConsentInfo().granted === true;
  }

  /**
   * Clears any previously stored attribution identifiers from sessionStorage.
   */
  function clear() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(STORAGE_KEY);
      }
    } catch (e) {}
  }

  /**
   * Reads a single cookie value by exact name from document.cookie.
   */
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

  /**
   * Validates genuine Meta _fbp format: fb.<subdomainIndex>.<creationTimeMs>.<randomId>
   */
  function isValidFbp(val) {
    return typeof val === 'string' && /^fb\.\d+\.\d+\.[A-Za-z0-9_-]+$/.test(val);
  }

  /**
   * Validates genuine Meta _fbc format: fb.<subdomainIndex>.<creationTimeMs>.<fbclid>
   * Supports fbclid values that may contain periods ('.').
   */
  function isValidFbc(val) {
    return typeof val === 'string' && /^fb\.\d+\.\d+\.[^\s;]+$/.test(val);
  }

  /**
   * Extracts the full fbclid payload from a valid _fbc cookie (after the 3rd period),
   * safely preserving any periods inside fbclid itself.
   */
  function extractFbclidFromFbc(fbc) {
    if (typeof fbc !== 'string') return null;
    var match = /^fb\.\d+\.\d+\.([^\s;]+)$/.exec(fbc);
    return match ? match[1] : null;
  }

  /**
   * Validates genuine Meta fbclid query parameter (non-empty, no whitespace/semicolons).
   */
  function isValidFbclid(val) {
    return typeof val === 'string' && /^[^\s;]{4,}$/.test(val);
  }

  /**
   * Reads preserved genuine attribution state from first-party sessionStorage.
   */
  function readSessionState() {
    try {
      if (typeof sessionStorage === 'undefined') return {};
      var raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  /**
   * Writes genuinely observed attribution values to first-party sessionStorage.
   */
  function writeSessionState(state) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      // Ignore storage quota or private-mode restriction errors
    }
  }

  /**
   * Extracts fbclid from a query string if genuinely present.
   */
  function extractFbclidFromSearch(searchString) {
    try {
      var search = typeof searchString === 'string'
        ? searchString
        : (typeof window !== 'undefined' && window.location ? window.location.search : '');
      if (!search) return null;
      var params = new URLSearchParams(search);
      var fbclid = params.get('fbclid');
      return isValidFbclid(fbclid) ? fbclid : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Captures genuine _fbp and _fbc identifiers ONLY when explicit marketing consent is granted.
   * Immediately clears sessionStorage if marketing consent is not granted (unset, rejected, or withdrawn).
   * Preserves original _fbc cookie timestamp (including when fbclid contains periods).
   * Never fabricates identifiers for organic/direct visitors.
   */
  function capture(options) {
    var opts = options || {};
    var useStorage = opts.useStorage !== false;

    if (!isAttributionPermitted()) {
      if (useStorage) {
        clear();
      }
      return { fbp: null, fbc: null };
    }

    var cookieStr = typeof opts.cookieString === 'string' ? opts.cookieString : undefined;
    var searchStr = typeof opts.searchString === 'string' ? opts.searchString : undefined;
    var nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();

    var stored = useStorage ? readSessionState() : {};

    // 1. Capture genuine _fbp cookie (never fabricated)
    var cookieFbp = readCookie('_fbp', cookieStr);
    var fbp = isValidFbp(cookieFbp)
      ? cookieFbp
      : (isValidFbp(stored.fbp) ? stored.fbp : null);

    // 2. Capture genuine _fbc cookie (preserving original timestamp even if fbclid contains '.')
    var cookieFbc = readCookie('_fbc', cookieStr);
    var urlFbclid = extractFbclidFromSearch(searchStr);
    var fbc = null;

    if (urlFbclid) {
      var cookieFbclid = extractFbclidFromFbc(cookieFbc);
      var storedFbclid = extractFbclidFromFbc(stored.fbc);

      if (cookieFbclid === urlFbclid) {
        fbc = cookieFbc;
      } else if (storedFbclid === urlFbclid) {
        // Preserve stable timestamp captured earlier in this session for the same genuine fbclid
        fbc = stored.fbc;
      } else {
        // Format genuine URL fbclid per official Meta CAPI spec: fb.1.<creation_time_ms>.<fbclid>
        fbc = 'fb.1.' + String(nowMs) + '.' + urlFbclid;
      }
    } else if (isValidFbc(cookieFbc)) {
      fbc = cookieFbc;
    } else if (isValidFbc(stored.fbc)) {
      fbc = stored.fbc;
    }

    // Persist only genuine non-null values within this browser session
    if (useStorage && (fbp || fbc)) {
      var nextState = {};
      if (fbp) nextState.fbp = fbp;
      if (fbc) nextState.fbc = fbc;
      writeSessionState(nextState);
    }

    return { fbp: fbp, fbc: fbc };
  }

  /**
   * Reversible encoder producing strictly [A-Za-z0-9_-] with NO '__' occurrences.
   * Escape table:
   *   '_' -> '_u'
   *   '.' -> '_p'
   *   any other non-[A-Za-z0-9-] byte -> '_x<2-hex-lowercase>'
   */
  function encodeSegment(str) {
    if (typeof str !== 'string') return '';
    var out = '';
    for (var i = 0; i < str.length; i++) {
      var ch = str.charAt(i);
      var code = str.charCodeAt(i);
      if (
        (code >= 48 && code <= 57) ||  // 0-9
        (code >= 65 && code <= 90) ||  // A-Z
        (code >= 97 && code <= 122) || // a-z
        code === 45                    // '-'
      ) {
        out += ch;
      } else if (ch === '_') {
        out += '_u';
      } else if (ch === '.') {
        out += '_p';
      } else if (code < 128) {
        out += '_x' + (code < 16 ? '0' : '') + code.toString(16);
      } else {
        var utf8Pct = encodeURIComponent(ch);
        out += utf8Pct.replace(/%([0-9A-Fa-f]{2})/g, function (_, hex) {
          return '_x' + hex.toLowerCase();
        });
      }
    }
    return out;
  }

  /**
   * Reversible decoder corresponding to encodeSegment.
   */
  function decodeSegment(encoded) {
    if (typeof encoded !== 'string') return '';
    var pctEncoded = '';
    for (var i = 0; i < encoded.length; i++) {
      var ch = encoded.charAt(i);
      if (ch === '_') {
        var next = encoded.charAt(i + 1);
        if (next === 'u') {
          pctEncoded += '_';
          i += 1;
        } else if (next === 'p') {
          pctEncoded += '.';
          i += 1;
        } else if (next === 'x' && i + 3 < encoded.length) {
          var hex = encoded.slice(i + 2, i + 4);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            pctEncoded += '%' + hex;
            i += 3;
          } else {
            return null;
          }
        } else {
          return null;
        }
      } else {
        pctEncoded += ch;
      }
    }
    try {
      return decodeURIComponent(pctEncoded);
    } catch (e) {
      return null;
    }
  }

  function encodeFbpToken(fbp) {
    if (!isValidFbp(fbp)) return null;
    var match = /^fb\.(\d+)\.(\d+)\.(\d+)$/.exec(fbp);
    if (match) {
      return 'p-' + match[1] + '-' + match[2] + '-' + match[3];
    }
    return 'pr-' + encodeSegment(fbp);
  }

  function encodeFbcToken(fbc) {
    if (!isValidFbc(fbc)) return null;
    var match = /^fb\.(\d+)\.(\d+)\.([^\s;]+)$/.exec(fbc);
    if (match) {
      return 'c-' + match[1] + '-' + match[2] + '-' + encodeSegment(match[3]);
    }
    return 'cr-' + encodeSegment(fbc);
  }

  /**
   * Encodes explicit marketing consent + genuine { fbp, fbc } into a Stripe-compatible
   * client_reference_id (<= 200 chars, strictly [A-Za-z0-9_-]).
   *
   * Explicit opt-in rule:
   *   - If marketingConsent !== true, ALWAYS returns value: null (omitted).
   *   - If marketingConsent === true, includes explicit affirmative marker 'm1-<policyVersion>'
   *     and applies lossless priority fallback when combined length exceeds 200 chars:
   *       1. m1-<ver> + fbp + fbc
   *       2. m1-<ver> + fbc only
   *       3. m1-<ver> + fbp only
   *       4. m1-<ver> only (preserves explicit marketing consent for organic buyers)
   */
  function encodeClientReferenceId(attribution, options) {
    var opts = options || {};
    var consentInfo = typeof opts.marketingConsent === 'boolean'
      ? {
          granted: opts.marketingConsent === true,
          policyVersion: (typeof opts.policyVersion === 'string' && /^[A-Za-z0-9]+$/.test(opts.policyVersion))
            ? opts.policyVersion
            : DEFAULT_POLICY_VERSION
        }
      : getMarketingConsentInfo();

    if (!consentInfo.granted) {
      return {
        value: null,
        mode: 'omitted_no_consent',
        length: 0,
        truncated: false
      };
    }

    var attr = attribution || {};
    var mToken = 'm1-' + consentInfo.policyVersion;
    var pToken = encodeFbpToken(attr.fbp);
    var cToken = encodeFbcToken(attr.fbc);

    var candidates = [];
    if (pToken && cToken) {
      candidates.push({
        value: VERSION_PREFIX + DELIMITER + mToken + DELIMITER + pToken + DELIMITER + cToken,
        mode: 'consent_fbp_fbc'
      });
    }
    if (cToken) {
      candidates.push({
        value: VERSION_PREFIX + DELIMITER + mToken + DELIMITER + cToken,
        mode: pToken ? 'consent_fbc_only_oversized_fallback' : 'consent_fbc_only'
      });
    }
    if (pToken) {
      candidates.push({
        value: VERSION_PREFIX + DELIMITER + mToken + DELIMITER + pToken,
        mode: cToken ? 'consent_fbp_only_oversized_fallback' : 'consent_fbp_only'
      });
    }
    candidates.push({
      value: VERSION_PREFIX + DELIMITER + mToken,
      mode: (pToken || cToken) ? 'consent_only_oversized_fallback' : 'consent_only'
    });

    for (var i = 0; i < candidates.length; i++) {
      var candidate = candidates[i];
      if (
        candidate.value.length <= MAX_STRIPE_CLIENT_REF_LENGTH &&
        STRIPE_CLIENT_REF_REGEX.test(candidate.value)
      ) {
        return {
          value: candidate.value,
          mode: candidate.mode,
          length: candidate.value.length,
          truncated: false
        };
      }
    }

    return {
      value: null,
      mode: 'omitted_oversized',
      length: 0,
      truncated: false
    };
  }

  /**
   * Decodes a PFL-encoded Stripe client_reference_id back into
   * { marketingConsent, policyVersion, fbp, fbc, version, valid }.
   * Missing or absent 'm1-<ver>' token ALWAYS resolves to marketingConsent: false.
   */
  function decodeClientReferenceId(refId) {
    var empty = {
      marketingConsent: false,
      policyVersion: null,
      fbp: null,
      fbc: null,
      version: null,
      valid: false
    };
    if (typeof refId !== 'string' || !refId) return empty;
    if (!STRIPE_CLIENT_REF_REGEX.test(refId)) return empty;

    var parts = refId.split(DELIMITER);
    if (parts.length < 2 || parts[0] !== VERSION_PREFIX) {
      return empty;
    }

    var marketingConsent = false;
    var policyVersion = null;
    var fbp = null;
    var fbc = null;

    for (var i = 1; i < parts.length; i++) {
      var token = parts[i];
      var m;
      if ((m = /^m1-([A-Za-z0-9]+)$/.exec(token))) {
        marketingConsent = true;
        policyVersion = m[1];
      } else if ((m = /^p-(\d+)-(\d+)-(\d+)$/.exec(token))) {
        fbp = 'fb.' + m[1] + '.' + m[2] + '.' + m[3];
      } else if ((m = /^pr-([A-Za-z0-9_-]+)$/.exec(token))) {
        var decodedFbp = decodeSegment(m[1]);
        if (isValidFbp(decodedFbp)) fbp = decodedFbp;
      } else if ((m = /^c-(\d+)-(\d+)-([A-Za-z0-9_-]+)$/.exec(token))) {
        var decodedFbclid = decodeSegment(m[3]);
        if (isValidFbclid(decodedFbclid)) {
          fbc = 'fb.' + m[1] + '.' + m[2] + '.' + decodedFbclid;
        }
      } else if ((m = /^cr-([A-Za-z0-9_-]+)$/.exec(token))) {
        var decodedFbc = decodeSegment(m[1]);
        if (isValidFbc(decodedFbc)) fbc = decodedFbc;
      }
    }

    return {
      marketingConsent: marketingConsent,
      policyVersion: policyVersion,
      fbp: marketingConsent ? fbp : null,
      fbc: marketingConsent ? fbc : null,
      version: VERSION_PREFIX,
      valid: Boolean(marketingConsent || fbp || fbc)
    };
  }

  /**
   * Builds a Stripe Payment Link URL preserving safe non-PII query parameters
   * (UTMs, prefilled_promo_code, source, etc.).
   * - When marketing consent IS granted: attaches encoded client_reference_id (m1-<ver> + fbp/fbc).
   * - When marketing consent is NOT granted: omits client_reference_id AND strips optional
   *   advertising click parameters (fbclid, gclid, fbp, fbc, etc.) before redirecting to Stripe.
   */
  function buildStripePaymentUrl(baseUrl, options) {
    try {
      var opts = options || {};
      var targetUrl = new URL(baseUrl);
      var searchStr = typeof opts.searchString === 'string'
        ? opts.searchString
        : (typeof window !== 'undefined' && window.location ? window.location.search : '');

      var consentInfo = typeof opts.marketingConsent === 'boolean'
        ? {
            granted: opts.marketingConsent === true,
            policyVersion: (typeof opts.policyVersion === 'string' && /^[A-Za-z0-9]+$/.test(opts.policyVersion))
              ? opts.policyVersion
              : DEFAULT_POLICY_VERSION
          }
        : getMarketingConsentInfo();

      var marketingPermitted = consentInfo.granted === true;
      var openaiPermitted = false;
      if (typeof opts.openaiConsent === 'boolean') {
        openaiPermitted = marketingPermitted && opts.openaiConsent === true;
      } else if (typeof window !== 'undefined' && window.PFLConsent && typeof window.PFLConsent.hasOpenAIConsent === 'function') {
        openaiPermitted = marketingPermitted && window.PFLConsent.hasOpenAIConsent() === true;
      } else {
        try {
          if (typeof localStorage !== 'undefined') {
            var cRaw = localStorage.getItem(CONSENT_STORAGE_KEY);
            if (cRaw) {
              var cParsed = JSON.parse(cRaw);
              openaiPermitted = marketingPermitted && Boolean(cParsed && cParsed.openaiNoticeAccepted === true);
            }
          }
        } catch (e) {}
      }

      // 1. Preserve safe query parameters (UTMs, prefilled_promo_code, source)
      if (searchStr) {
        var currentParams = new URLSearchParams(searchStr);
        currentParams.forEach(function (value, key) {
          var normalizedKey = String(key || '').toLowerCase();
          if (SENSITIVE_PARAM_KEYS[normalizedKey]) {
            return; // Never forward sensitive/PII parameters
          }
          if (normalizedKey === 'client_reference_id') {
            return; // Managed exclusively by validated encoder below
          }
          if (normalizedKey === 'oppref' && !openaiPermitted) {
            return; // Never forward oppref unless OpenAI-specific consent is explicitly granted
          }
          if (!marketingPermitted && OPTIONAL_AD_PARAM_KEYS[normalizedKey]) {
            return; // Do not forward fbclid, gclid, fbp, fbc, etc. without marketing consent
          }
          targetUrl.searchParams.set(key, value);
        });
      }

      // 2. When marketing consent is NOT granted, ensure stored attribution is cleared and omit client_reference_id
      if (!marketingPermitted) {
        if (opts.useStorage !== false) {
          clear();
        }
        return targetUrl.toString();
      }

      // 3. Capture genuine attribution and encode affirmative marketing consent + fbp/fbc
      var attribution = opts.attribution || capture({
        cookieString: opts.cookieString,
        searchString: searchStr,
        nowMs: opts.nowMs,
        useStorage: opts.useStorage
      });

      var encoded = encodeClientReferenceId(attribution, {
        marketingConsent: true,
        policyVersion: consentInfo.policyVersion
      });
      if (encoded.value && !targetUrl.searchParams.has('client_reference_id')) {
        targetUrl.searchParams.set('client_reference_id', encoded.value);
      }

      return targetUrl.toString();
    } catch (e) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[PFLMetaAttribution] Fallback to base Stripe URL:', e);
      }
      return baseUrl;
    }
  }

  return {
    VERSION: VERSION_PREFIX,
    DEFAULT_POLICY_VERSION: DEFAULT_POLICY_VERSION,
    MAX_LENGTH: MAX_STRIPE_CLIENT_REF_LENGTH,
    getMarketingConsentInfo: getMarketingConsentInfo,
    isAttributionPermitted: isAttributionPermitted,
    clear: clear,
    readCookie: readCookie,
    extractFbclidFromFbc: extractFbclidFromFbc,
    capture: capture,
    encodeSegment: encodeSegment,
    decodeSegment: decodeSegment,
    encodeClientReferenceId: encodeClientReferenceId,
    decodeClientReferenceId: decodeClientReferenceId,
    buildStripePaymentUrl: buildStripePaymentUrl
  };
});
