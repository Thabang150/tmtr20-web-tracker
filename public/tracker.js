(function () {
  'use strict';

  const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const CTA_KEYWORDS = [
    'get started',
    'book now',
    'request quote',
    'contact us',
    'view properties',
    'learn more',
    'apply now',
    'enquire now',
    'schedule',
    'sign up',
    'start free',
    'talk to us',
    'get a quote',
  ];
  const SCROLL_THRESHOLDS = [25, 50, 75, 90, 100];
  const ENGAGEMENT_HEARTBEAT_MS = 15 * 1000;
  const RAGE_CLICK_WINDOW_MS = 1000;
  const RAGE_CLICK_COOLDOWN_MS = 3000;
  const DISCOVERY_BATCH_SIZE = 50;
  const DISCOVERY_SCAN_DELAY_MS = 1200;
  const DISCOVERY_MAX_PENDING = 200;
  const RESOURCE_PATH_PATTERN = /\.(?:avif|bmp|css|csv|docx?|eot|gif|ico|jpe?g|js|json|m4a|m4v|mp3|mp4|ogg|otf|pdf|png|pptx?|rar|svg|tiff?|txt|wav|webm|woff2?|xlsx?|xml|zip)(?:[?#]|$)/i;

  const scriptElement = document.currentScript || Array.from(document.querySelectorAll('script[data-site-id]')).at(-1);
  if (!scriptElement) {
    return;
  }

  const siteId = (scriptElement.getAttribute('data-site-id') || '').trim();
  const scriptOrigin = scriptElement.src ? new URL(scriptElement.src, document.baseURI).origin : window.location.origin;
  const configuredApiUrl = '__TMTR20_TRACKING_API_URL__';
  const apiUrl = scriptElement.getAttribute('data-api-url') || window.TMTR20_TRACKING_API_URL || (configuredApiUrl === '__TMTR20_TRACKING_API_URL__' ? new URL('/api/track', scriptOrigin).toString() : configuredApiUrl);
  const debugMode = new URLSearchParams(window.location.search).get('tmtr20_debug') === 'true' || Boolean(window.TMTR20_TRACKING_DEBUG);

  function log(...args) {
    if (debugMode) {
      console.log('[TMTR20]', ...args);
    }
  }

  function generateId(prefix) {
    const value = typeof crypto !== 'undefined' && crypto.getRandomValues
      ? crypto.getRandomValues(new Uint32Array(2)).reduce((sum, current) => sum + current, 0).toString(16)
      : Math.random().toString(16).slice(2);
    return `${prefix}_${value}`;
  }

  function readStorage(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (_error) {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (_error) {
      // Ignore storage restrictions to keep tracking silent.
    }
  }

  function getVisitorId() {
    let visitorId = readStorage('tmtr20_visitor_id');
    if (!visitorId) {
      visitorId = generateId('visitor');
      writeStorage('tmtr20_visitor_id', visitorId);
    }
    return visitorId;
  }

  function getSessionState() {
    try {
      const raw = window.sessionStorage.getItem('tmtr20_session');
      if (!raw) {
        return null;
      }
      const state = JSON.parse(raw);
      if (!state || typeof state !== 'object') {
        return null;
      }
      return state;
    } catch (_error) {
      return null;
    }
  }

  function setSessionState(state) {
    try {
      window.sessionStorage.setItem('tmtr20_session', JSON.stringify(state));
    } catch (_error) {
      // Ignore storage restrictions.
    }
  }

  function getOrCreateSession() {
    const now = Date.now();
    const existing = getSessionState();

    if (existing && existing.sessionId && existing.startedAt) {
      const elapsed = now - Number(existing.startedAt);
      if (elapsed <= DEFAULT_SESSION_TIMEOUT_MS) {
        return existing;
      }
    }

    const state = {
      sessionId: generateId('session'),
      startedAt: now,
      hasSentStart: false,
    };

    setSessionState(state);
    return state;
  }

  function getDeviceType() {
    const userAgent = navigator.userAgent || '';
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent);
    const isTablet = /(iPad|Tablet|Silk)/i.test(userAgent);

    if (isMobile && !isTablet) {
      return 'mobile';
    }
    if (isTablet) {
      return 'tablet';
    }
    return 'desktop';
  }

  function getBrowserName() {
    const userAgent = navigator.userAgent || '';
    if (/Edg|EdgA|EdgiOS/i.test(userAgent)) {
      return 'Edge';
    }
    if (/OPR|Opera/i.test(userAgent)) {
      return 'Opera';
    }
    if (/Firefox/i.test(userAgent)) {
      return 'Firefox';
    }
    if (/Chrome|CriOS/i.test(userAgent)) {
      return 'Chrome';
    }
    if (/Safari/i.test(userAgent)) {
      return 'Safari';
    }
    return 'Unknown';
  }

  function getOperatingSystem() {
    const userAgent = navigator.userAgent || '';
    if (/Windows/i.test(userAgent)) return 'Windows';
    if (/iPhone|iPad|iPod/i.test(userAgent)) return 'iOS';
    if (/Android/i.test(userAgent)) return 'Android';
    if (/Mac OS X|Macintosh/i.test(userAgent)) return 'macOS';
    if (/Linux/i.test(userAgent)) return 'Linux';
    return 'Other';
  }

  function getLanguage() {
    return (navigator.language || '').trim() || undefined;
  }

  function getTimezone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch (_error) {
      return undefined;
    }
  }

  function getSizeCategory(width) {
    if (width < 480) return 'small';
    if (width < 1024) return 'medium';
    return 'large';
  }

  function getViewportCategory() {
    return getSizeCategory(window.innerWidth || 0);
  }

  function getScreenCategory() {
    return getSizeCategory(window.screen?.width || 0);
  }

  function getReferrer() {
    return document.referrer || '';
  }

  function getUtmData() {
    const params = new URLSearchParams(window.location.search);
    return {
      utmSource: params.get('utm_source') || undefined,
      utmMedium: params.get('utm_medium') || undefined,
      utmCampaign: params.get('utm_campaign') || undefined,
      utmContent: params.get('utm_content') || undefined,
      utmTerm: params.get('utm_term') || undefined,
    };
  }

  function buildPayload(eventName, extra = {}) {
    const session = getOrCreateSession();
    const payload = {
      eventId: generateId('event'),
      trackingId: siteId,
      visitorId: getVisitorId(),
      sessionId: session.sessionId,
      eventName,
      pageUrl: window.location.href,
      pagePath: window.location.pathname + window.location.search,
      referrer: getReferrer(),
      device: getDeviceType(),
      browser: getBrowserName(),
      os: getOperatingSystem(),
      language: getLanguage(),
      timezone: getTimezone(),
      viewportCategory: getViewportCategory(),
      screenCategory: getScreenCategory(),
      timestamp: new Date().toISOString(),
      ...getUtmData(),
      ...extra,
    };

    return payload;
  }

  function serializePayload(payload) {
    return JSON.stringify(payload);
  }

  function sendEvent(payload) {
    if (!siteId) {
      log('No tracking ID configured; skipping event.', payload.eventName);
      return;
    }

    const body = serializePayload(payload);

    try {
      if (navigator.sendBeacon && navigator.sendBeacon(apiUrl, new Blob([body], { type: 'application/json' }))) {
        log('Event sent via sendBeacon', payload.eventName);
        return;
      }
    } catch (_error) {
      // Fall back to fetch below.
    }

    fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body,
      keepalive: true,
      mode: 'cors',
      credentials: 'omit',
    }).catch(() => {
      log('Tracking request failed silently.', payload.eventName);
    });
  }

  function track(eventName, extra = {}) {
    const payload = buildPayload(eventName, extra);
    sendEvent(payload);
    return payload;
  }

  function ensureSessionStarted() {
    const session = getOrCreateSession();
    if (!session.hasSentStart) {
      track('session_start', {
        pageUrl: window.location.href,
        pagePath: window.location.pathname + window.location.search,
      });
      session.hasSentStart = true;
      setSessionState(session);
    }
  }

  let lastTrackedPage = '';

  let previousPagePath;
  let scrollFrame = 0;
  let trackedScrollThresholds = new Set();
  let discoveryScheduled = false;
  let discoverySeenUrls = new Set();
  let discoveryPendingUrls = [];
  let discoveryObserver;
  let activeSince = document.visibilityState === 'hidden' ? null : Date.now();
  let engagementTimer;
  const startedForms = new Map();
  const rageClicks = new WeakMap();

  function trackPageView(force = false, navigationType = 'initial') {
    const nextPage = window.location.href;
    if (!force && nextPage === lastTrackedPage) {
      return;
    }

    const oldPagePath = lastTrackedPage ? new URL(lastTrackedPage).pathname : previousPagePath;
    lastTrackedPage = nextPage;
    track('page_view', {
      pageUrl: nextPage,
      pagePath: window.location.pathname + window.location.search,
      referrer: getReferrer(),
      metadata: {
        navigationType,
        ...(oldPagePath ? { previousPagePath: oldPagePath } : {}),
      },
    });
    previousPagePath = window.location.pathname;
    resetPageBehavior();
    initializePageDiscovery();
    observeDynamicDiscoveryLinks();
  }

  function resetPageBehavior() {
    trackedScrollThresholds = new Set();
  }

  function getPageDiscoveryMetadata() {
    const canonicalElement = document.querySelector('link[rel="canonical"]');
    const descriptionElement = document.querySelector('meta[name="description"], meta[property="og:description"]');
    const h1Element = document.querySelector('h1');
    let canonicalUrl;
    try {
      canonicalUrl = canonicalElement?.href ? new URL(canonicalElement.href, document.baseURI).toString() : undefined;
    } catch (_error) {
      canonicalUrl = undefined;
    }
    return {
      sourceUrl: window.location.href,
      sourcePath: window.location.pathname + window.location.search,
      sourceTitle: document.title ? document.title.trim().slice(0, 500) : undefined,
      sourceCanonicalUrl: canonicalUrl?.slice(0, 2048),
      sourceDescription: descriptionElement?.getAttribute('content')?.trim().slice(0, 1000) || undefined,
      sourceH1: h1Element?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 500) || undefined,
    };
  }

  function queuePageDiscovery(page) {
    if (discoverySeenUrls.has(page)) return;
    discoverySeenUrls.add(page);
    discoveryPendingUrls.push(page);
  }

  function getInternalLinkUrl(link) {
    if (!(link instanceof HTMLAnchorElement)) return null;
    const href = link.getAttribute('href');
    if (!href || href.trim().startsWith('#')) return null;
    if (link.hasAttribute('download')) return null;
    try {
      const url = new URL(href, document.baseURI);
      if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== window.location.hostname) return null;
      if (url.port !== window.location.port) return null;
      if (url.hash) url.hash = '';
      if (RESOURCE_PATH_PATTERN.test(url.pathname + url.search)) return null;
      return url.toString();
    } catch (_error) {
      return null;
    }
  }

  function scanDiscoveryRoots(roots) {
    const list = Array.from(roots).slice(0, 500);
    for (const root of list) {
      if (!(root instanceof Element)) continue;
      const links = root.matches('a[href]')
        ? [root, ...root.querySelectorAll('a[href]')]
        : root.querySelectorAll('a[href]');
      for (const link of links) {
        const url = getInternalLinkUrl(link);
        if (url) queuePageDiscovery(url);
        if (discoveryPendingUrls.length >= DISCOVERY_MAX_PENDING) break;
      }
      if (discoveryPendingUrls.length >= DISCOVERY_MAX_PENDING) break;
    }
  }

  function schedulePageDiscovery() {
    if (discoveryScheduled) return;
    discoveryScheduled = true;
    setTimeout(() => {
      discoveryScheduled = false;
      submitPageDiscoveryBatch();
    }, DISCOVERY_SCAN_DELAY_MS);
  }

  function submitPageDiscoveryBatch() {
    if (discoveryPendingUrls.length === 0) return;
    const pages = discoveryPendingUrls.splice(0, DISCOVERY_BATCH_SIZE);
    const metadata = getPageDiscoveryMetadata();
    track('page_discovery', {
      pageUrl: window.location.href,
      pagePath: window.location.pathname + window.location.search,
      metadata: {
        ...metadata,
        pages: pages.map((url) => ({ url })),
      },
    });
    if (discoveryPendingUrls.length > 0) schedulePageDiscovery();
  }

  function initializePageDiscovery() {
    discoverySeenUrls = new Set();
    discoveryPendingUrls = [];
    scanDiscoveryRoots([document.documentElement]);
    schedulePageDiscovery();
  }

  function observeDynamicDiscoveryLinks() {
    if (discoveryObserver) discoveryObserver.disconnect();
    discoveryObserver = new MutationObserver((mutations) => {
      const roots = [];
      for (const mutation of mutations) {
        if (mutation.type !== 'childList') continue;
        for (const node of mutation.addedNodes) {
          if (node instanceof Element) roots.push(node);
          if (roots.length >= 25) break;
        }
        if (roots.length >= 25) break;
      }
      if (roots.length === 0) return;
      scanDiscoveryRoots(roots);
      schedulePageDiscovery();
    });
    discoveryObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  function getScrollPercent() {
    const documentHeight = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
    const scrollableHeight = documentHeight - window.innerHeight;
    if (scrollableHeight <= 0) return 100;
    return Math.min(100, Math.round(((window.scrollY || window.pageYOffset || 0) / scrollableHeight) * 100));
  }

  function handleScroll() {
    if (scrollFrame) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      const percent = getScrollPercent();
      for (const threshold of SCROLL_THRESHOLDS) {
        if (percent >= threshold && !trackedScrollThresholds.has(threshold)) {
          trackedScrollThresholds.add(threshold);
          track('scroll_depth', { metadata: { depthPercent: threshold } });
        }
      }
    });
  }

  function flushEngagement(reason) {
    if (activeSince === null) return;
    const intervalMs = Math.min(Math.max(Date.now() - activeSince, 0), ENGAGEMENT_HEARTBEAT_MS * 2);
    activeSince = Date.now();
    if (intervalMs < 1000) return;
    track('engagement_time', { metadata: { activeMs: intervalMs, intervalMs, reason } });
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      flushEngagement('hidden');
      handleFormAbandonment();
      return;
    }
    activeSince = Date.now();
  }

  function handlePageHide() {
    flushEngagement('pagehide');
    handleFormAbandonment();
  }

  function getFormId(form) {
    return (form.getAttribute('data-tmtr20-id') || form.id || form.getAttribute('name') || 'form').slice(0, 100);
  }

  function handleFormStart(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const form = target.closest('form');
    if (!form || startedForms.has(form)) return;
    const formId = getFormId(form);
    startedForms.set(form, { formId, submitted: false });
    track('form_start', { metadata: { formId } });
  }

  function handleFormAbandonment() {
    for (const state of startedForms.values()) {
      if (!state.submitted && !state.abandoned) {
        state.abandoned = true;
        track('form_abandonment', { metadata: { formId: state.formId } });
      }
    }
  }

  function getSafeOutboundDestination(href) {
    try {
      const destination = new URL(href, window.location.href);
      if (!['http:', 'https:'].includes(destination.protocol) || destination.origin === window.location.origin) return null;
      return {
        destinationOrigin: destination.origin,
        destinationPath: destination.pathname,
        linkType: destination.protocol.slice(0, -1),
      };
    } catch (_error) {
      return null;
    }
  }

  function getClickTargetId(element) {
    return (element.getAttribute('data-tmtr20-id') || element.id || element.tagName.toLowerCase()).slice(0, 100);
  }

  function toBasisPoints(value, maximum) {
    if (!maximum || !Number.isFinite(value)) return 0;
    return Math.min(10000, Math.max(0, Math.round((value / maximum) * 10000)));
  }

  function getHeatmapMetadata(event, target) {
    const documentHeight = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
    const viewportWidth = window.innerWidth || 0;
    const viewportHeight = window.innerHeight || 0;
    return {
      x: toBasisPoints((event.clientX || 0) + (window.scrollX || 0), Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || viewportWidth)),
      y: toBasisPoints((event.clientY || 0) + (window.scrollY || 0), documentHeight),
      viewportX: toBasisPoints(event.clientX || 0, viewportWidth),
      viewportY: toBasisPoints(event.clientY || 0, viewportHeight),
      scrollPercent: getScrollPercent(),
      targetTag: target.tagName.toLowerCase(),
      ...(target.getAttribute('data-tmtr20-id') ? { targetId: target.getAttribute('data-tmtr20-id').slice(0, 100) } : {}),
    };
  }

  function handleBehaviorClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    if (!target.closest('input, textarea, select, option, [contenteditable="true"], [data-tmtr20-no-track]')) {
      track('click', { metadata: getHeatmapMetadata(event, target) });
    }

    const now = Date.now();
    const clickState = rageClicks.get(target) || { times: [], cooldownUntil: 0 };
    clickState.times = clickState.times.filter((time) => now - time <= RAGE_CLICK_WINDOW_MS);
    clickState.times.push(now);
    if (clickState.times.length >= 3 && now >= clickState.cooldownUntil) {
      clickState.cooldownUntil = now + RAGE_CLICK_COOLDOWN_MS;
      track('rage_click', { metadata: { targetId: getClickTargetId(target), targetTag: target.tagName.toLowerCase(), clickCount: clickState.times.length } });
    }
    rageClicks.set(target, clickState);

    if (target.closest('a, button, input, select, textarea, [role="button"], [contenteditable="true"]')) return;
    const activeElement = document.activeElement;
    window.setTimeout(() => {
      if (!event.defaultPrevented && document.activeElement === activeElement) {
        track('dead_click', { metadata: { targetId: getClickTargetId(target), targetTag: target.tagName.toLowerCase() } });
      }
    }, 700);
  }

  function normalizeText(value) {
    return (value || '').replace(/\s+/g, ' ').trim();
  }

  function getElementText(element) {
    if (!element) {
      return '';
    }

    const label = element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('data-label');
    if (label) {
      return normalizeText(label);
    }

    return normalizeText(element.textContent || '');
  }

  function isCtaElement(element) {
    const text = normalizeText(getElementText(element)).toLowerCase();
    if (!text) {
      return false;
    }

    if (element.matches('button, [role="button"], input[type="submit"], input[type="button"], a')) {
      if (CTA_KEYWORDS.some((keyword) => text.includes(keyword))) {
        return true;
      }

      const negativeMatches = /close|cancel|back|next|previous|menu|search|submit/i;
      if (!negativeMatches.test(text) && text.length <= 80) {
        return true;
      }
    }

    return false;
  }

  function handleOutboundLink(event) {
    const link = event.target.closest('a');
    if (!link) {
      return;
    }

    const href = (link.getAttribute('href') || '').trim();
    if (!href) {
      return;
    }

    if (/^https?:\/\/(?:wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com)|^whatsapp:|^https?:\/\/.*\bwa\.me\b/i.test(href)) {
      event.preventDefault();
      track('whatsapp_click', {
        pageUrl: window.location.href,
        pagePath: window.location.pathname + window.location.search,
        metadata: {
          destination: href,
        },
      });
      window.setTimeout(() => {
        window.location.href = href;
      }, 120);
      return;
    }

    if (/^tel:/i.test(href)) {
      event.preventDefault();
      track('phone_click', {
        pageUrl: window.location.href,
        pagePath: window.location.pathname + window.location.search,
        metadata: {
          destination: href,
        },
      });
      window.setTimeout(() => {
        window.location.href = href;
      }, 120);
      return;
    }

    if (/^mailto:/i.test(href)) {
      event.preventDefault();
      track('email_click', {
        pageUrl: window.location.href,
        pagePath: window.location.pathname + window.location.search,
        metadata: {
          destination: href,
        },
      });
      window.setTimeout(() => {
        window.location.href = href;
      }, 120);
    }
  }

  function handleClickableCta(event) {
    const target = event.target.closest('a, button, input[type="submit"], [role="button"]');
    if (!target || !isCtaElement(target)) {
      return;
    }

    const outboundDestination = getSafeOutboundDestination(href);
    if (outboundDestination) {
      track('outbound_click', { metadata: outboundDestination });
    }

    const label = normalizeText(getElementText(target));
    const href = (target.getAttribute('href') || '').trim();
    track('cta_click', {
      pageUrl: window.location.href,
      pagePath: window.location.pathname + window.location.search,
      metadata: {
        ctaText: label.slice(0, 120),
        targetUrl: (target.getAttribute('href') || '').trim(),
      },
    });
  }

  function handleFormSubmit(event) {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) {
      return;
    }

    const formState = startedForms.get(form);
    if (formState) formState.submitted = true;
    const formName = getFormId(form);
    track('form_submission', {
      pageUrl: window.location.href,
      pagePath: window.location.pathname + window.location.search,
      metadata: {
        formId: formName,
        formAction: form.getAttribute('action') || '',
      },
    });
  }

  function initialize() {
    if (!siteId) {
      log('TMTR20 tracking script is missing data-site-id.');
      return;
    }

    log('TMTR20 analytics initialized', { siteId, apiUrl });

    ensureSessionStarted();
    trackPageView(true);

    document.addEventListener('click', handleOutboundLink, true);
    document.addEventListener('click', handleClickableCta, true);
    document.addEventListener('click', handleBehaviorClick, true);
    document.addEventListener('focusin', handleFormStart, true);
    document.addEventListener('input', handleFormStart, true);
    document.addEventListener('submit', handleFormSubmit, true);
    window.addEventListener('scroll', handleScroll, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    engagementTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') flushEngagement('heartbeat');
    }, ENGAGEMENT_HEARTBEAT_MS);

    const pushState = window.history.pushState;
    window.history.pushState = function (...args) {
      flushEngagement('navigation');
      const result = pushState.apply(this, args);
      setTimeout(() => {
        ensureSessionStarted();
        trackPageView(true, 'pushState');
      }, 0);
      return result;
    };

    const replaceState = window.history.replaceState;
    window.history.replaceState = function (...args) {
      flushEngagement('navigation');
      const result = replaceState.apply(this, args);
      setTimeout(() => {
        ensureSessionStarted();
        trackPageView(true, 'replaceState');
      }, 0);
      return result;
    };

    window.addEventListener('popstate', () => {
      flushEngagement('navigation');
      ensureSessionStarted();
      trackPageView(true, 'popstate');
    });
  }

  initialize();
})();
