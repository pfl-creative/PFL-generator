/**
 * Prompt Fashion Lab (PFL) - Lightweight First-Party Consent Manager
 *
 * - Defaults to essential-only until explicit opt-in consent is granted.
 * - Persists consent state & policy version in localStorage across all pages and visits.
 * - Gates Meta Pixel (1612021557290772) and GA4 (G-DDGN5M6J9N) until permitted.
 * - Clears stored attribution data & best-effort expires optional cookies on reject/withdrawal.
 * - Never blocks checkout, Stripe payment, or transactional email delivery.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PFLConsent = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var STORAGE_KEY = 'pfl_consent_v1';
  var POLICY_VERSION = 'v1';
  var POLICY_DATE = '2026-12-03';
  var OPENAI_NOTICE_VERSION = '2026-12-23';
  var META_PIXEL_ID = '1612021557290772';
  var GA4_MEASUREMENT_ID = 'G-DDGN5M6J9N';

  var listeners = [];
  var gaLoaded = false;
  var metaLoaded = false;
  var uiMounted = false;

  function defaultState() {
    return {
      version: POLICY_VERSION,
      policyDate: POLICY_DATE,
      essential: true,
      analytics: false,
      marketing: false,
      openaiNoticeAccepted: false,
      openaiNoticeStatus: 'pending',
      openaiNoticeVersion: null,
      status: 'unset',
      updatedAt: null
    };
  }

  function readState() {
    try {
      if (typeof localStorage === 'undefined') return defaultState();
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return defaultState();
      // Require matching policy version for valid prior decision
      if (parsed.version !== POLICY_VERSION || parsed.status !== 'decided') {
        return defaultState();
      }
      var marketing = parsed.marketing === true;
      // NEVER auto-grant OpenAI consent from legacy Meta-only v1 records or outdated notice versions
      var openaiAccepted = marketing &&
        parsed.openaiNoticeAccepted === true &&
        parsed.openaiNoticeVersion === OPENAI_NOTICE_VERSION;
      var openaiStatus;
      if (parsed.openaiNoticeStatus === 'accepted' && openaiAccepted) {
        openaiStatus = 'accepted';
      } else if (parsed.openaiNoticeStatus === 'declined' && parsed.openaiNoticeVersion === OPENAI_NOTICE_VERSION) {
        openaiStatus = 'declined';
      } else if (!marketing) {
        openaiStatus = 'declined';
      } else {
        // Legacy Meta-only v1 Marketing visitor (or outdated OpenAI notice): preserve Meta, keep OpenAI disabled, prompt renewal once
        openaiStatus = 'pending';
      }
      return {
        version: POLICY_VERSION,
        policyDate: parsed.policyDate || POLICY_DATE,
        essential: true,
        analytics: parsed.analytics === true,
        marketing: marketing,
        openaiNoticeAccepted: openaiAccepted,
        openaiNoticeStatus: openaiStatus,
        openaiNoticeVersion: typeof parsed.openaiNoticeVersion === 'string' ? parsed.openaiNoticeVersion : null,
        status: 'decided',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
      };
    } catch (e) {
      return defaultState();
    }
  }

  function writeState(next) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (e) {
      // Ignore storage restrictions; in-memory state still applies for current page
    }
  }

  var currentState = readState();

  function syncGlobalFlags(state) {
    if (typeof window === 'undefined') return;
    var marketingGranted = state.status === 'decided' && state.marketing === true;
    var openaiGranted = marketingGranted && state.openaiNoticeAccepted === true;
    window.PFL_CONSENT = {
      version: state.version,
      policyDate: state.policyDate,
      essential: true,
      analytics: state.analytics === true,
      marketing: state.marketing === true,
      openaiNoticeAccepted: state.openaiNoticeAccepted === true,
      openaiNoticeStatus: state.openaiNoticeStatus,
      openaiNoticeVersion: state.openaiNoticeVersion,
      status: state.status,
      updatedAt: state.updatedAt
    };
    window.__PFL_ATTRIBUTION_CONSENT__ = marketingGranted;
    window.__PFL_OPENAI_CONSENT__ = openaiGranted;
    window['ga-disable-' + GA4_MEASUREMENT_ID] = !(state.status === 'decided' && state.analytics === true);
  }

  function expireCookie(name) {
    if (typeof document === 'undefined') return;
    try {
      var hostname = (typeof window !== 'undefined' && window.location && window.location.hostname)
        ? window.location.hostname
        : '';
      var expires = 'Thu, 01 Jan 1970 00:00:00 GMT';
      document.cookie = name + '=; expires=' + expires + '; path=/; SameSite=Lax';
      if (hostname && hostname.indexOf('.') !== -1) {
        document.cookie = name + '=; expires=' + expires + '; path=/; domain=' + hostname + '; SameSite=Lax';
        var parts = hostname.split('.');
        if (parts.length >= 2) {
          var rootDomain = '.' + parts.slice(-2).join('.');
          document.cookie = name + '=; expires=' + expires + '; path=/; domain=' + rootDomain + '; SameSite=Lax';
        }
      }
    } catch (e) {
      // Best-effort cleanup
    }
  }

  function clearOpenAIData() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('pfl_openai_attribution_v1');
      }
    } catch (e) {}

    if (typeof window !== 'undefined' && window.PFLOpenAITracking && typeof window.PFLOpenAITracking.clear === 'function') {
      window.PFLOpenAITracking.clear();
    }

    if (typeof window !== 'undefined' && typeof window.oaiq === 'function') {
      try {
        window.oaiq('consent', false);
      } catch (e) {}
    }

    expireCookie('__oppref');
  }

  function clearMarketingData() {
    // 1. Clear preserved attribution in sessionStorage immediately
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('pfl_meta_attribution_v1');
      }
    } catch (e) {}

    if (typeof window !== 'undefined' && window.PFLMetaAttribution && typeof window.PFLMetaAttribution.clear === 'function') {
      window.PFLMetaAttribution.clear();
    }

    // 2. Revoke Meta Pixel consent if loaded in this tab
    if (typeof window !== 'undefined' && typeof window.fbq === 'function') {
      try {
        window.fbq('consent', 'revoke');
      } catch (e) {}
    }

    // 3. Best-effort expire first-party Meta attribution cookies
    expireCookie('_fbp');
    expireCookie('_fbc');

    // 4. Also revoke OpenAI Pixel consent and clear OpenAI attribution data
    clearOpenAIData();
  }

  function clearAnalyticsCookies() {
    expireCookie('_ga');
    expireCookie('_ga_' + GA4_MEASUREMENT_ID.replace(/^G-/, ''));
  }

  function loadGA4() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    window['ga-disable-' + GA4_MEASUREMENT_ID] = false;
    if (gaLoaded) return;
    gaLoaded = true;

    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== 'function') {
      window.gtag = function () {
        window.dataLayer.push(arguments);
      };
    }
    window.gtag('js', new Date());
    window.gtag('config', GA4_MEASUREMENT_ID);

    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA4_MEASUREMENT_ID;
    var head = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
    head.appendChild(s);
  }

  function loadMetaPixel() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (metaLoaded) {
      if (typeof window.fbq === 'function') {
        try {
          window.fbq('consent', 'grant');
        } catch (e) {}
      }
      return;
    }
    metaLoaded = true;

    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return;
      n = f.fbq = function () {
        n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
      };
      if (!f._fbq) f._fbq = n;
      n.push = n;
      n.loaded = !0;
      n.version = '2.0';
      n.queue = [];
      t = b.createElement(e);
      t.async = !0;
      t.src = v;
      s = b.getElementsByTagName(e)[0];
      if (s && s.parentNode) {
        s.parentNode.insertBefore(t, s);
      } else {
        (b.head || b.documentElement).appendChild(t);
      }
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');

    window.fbq('consent', 'grant');
    window.fbq('init', META_PIXEL_ID);
    window.fbq('track', 'PageView');
  }

  function applyState(state, triggerAttributionCapture) {
    syncGlobalFlags(state);

    if (state.status === 'decided' && state.analytics) {
      loadGA4();
    } else if (state.status === 'decided' && !state.analytics) {
      clearAnalyticsCookies();
    }

    if (state.status === 'decided' && state.marketing) {
      loadMetaPixel();
      if (triggerAttributionCapture && typeof window !== 'undefined' && window.PFLMetaAttribution) {
        window.PFLMetaAttribution.capture();
        setTimeout(function () {
          if (window.PFLMetaAttribution && hasMarketingConsent()) {
            window.PFLMetaAttribution.capture();
          }
        }, 1500);
      }

      // OpenAI requires BOTH valid Marketing consent AND explicit acceptance of the updated OpenAI notice
      if (state.openaiNoticeAccepted === true) {
        if (typeof window !== 'undefined' && typeof window.oaiq === 'function') {
          try {
            window.oaiq('consent', true);
          } catch (e) {}
        }
        if (triggerAttributionCapture && typeof window !== 'undefined' && window.PFLOpenAITracking) {
          window.PFLOpenAITracking.captureOppref();
        }
      } else {
        // Returning legacy Meta-only visitor: keep Meta intact, keep OpenAI strictly disabled
        clearOpenAIData();
      }
    } else {
      clearMarketingData();
    }
  }

  function notifyListeners(state) {
    for (var i = 0; i < listeners.length; i++) {
      try {
        listeners[i](state);
      } catch (e) {}
    }
  }

  function setConsent(prefs) {
    var marketing = Boolean(prefs && prefs.marketing);
    var openaiAccepted = false;
    var openaiStatus = 'declined';

    if (marketing) {
      if (prefs && typeof prefs.openaiNoticeAccepted === 'boolean') {
        openaiAccepted = prefs.openaiNoticeAccepted;
      } else {
        openaiAccepted = true;
      }
      if (prefs && (prefs.openaiNoticeStatus === 'accepted' || prefs.openaiNoticeStatus === 'declined')) {
        openaiStatus = prefs.openaiNoticeStatus;
      } else {
        openaiStatus = openaiAccepted ? 'accepted' : 'declined';
      }
    }

    var next = {
      version: POLICY_VERSION,
      policyDate: POLICY_DATE,
      essential: true,
      analytics: Boolean(prefs && prefs.analytics),
      marketing: marketing,
      openaiNoticeAccepted: openaiAccepted,
      openaiNoticeStatus: openaiStatus,
      openaiNoticeVersion: OPENAI_NOTICE_VERSION,
      status: 'decided',
      updatedAt: new Date().toISOString()
    };
    currentState = next;
    writeState(next);
    applyState(next, true);
    hideBanner();
    hideRenewalBanner();
    closeSettings();
    notifyListeners(next);
    return next;
  }

  function hasMarketingConsent() {
    return currentState.status === 'decided' && currentState.marketing === true;
  }

  function hasOpenAIConsent() {
    return currentState.status === 'decided' &&
      currentState.marketing === true &&
      currentState.openaiNoticeAccepted === true &&
      currentState.openaiNoticeStatus === 'accepted' &&
      currentState.openaiNoticeVersion === OPENAI_NOTICE_VERSION;
  }

  function needsOpenAIRenewal(state) {
    var s = state || currentState;
    return s.status === 'decided' &&
      s.marketing === true &&
      s.openaiNoticeAccepted !== true &&
      s.openaiNoticeStatus === 'pending';
  }

  function acceptOpenAIRenewal() {
    return setConsent({
      analytics: currentState.analytics === true,
      marketing: true,
      openaiNoticeAccepted: true,
      openaiNoticeStatus: 'accepted'
    });
  }

  function declineOpenAIRenewal() {
    // Preserves existing Meta Marketing & Analytics choices; keeps OpenAI disabled and stops re-prompting
    return setConsent({
      analytics: currentState.analytics === true,
      marketing: currentState.marketing === true,
      openaiNoticeAccepted: false,
      openaiNoticeStatus: 'declined'
    });
  }

  function hasAnalyticsConsent() {
    return currentState.status === 'decided' && currentState.analytics === true;
  }

  // --- LIGHTWEIGHT PFL-BRANDED UI (NON-OBSTRUCTIVE, MOBILE-FIRST) ---
  function injectStyles() {
    if (typeof document === 'undefined' || document.getElementById('pfl-consent-styles')) return;
    var css = [
      '.pfl-consent-banner {',
      '  position: fixed; left: 16px; bottom: 16px; z-index: 9990;',
      '  width: calc(100% - 32px); max-width: 420px;',
      '  background: #F7F3EA; color: #202020;',
      '  border: 1.5px solid #202020; border-radius: 12px;',
      '  box-shadow: 4px 4px 0 #202020;',
      '  padding: 16px 18px;',
      '  font-family: "Prompt", -apple-system, BlinkMacSystemFont, sans-serif;',
      '  font-size: 13.5px; line-height: 1.55;',
      '}',
      '@media (max-width: 768px) {',
      '  .pfl-consent-banner {',
      '    left: 12px; right: 12px; bottom: 78px; width: auto; max-width: none;',
      '    padding: 14px 15px; font-size: 13px;',
      '  }',
      '}',
      '.pfl-consent-title {',
      '  font-family: "Space Grotesk", "Prompt", sans-serif;',
      '  font-size: 15px; font-weight: 700; margin: 0 0 6px; color: #202020;',
      '}',
      '.pfl-consent-desc { margin: 0 0 12px; color: rgba(32, 32, 32, 0.88); }',
      '.pfl-consent-actions {',
      '  display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px;',
      '}',
      '.pfl-consent-btn {',
      '  appearance: none; cursor: pointer;',
      '  font-family: "Prompt", sans-serif; font-size: 13px; font-weight: 600;',
      '  padding: 9px 10px; border-radius: 8px; border: 1.5px solid #202020;',
      '  transition: transform 0.15s ease, opacity 0.15s ease;',
      '  text-align: center; line-height: 1.25;',
      '}',
      '.pfl-consent-btn:hover { transform: translateY(-1px); }',
      '.pfl-consent-btn-accept { background: #F3E36C; color: #202020; }',
      '.pfl-consent-btn-reject { background: #FFFFFF; color: #202020; }',
      '.pfl-consent-btn-save { background: #202020; color: #F7F3EA; }',
      '.pfl-consent-links {',
      '  display: flex; align-items: center; gap: 14px; flex-wrap: wrap;',
      '  font-size: 12px;',
      '}',
      '.pfl-consent-link {',
      '  color: #202020; text-decoration: underline; text-underline-offset: 3px;',
      '  background: none; border: none; padding: 0; cursor: pointer;',
      '  font-family: inherit; font-size: 12px; opacity: 0.82;',
      '}',
      '.pfl-consent-link:hover { opacity: 1; }',
      '.pfl-consent-modal-wrap {',
      '  position: fixed; inset: 0; z-index: 9995;',
      '  background: rgba(32, 32, 32, 0.45);',
      '  display: none; align-items: flex-end; justify-content: center; padding: 16px;',
      '}',
      '@media (min-width: 640px) {',
      '  .pfl-consent-modal-wrap { align-items: center; }',
      '}',
      '.pfl-consent-modal-wrap.open { display: flex; }',
      '.pfl-consent-modal {',
      '  width: 100%; max-width: 460px; max-height: 88vh; overflow-y: auto;',
      '  background: #F7F3EA; color: #202020;',
      '  border: 1.5px solid #202020; border-radius: 14px;',
      '  box-shadow: 5px 5px 0 #202020; padding: 20px;',
      '  font-family: "Prompt", -apple-system, BlinkMacSystemFont, sans-serif;',
      '}',
      '.pfl-consent-modal-head {',
      '  display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px;',
      '}',
      '.pfl-consent-close {',
      '  background: #FFFFFF; border: 1.5px solid #202020; border-radius: 6px;',
      '  width: 30px; height: 30px; cursor: pointer; font-size: 16px; line-height: 1;',
      '}',
      '.pfl-consent-row {',
      '  background: #FFFFFF; border: 1px solid rgba(32, 32, 32, 0.2); border-radius: 10px;',
      '  padding: 12px; margin-bottom: 10px;',
      '}',
      '.pfl-consent-row-top {',
      '  display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 4px;',
      '}',
      '.pfl-consent-row-title { font-weight: 600; font-size: 13.5px; }',
      '.pfl-consent-row-desc { font-size: 12px; color: rgba(32, 32, 32, 0.78); margin: 0; }',
      '.pfl-consent-badge {',
      '  font-size: 11px; font-weight: 600; background: #F7F3EA;',
      '  border: 1px solid #202020; border-radius: 999px; padding: 2px 8px; white-space: nowrap;',
      '}',
      '.pfl-consent-switch {',
      '  width: 18px; height: 18px; accent-color: #202020; cursor: pointer; flex-shrink: 0;',
      '}',
      '.pfl-consent-modal-actions {',
      '  display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 12px;',
      '}',
      '.pfl-consent-modal-actions .pfl-consent-btn-save { grid-column: 1 / -1; }',
      '.pfl-consent-banner-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }',
      '.pfl-consent-dismiss { background: transparent; border: none; color: #202020; font-size: 18px; line-height: 1; cursor: pointer; padding: 0 2px; opacity: 0.72; }',
      '.pfl-consent-dismiss:hover { opacity: 1; }',
      '.pfl-consent-legacy-note { margin: 6px 0 0; font-size: 11.5px; color: #7A5410; background: #FFF8DF; border: 1px solid rgba(32,32,32,0.18); border-radius: 6px; padding: 6px 8px; }'
    ].join('\n');

    var styleEl = document.createElement('style');
    styleEl.id = 'pfl-consent-styles';
    styleEl.textContent = css;
    (document.head || document.documentElement).appendChild(styleEl);
  }

  function hideBanner() {
    if (typeof document === 'undefined') return;
    var el = document.getElementById('pflConsentBanner');
    if (el) el.style.display = 'none';
  }

  function hideRenewalBanner() {
    if (typeof document === 'undefined') return;
    var el = document.getElementById('pflOpenAIRenewalBanner');
    if (el) el.style.display = 'none';
  }

  function closeSettings() {
    if (typeof document === 'undefined') return;
    var wrap = document.getElementById('pflConsentModalWrap');
    if (wrap) wrap.classList.remove('open');
  }

  function openSettings() {
    if (typeof document === 'undefined') return;
    mountUI();
    var wrap = document.getElementById('pflConsentModalWrap');
    var analyticsBox = document.getElementById('pflConsentAnalytics');
    var marketingBox = document.getElementById('pflConsentMarketing');
    var legacyNote = document.getElementById('pflLegacyOpenAINote');
    if (analyticsBox) analyticsBox.checked = hasAnalyticsConsent();
    if (marketingBox) marketingBox.checked = hasMarketingConsent();
    if (legacyNote) {
      var showLegacyNote = hasMarketingConsent() && !hasOpenAIConsent();
      legacyNote.style.display = showLegacyNote ? 'block' : 'none';
    }
    if (wrap) wrap.classList.add('open');
  }

  function mountUI() {
    if (typeof document === 'undefined' || !document.body || uiMounted) return;
    uiMounted = true;
    injectStyles();

    // 1. Floating non-obstructive consent banner for NEW visitors (shown only when unset)
    var banner = document.createElement('aside');
    banner.id = 'pflConsentBanner';
    banner.className = 'pfl-consent-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'การตั้งค่าคุกกี้และความเป็นส่วนตัว');
    banner.style.display = currentState.status === 'unset' ? 'block' : 'none';
    banner.innerHTML = [
      '<p class="pfl-consent-title">Your privacy matters.</p>',
      '<p class="pfl-consent-desc">เราใช้คุกกี้ที่จำเป็นเพื่อให้เว็บไซต์ทำงานได้ปกติ และเมื่อคุณอนุญาต เราจะใช้คุกกี้เพื่อวิเคราะห์การใช้งานและวัดผลโฆษณาร่วมกับ Meta และ OpenAI</p>',
      '<div class="pfl-consent-actions">',
      '  <button type="button" class="pfl-consent-btn pfl-consent-btn-accept" id="pflBannerAccept">ยอมรับทั้งหมด</button>',
      '  <button type="button" class="pfl-consent-btn pfl-consent-btn-reject" id="pflBannerReject">ใช้เฉพาะคุกกี้ที่จำเป็น</button>',
      '</div>',
      '<div class="pfl-consent-links">',
      '  <a class="pfl-consent-link" href="privacy.html">นโยบายความเป็นส่วนตัว</a>',
      '  <button type="button" class="pfl-consent-link" id="pflBannerSettings">ตั้งค่าคุกกี้</button>',
      '</div>'
    ].join('');
    document.body.appendChild(banner);

    // 1B. One-time renewal banner for RETURNING legacy Meta-only v1 visitors
    var renewalBanner = document.createElement('aside');
    renewalBanner.id = 'pflOpenAIRenewalBanner';
    renewalBanner.className = 'pfl-consent-banner';
    renewalBanner.setAttribute('role', 'region');
    renewalBanner.setAttribute('aria-label', 'อัปเดตประกาศคุกกี้สำหรับ OpenAI Ads');
    renewalBanner.style.display = needsOpenAIRenewal(currentState) ? 'block' : 'none';
    renewalBanner.innerHTML = [
      '<div class="pfl-consent-banner-head">',
      '  <p class="pfl-consent-title">อัปเดตประกาศคุกกี้ (OpenAI Ads)</p>',
      '  <button type="button" class="pfl-consent-dismiss" id="pflRenewalDismiss" aria-label="ปิดประกาศโดยไม่เปิด OpenAI">&times;</button>',
      '</div>',
      '<p class="pfl-consent-desc">เราได้เพิ่มการวัดผลโฆษณาผ่าน OpenAI เพิ่มเติมจาก Meta คุณสามารถเลือกอนุญาต OpenAI เพิ่มเติม หรือคงการตั้งค่าเดิมไว้ได้ (หากปิดหรือปฏิเสธ ระบบจะยังคงปิด OpenAI ไว้)</p>',
      '<div class="pfl-consent-actions">',
      '  <button type="button" class="pfl-consent-btn pfl-consent-btn-accept" id="pflRenewalAccept">อนุญาต OpenAI เพิ่มเติม</button>',
      '  <button type="button" class="pfl-consent-btn pfl-consent-btn-reject" id="pflRenewalDecline">คงค่าเดิม (ไม่เปิด OpenAI)</button>',
      '</div>',
      '<div class="pfl-consent-links">',
      '  <a class="pfl-consent-link" href="privacy.html">นโยบายความเป็นส่วนตัว</a>',
      '  <button type="button" class="pfl-consent-link" id="pflRenewalSettings">ตั้งค่าคุกกี้</button>',
      '</div>'
    ].join('');
    document.body.appendChild(renewalBanner);

    // 2. Compact cookie preferences dialog (no preselected optional toggles)
    var modalWrap = document.createElement('div');
    modalWrap.id = 'pflConsentModalWrap';
    modalWrap.className = 'pfl-consent-modal-wrap';
    modalWrap.setAttribute('role', 'dialog');
    modalWrap.setAttribute('aria-modal', 'true');
    modalWrap.setAttribute('aria-labelledby', 'pflConsentModalTitle');
    modalWrap.innerHTML = [
      '<div class="pfl-consent-modal">',
      '  <div class="pfl-consent-modal-head">',
      '    <h2 id="pflConsentModalTitle" class="pfl-consent-title" style="margin:0;">ตั้งค่าคุกกี้และความเป็นส่วนตัว</h2>',
      '    <button type="button" class="pfl-consent-close" id="pflModalClose" aria-label="ปิดหน้าต่าง">&times;</button>',
      '  </div>',
      '  <p class="pfl-consent-desc" style="margin-bottom:12px;">คุณสามารถเลือกเปิดหรือปิดคุกกี้ที่ไม่จำเป็นได้ทุกเมื่อ โดยไม่กระทบต่อการชำระเงินหรือการจัดส่งสินค้าทางอีเมล</p>',
      '  <div class="pfl-consent-row">',
      '    <div class="pfl-consent-row-top">',
      '      <span class="pfl-consent-row-title">คุกกี้ที่จำเป็น (Essential)</span>',
      '      <span class="pfl-consent-badge">เปิดใช้งานเสมอ</span>',
      '    </div>',
      '    <p class="pfl-consent-row-desc">จำเป็นต่อการทำงานพื้นฐานของเว็บไซต์ การบันทึกตัวเลือกความเป็นส่วนตัว และขั้นตอนการชำระเงินผ่าน Stripe</p>',
      '  </div>',
      '  <div class="pfl-consent-row">',
      '    <div class="pfl-consent-row-top">',
      '      <label class="pfl-consent-row-title" for="pflConsentAnalytics">คุกกี้เพื่อการวิเคราะห์ (Analytics — GA4)</label>',
      '      <input type="checkbox" id="pflConsentAnalytics" class="pfl-consent-switch">',
      '    </div>',
      '    <p class="pfl-consent-row-desc">ช่วยให้เราเข้าใจการใช้งานเว็บไซต์ในภาพรวมผ่าน Google Analytics 4 เพื่อปรับปรุงเนื้อหาและประสบการณ์ใช้งาน</p>',
      '  </div>',
      '  <div class="pfl-consent-row">',
      '    <div class="pfl-consent-row-top">',
      '      <label class="pfl-consent-row-title" for="pflConsentMarketing">คุกกี้เพื่อการตลาดและวัดผลโฆษณา (Meta และ OpenAI)</label>',
      '      <input type="checkbox" id="pflConsentMarketing" class="pfl-consent-switch">',
      '    </div>',
      '    <p class="pfl-consent-row-desc">ช่วยให้เราวัดผลประสิทธิภาพโฆษณาและอาจมีการแบ่งปันข้อมูลกิจกรรมบนเว็บไซต์ที่เกี่ยวข้องกับแพลตฟอร์มโฆษณา ได้แก่ Meta Pixel, OpenAI Ads Pixel, ตัวระบุโฆษณา (_fbp/_fbc/__oppref) และ Meta Conversions API รวมถึงอีเมลในรูปแบบแฮชแบบทางเดียว (SHA-256) ไปยัง Meta</p>',
      '    <p class="pfl-consent-legacy-note" id="pflLegacyOpenAINote" style="display:none;">สถานะปัจจุบันของคุณเปิดใช้งานเฉพาะ Meta ตามความยินยอมเดิม (OpenAI ยังปิดอยู่) หากกดบันทึกโดยเปิดช่องนี้ไว้ จะถือว่าคุณอนุญาตทั้ง Meta และ OpenAI</p>',
      '  </div>',
      '  <div class="pfl-consent-modal-actions">',
      '    <button type="button" class="pfl-consent-btn pfl-consent-btn-accept" id="pflModalAccept">ยอมรับทั้งหมด</button>',
      '    <button type="button" class="pfl-consent-btn pfl-consent-btn-reject" id="pflModalReject">ใช้เฉพาะคุกกี้ที่จำเป็น</button>',
      '    <button type="button" class="pfl-consent-btn pfl-consent-btn-save" id="pflModalSave">บันทึกการตั้งค่า</button>',
      '  </div>',
      '  <div class="pfl-consent-links" style="margin-top:10px;">',
      '    <a class="pfl-consent-link" href="privacy.html">อ่านนโยบายความเป็นส่วนตัวและคุกกี้</a>',
      '  </div>',
      '</div>'
    ].join('');
    document.body.appendChild(modalWrap);

    document.getElementById('pflBannerAccept').addEventListener('click', function () {
      setConsent({ analytics: true, marketing: true, openaiNoticeAccepted: true, openaiNoticeStatus: 'accepted' });
    });
    document.getElementById('pflBannerReject').addEventListener('click', function () {
      setConsent({ analytics: false, marketing: false, openaiNoticeAccepted: false, openaiNoticeStatus: 'declined' });
    });
    document.getElementById('pflBannerSettings').addEventListener('click', openSettings);

    document.getElementById('pflRenewalAccept').addEventListener('click', acceptOpenAIRenewal);
    document.getElementById('pflRenewalDecline').addEventListener('click', declineOpenAIRenewal);
    document.getElementById('pflRenewalDismiss').addEventListener('click', declineOpenAIRenewal);
    document.getElementById('pflRenewalSettings').addEventListener('click', openSettings);

    document.getElementById('pflModalClose').addEventListener('click', closeSettings);
    modalWrap.addEventListener('click', function (e) {
      if (e.target === modalWrap) closeSettings();
    });
    document.getElementById('pflModalAccept').addEventListener('click', function () {
      setConsent({ analytics: true, marketing: true, openaiNoticeAccepted: true, openaiNoticeStatus: 'accepted' });
    });
    document.getElementById('pflModalReject').addEventListener('click', function () {
      setConsent({ analytics: false, marketing: false, openaiNoticeAccepted: false, openaiNoticeStatus: 'declined' });
    });
    document.getElementById('pflModalSave').addEventListener('click', function () {
      var analyticsBox = document.getElementById('pflConsentAnalytics');
      var marketingBox = document.getElementById('pflConsentMarketing');
      var marketingChecked = Boolean(marketingBox && marketingBox.checked);
      setConsent({
        analytics: Boolean(analyticsBox && analyticsBox.checked),
        marketing: marketingChecked,
        openaiNoticeAccepted: marketingChecked,
        openaiNoticeStatus: marketingChecked ? 'accepted' : 'declined'
      });
    });
  }

  // Apply persisted consent immediately (synchronously in <head> before optional tracking runs)
  applyState(currentState, false);

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountUI);
    } else {
      mountUI();
    }
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    POLICY_VERSION: POLICY_VERSION,
    POLICY_DATE: POLICY_DATE,
    OPENAI_NOTICE_VERSION: OPENAI_NOTICE_VERSION,
    getState: function () { return readState(); },
    hasMarketingConsent: hasMarketingConsent,
    hasOpenAIConsent: hasOpenAIConsent,
    hasAnalyticsConsent: hasAnalyticsConsent,
    needsOpenAIRenewal: needsOpenAIRenewal,
    acceptAll: function () {
      return setConsent({ analytics: true, marketing: true, openaiNoticeAccepted: true, openaiNoticeStatus: 'accepted' });
    },
    rejectOptional: function () {
      return setConsent({ analytics: false, marketing: false, openaiNoticeAccepted: false, openaiNoticeStatus: 'declined' });
    },
    acceptOpenAIRenewal: acceptOpenAIRenewal,
    declineOpenAIRenewal: declineOpenAIRenewal,
    savePreferences: setConsent,
    openSettings: openSettings,
    closeSettings: closeSettings,
    onChange: function (fn) {
      if (typeof fn === 'function') listeners.push(fn);
    }
  };
});
