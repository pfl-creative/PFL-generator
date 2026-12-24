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
  var DEFAULT_OPENAI_POLICY_VERSION = 'v1';
  var APPROVED_OPENAI_NOTICE_VERSION = '2026-12-23';
  var DELIMITER = '__';
  var MAX_STRIPE_CLIENT_REF_LENGTH = 200;
  var STRIPE_CLIENT_REF_REGEX = /^[A-Za-z0-9_-]{1,200}$/;
  var OPPREF_REGEX = /^[^\s;]{3,256}$/;
  var STORAGE_KEY = 'pfl_meta_attribution_v1';
  var OPPREF_STORAGE_KEY = 'pfl_openai_attribution_v1';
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
   * Returns current OpenAI marketing consent status using strict explicit opt-in semantics.
   * Requires BOTH valid Marketing consent AND explicit acceptance of the currently approved
   * OpenAI notice version. Never treats legacy Meta-only v1 consent as OpenAI consent.
   */
  function getOpenAIConsentInfo() {
    var fallback = { granted: false, status: 'unset', tokenVersion: DEFAULT_OPENAI_POLICY_VERSION };
    try {
      if (
        typeof window !== 'undefined' &&
        (window.__PFL_ATTRIBUTION_CONSENT__ === false || window.__PFL_OPENAI_CONSENT__ === false)
      ) {
        return { granted: false, status: 'rejected', tokenVersion: DEFAULT_OPENAI_POLICY_VERSION };
      }

      if (typeof window !== 'undefined' && window.PFLConsent && typeof window.PFLConsent.hasOpenAIConsent === 'function') {
        var granted = window.PFLConsent.hasOpenAIConsent() === true;
        var cState = typeof window.PFLConsent.getState === 'function' ? window.PFLConsent.getState() : null;
        return {
          granted: granted,
          status: granted ? 'granted' : (cState && cState.openaiNoticeStatus === 'declined' ? 'rejected' : 'unset'),
          tokenVersion: DEFAULT_OPENAI_POLICY_VERSION
        };
      }

      if (typeof localStorage !== 'undefined') {
        var raw = localStorage.getItem(CONSENT_STORAGE_KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && parsed.status === 'decided') {
            var isGranted = Boolean(
              parsed.marketing === true &&
              parsed.openaiNoticeAccepted === true &&
              parsed.openaiNoticeStatus === 'accepted' &&
              parsed.openaiNoticeVersion === APPROVED_OPENAI_NOTICE_VERSION
            );
            return {
              granted: isGranted,
              status: isGranted ? 'granted' : 'rejected',
              tokenVersion: DEFAULT_OPENAI_POLICY_VERSION
            };
          }
        }
      }

      return fallback;
    } catch (e) {
      return fallback;
    }
  }

  function isValidOppref(val) {
    return typeof val === 'string' && OPPREF_REGEX.test(val.trim());
  }

  /**
   * Captures genuine oppref ONLY when OpenAI consent is explicitly granted.
   * Reuses PFLOpenAITracking.captureOppref when available to avoid duplicating storage logic.
   * Never fabricates oppref and never restores withdrawn consent from cached storage.
   */
  function captureGenuineOppref(options) {
    var opts = options || {};
    var openaiAllowed = typeof opts.openaiConsent === 'boolean'
      ? opts.openaiConsent === true
      : getOpenAIConsentInfo().granted === true;

    if (!openaiAllowed) {
      if (opts.useStorage !== false) {
        try {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem(OPPREF_STORAGE_KEY);
          }
        } catch (e) {}
      }
      return null;
    }

    if (
      typeof opts.openaiConsent !== 'boolean' &&
      typeof window !== 'undefined' &&
      window.PFLOpenAITracking &&
      typeof window.PFLOpenAITracking.captureOppref === 'function'
    ) {
      return window.PFLOpenAITracking.captureOppref({
        searchString: opts.searchString,
        cookieString: opts.cookieString,
        useStorage: opts.useStorage
      });
    }

    // Standalone fallback when PFLOpenAITracking is not loaded (e.g., direct unit tests)
    var search = typeof opts.searchString === 'string'
      ? opts.searchString
      : (typeof window !== 'undefined' && window.location ? window.location.search : '');
    var urlOppref = null;
    if (search) {
      try {
        var params = new URLSearchParams(search);
        var candidate = params.get('oppref');
        if (isValidOppref(candidate)) urlOppref = candidate.trim();
      } catch (e) {}
    }

    var cookieOppref = readCookie('__oppref', opts.cookieString);
    cookieOppref = isValidOppref(cookieOppref) ? cookieOppref.trim() : null;

    var storedOppref = null;
    if (opts.useStorage !== false) {
      try {
        if (typeof sessionStorage !== 'undefined') {
          var sRaw = sessionStorage.getItem(OPPREF_STORAGE_KEY);
          if (sRaw) {
            var sParsed = JSON.parse(sRaw);
            if (sParsed && typeof sParsed === 'object' && isValidOppref(sParsed.oppref)) {
              storedOppref = sParsed.oppref.trim();
            }
          }
        }
      } catch (e) {}
    }

    return urlOppref || cookieOppref || storedOppref || null;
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

  function encodeOpprefToken(oppref) {
    if (!isValidOppref(oppref)) return null;
    var encoded = encodeSegment(oppref.trim());
    if (!encoded) return null;
    return 'o-' + encoded;
  }

  /**
   * Encodes explicit marketing consent + genuine Meta { fbp, fbc } + optional OpenAI consent
   * (oa1-v1) & genuine oppref (o-<encodedOppref>) into a Stripe-compatible client_reference_id
   * (<= 200 chars, strictly [A-Za-z0-9_-], '__' delimiter).
   *
   * Priority & overflow rules when > 200 chars:
   *   1. Preserve the existing valid Meta client_reference_id first (m1-v1 + fbp/fbc fallback).
   *   2. Append 'oa1-v1' ONLY when explicit OpenAI consent exists and it fits within 200 chars.
   *   3. Append complete 'o-<encodedOppref>' ONLY when 'oa1-v1' fits, valid oppref exists,
   *      and the complete token fits within 200 chars.
   *   4. Never truncate Meta tokens or oppref. Never emit duplicate tokens.
   *   5. Never emit Meta consent marker 'm1-v1' when Meta marketing consent does not exist.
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

    var openaiInfo = typeof opts.openaiConsent === 'boolean'
      ? {
          // OpenAI consent requires valid Marketing consent under PFL consent model
          granted: consentInfo.granted === true && opts.openaiConsent === true,
          tokenVersion: (typeof opts.openaiPolicyVersion === 'string' && /^[A-Za-z0-9]+$/.test(opts.openaiPolicyVersion))
            ? opts.openaiPolicyVersion
            : DEFAULT_OPENAI_POLICY_VERSION
        }
      : {
          granted: consentInfo.granted === true && getOpenAIConsentInfo().granted === true,
          tokenVersion: DEFAULT_OPENAI_POLICY_VERSION
        };

    if (!consentInfo.granted) {
      return {
        value: null,
        mode: 'omitted_no_consent',
        length: 0,
        truncated: false,
        metaPreserved: false,
        openaiConsentIncluded: false,
        opprefIncluded: false,
        openaiConsentDroppedOversized: false,
        opprefDroppedOversized: false
      };
    }

    var attr = attribution || {};
    var mToken = 'm1-' + consentInfo.policyVersion;
    var pToken = encodeFbpToken(attr.fbp);
    var cToken = encodeFbcToken(attr.fbc);

    // Step 1: Resolve exact existing valid Meta base client_reference_id (100% preserved)
    var metaCandidates = [];
    if (pToken && cToken) {
      metaCandidates.push({
        value: VERSION_PREFIX + DELIMITER + mToken + DELIMITER + pToken + DELIMITER + cToken,
        mode: 'consent_fbp_fbc'
      });
    }
    if (cToken) {
      metaCandidates.push({
        value: VERSION_PREFIX + DELIMITER + mToken + DELIMITER + cToken,
        mode: pToken ? 'consent_fbc_only_oversized_fallback' : 'consent_fbc_only'
      });
    }
    if (pToken) {
      metaCandidates.push({
        value: VERSION_PREFIX + DELIMITER + mToken + DELIMITER + pToken,
        mode: cToken ? 'consent_fbp_only_oversized_fallback' : 'consent_fbp_only'
      });
    }
    metaCandidates.push({
      value: VERSION_PREFIX + DELIMITER + mToken,
      mode: (pToken || cToken) ? 'consent_only_oversized_fallback' : 'consent_only'
    });

    var selectedMeta = null;
    for (var i = 0; i < metaCandidates.length; i++) {
      var candidate = metaCandidates[i];
      if (
        candidate.value.length <= MAX_STRIPE_CLIENT_REF_LENGTH &&
        STRIPE_CLIENT_REF_REGEX.test(candidate.value)
      ) {
        selectedMeta = candidate;
        break;
      }
    }

    if (!selectedMeta) {
      return {
        value: null,
        mode: 'omitted_oversized',
        length: 0,
        truncated: false,
        metaPreserved: false,
        openaiConsentIncluded: false,
        opprefIncluded: false,
        openaiConsentDroppedOversized: false,
        opprefDroppedOversized: false
      };
    }

    var finalValue = selectedMeta.value;
    var finalMode = selectedMeta.mode;
    var openaiConsentIncluded = false;
    var opprefIncluded = false;
    var openaiConsentDroppedOversized = false;
    var opprefDroppedOversized = false;

    // Step 2 & 3: Append OpenAI consent marker (oa1-v1) and genuine oppref (o-<encoded>) if permitted & within 200 chars
    if (openaiInfo.granted) {
      var oaToken = 'oa1-' + openaiInfo.tokenVersion;
      var oToken = encodeOpprefToken(attr.oppref);
      var withOa = finalValue + DELIMITER + oaToken;

      if (withOa.length <= MAX_STRIPE_CLIENT_REF_LENGTH && STRIPE_CLIENT_REF_REGEX.test(withOa)) {
        finalValue = withOa;
        openaiConsentIncluded = true;
        finalMode += '+oa1';

        if (oToken) {
          var withOppref = finalValue + DELIMITER + oToken;
          if (withOppref.length <= MAX_STRIPE_CLIENT_REF_LENGTH && STRIPE_CLIENT_REF_REGEX.test(withOppref)) {
            finalValue = withOppref;
            opprefIncluded = true;
            finalMode += '+oppref';
          } else {
            // Never truncate oppref or drop Meta tokens
            opprefDroppedOversized = true;
            finalMode += '+oppref_omitted_oversized';
          }
        }
      } else {
        // Existing Meta client_reference_id is too close to 200 chars to fit oa1-v1
        openaiConsentDroppedOversized = true;
        if (oToken) opprefDroppedOversized = true;
        finalMode += '+oa1_omitted_oversized';
      }
    }

    return {
      value: finalValue,
      mode: finalMode,
      length: finalValue.length,
      truncated: false,
      metaPreserved: true,
      openaiConsentIncluded: openaiConsentIncluded,
      opprefIncluded: opprefIncluded,
      openaiConsentDroppedOversized: openaiConsentDroppedOversized,
      opprefDroppedOversized: opprefDroppedOversized
    };
  }

  /**
   * Decodes a PFL-encoded Stripe client_reference_id back into
   * { marketingConsent, policyVersion, fbp, fbc, openaiConsent, openaiPolicyVersion, oppref, version, valid }.
   * - Missing or absent 'm1-<ver>' token ALWAYS resolves to marketingConsent: false.
   * - Missing or absent 'oa1-<ver>' token ALWAYS resolves to openaiConsent: false and oppref: null.
   * - Rejects duplicate or unknown/malformed tokens to guarantee unambiguous boundaries.
   */
  function decodeClientReferenceId(refId) {
    var empty = {
      marketingConsent: false,
      policyVersion: null,
      fbp: null,
      fbc: null,
      openaiConsent: false,
      openaiPolicyVersion: null,
      oppref: null,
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
    var openaiConsent = false;
    var openaiPolicyVersion = null;
    var oppref = null;

    var seen = { m: 0, p: 0, c: 0, oa: 0, o: 0 };

    for (var i = 1; i < parts.length; i++) {
      var token = parts[i];
      if (!token) return empty;
      var m;
      if ((m = /^m1-([A-Za-z0-9]+)$/.exec(token))) {
        seen.m += 1;
        if (seen.m > 1) return empty;
        marketingConsent = true;
        policyVersion = m[1];
      } else if ((m = /^p-(\d+)-(\d+)-(\d+)$/.exec(token))) {
        seen.p += 1;
        if (seen.p > 1) return empty;
        fbp = 'fb.' + m[1] + '.' + m[2] + '.' + m[3];
      } else if ((m = /^pr-([A-Za-z0-9_-]+)$/.exec(token))) {
        seen.p += 1;
        if (seen.p > 1) return empty;
        var decodedFbp = decodeSegment(m[1]);
        if (!isValidFbp(decodedFbp)) return empty;
        fbp = decodedFbp;
      } else if ((m = /^c-(\d+)-(\d+)-([A-Za-z0-9_-]+)$/.exec(token))) {
        seen.c += 1;
        if (seen.c > 1) return empty;
        var decodedFbclid = decodeSegment(m[3]);
        if (!isValidFbclid(decodedFbclid)) return empty;
        fbc = 'fb.' + m[1] + '.' + m[2] + '.' + decodedFbclid;
      } else if ((m = /^cr-([A-Za-z0-9_-]+)$/.exec(token))) {
        seen.c += 1;
        if (seen.c > 1) return empty;
        var decodedFbc = decodeSegment(m[1]);
        if (!isValidFbc(decodedFbc)) return empty;
        fbc = decodedFbc;
      } else if ((m = /^oa1-([A-Za-z0-9]+)$/.exec(token))) {
        seen.oa += 1;
        if (seen.oa > 1) return empty;
        openaiConsent = true;
        openaiPolicyVersion = m[1];
      } else if ((m = /^o-([A-Za-z0-9_-]+)$/.exec(token))) {
        seen.o += 1;
        if (seen.o > 1) return empty;
        var decodedOppref = decodeSegment(m[1]);
        if (!isValidOppref(decodedOppref)) return empty;
        oppref = decodedOppref;
      } else {
        // Reject unknown/ambiguous tokens
        return empty;
      }
    }

    // Reject oppref token if explicit OpenAI consent token is missing
    if (oppref && !openaiConsent) {
      return empty;
    }

    return {
      marketingConsent: marketingConsent,
      policyVersion: policyVersion,
      fbp: marketingConsent ? fbp : null,
      fbc: marketingConsent ? fbc : null,
      openaiConsent: openaiConsent,
      openaiPolicyVersion: openaiPolicyVersion,
      oppref: openaiConsent ? oppref : null,
      version: VERSION_PREFIX,
      valid: Boolean(marketingConsent || openaiConsent)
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
      var openaiConsentInfo = typeof opts.openaiConsent === 'boolean'
        ? {
            granted: marketingPermitted && opts.openaiConsent === true,
            tokenVersion: (typeof opts.openaiPolicyVersion === 'string' && /^[A-Za-z0-9]+$/.test(opts.openaiPolicyVersion))
              ? opts.openaiPolicyVersion
              : DEFAULT_OPENAI_POLICY_VERSION
          }
        : getOpenAIConsentInfo();
      var openaiPermitted = marketingPermitted && openaiConsentInfo.granted === true;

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
          if (normalizedKey === 'oppref') {
            return; // Never forward raw oppref on outgoing Stripe URLs; carried solely inside encoded client_reference_id when permitted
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
          try {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.removeItem(OPPREF_STORAGE_KEY);
            }
          } catch (e) {}
        }
        return targetUrl.toString();
      }

      // 3. Capture genuine Meta attribution (+ genuine OpenAI oppref ONLY when OpenAI consent is granted)
      var metaAttr = opts.attribution || capture({
        cookieString: opts.cookieString,
        searchString: searchStr,
        nowMs: opts.nowMs,
        useStorage: opts.useStorage
      });

      var genuineOppref = null;
      if (openaiPermitted) {
        if (opts.attribution && typeof opts.attribution.oppref === 'string') {
          genuineOppref = isValidOppref(opts.attribution.oppref) ? opts.attribution.oppref.trim() : null;
        } else {
          var opprefOpts = {
            searchString: searchStr,
            cookieString: opts.cookieString,
            useStorage: opts.useStorage
          };
          if (typeof opts.openaiConsent === 'boolean') {
            opprefOpts.openaiConsent = true;
          }
          genuineOppref = captureGenuineOppref(opprefOpts);
        }
      } else if (opts.useStorage !== false) {
        // Ensure no stale cached oppref survives when OpenAI consent is absent/declined/withdrawn
        try {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem(OPPREF_STORAGE_KEY);
          }
        } catch (e) {}
      }

      var combinedAttribution = {
        fbp: metaAttr && metaAttr.fbp ? metaAttr.fbp : null,
        fbc: metaAttr && metaAttr.fbc ? metaAttr.fbc : null,
        oppref: openaiPermitted ? genuineOppref : null
      };

      var encoded = encodeClientReferenceId(combinedAttribution, {
        marketingConsent: true,
        policyVersion: consentInfo.policyVersion,
        openaiConsent: openaiPermitted,
        openaiPolicyVersion: openaiConsentInfo.tokenVersion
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
    DEFAULT_OPENAI_POLICY_VERSION: DEFAULT_OPENAI_POLICY_VERSION,
    APPROVED_OPENAI_NOTICE_VERSION: APPROVED_OPENAI_NOTICE_VERSION,
    MAX_LENGTH: MAX_STRIPE_CLIENT_REF_LENGTH,
    getMarketingConsentInfo: getMarketingConsentInfo,
    getOpenAIConsentInfo: getOpenAIConsentInfo,
    isAttributionPermitted: isAttributionPermitted,
    clear: clear,
    readCookie: readCookie,
    extractFbclidFromFbc: extractFbclidFromFbc,
    capture: capture,
    captureGenuineOppref: captureGenuineOppref,
    encodeSegment: encodeSegment,
    decodeSegment: decodeSegment,
    encodeOpprefToken: encodeOpprefToken,
    encodeClientReferenceId: encodeClientReferenceId,
    decodeClientReferenceId: decodeClientReferenceId,
    buildStripePaymentUrl: buildStripePaymentUrl
  };
});
