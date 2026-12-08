const PENDING_SESSION_KEY = 'ase_pending_payment_session';
const PENDING_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

export const generateIdempotencyKey = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
};

/**
 * Store a non-authoritative pointer to the customer's initiated checkout session so
 * interrupted 3DS/browser sessions can easily check status instead of double-charging.
 * Never stores card details or authoritative payment status.
 */
export const savePendingPaymentSession = ({
  paymentId,
  orderId,
  amount,
  currency = 'AUD',
  title = '',
  redirectUrl = '',
  idempotencyKey = '',
}) => {
  if (!paymentId && !orderId) return;
  const payload = {
    paymentId: String(paymentId || ''),
    orderId: String(orderId || ''),
    amount: Number(amount) || 0,
    currency: String(currency || 'AUD').toUpperCase(),
    title: String(title || ''),
    redirectUrl: String(redirectUrl || ''),
    idempotencyKey: String(idempotencyKey || ''),
    createdAt: Date.now(),
  };

  try {
    localStorage.setItem(PENDING_SESSION_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota/privacy-mode errors
  }
  try {
    sessionStorage.setItem(PENDING_SESSION_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
};

export const getPendingPaymentSession = () => {
  const readFrom = (storage) => {
    try {
      const raw = storage.getItem(PENDING_SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || (!parsed.paymentId && !parsed.orderId)) return null;
      if (parsed.createdAt && Date.now() - parsed.createdAt > PENDING_SESSION_TTL_MS) {
        storage.removeItem(PENDING_SESSION_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  };

  if (typeof window === 'undefined') return null;
  return readFrom(sessionStorage) || readFrom(localStorage);
};

export const clearPendingPaymentSession = (paymentId = '') => {
  const clearStorage = (storage) => {
    try {
      if (!paymentId) {
        storage.removeItem(PENDING_SESSION_KEY);
        return;
      }
      const raw = storage.getItem(PENDING_SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.paymentId === String(paymentId) || parsed.orderId === String(paymentId)) {
        storage.removeItem(PENDING_SESSION_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  };

  if (typeof window === 'undefined') return;
  clearStorage(sessionStorage);
  clearStorage(localStorage);
};

/**
 * Detect embedded mobile in-app browsers (WhatsApp, Instagram, Facebook, TikTok, LinkedIn,
 * Snapchat, Twitter/X, Android WebView, and generic iOS WKWebView) where third-party
 * 3DS2 ACS challenges (such as secure7.arcot.com) can freeze or drop state.
 */
export const detectInAppBrowser = (uaString) => {
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');

  if (!ua) return { isInApp: false, appName: '', isAndroid: false, isIOS: false };

  const isAndroid = /Android/i.test(ua);
  const isIOS = /iPhone|iPad|iPod/i.test(ua);

  let appName = '';
  if (/WhatsApp/i.test(ua)) appName = 'WhatsApp';
  else if (/Instagram/i.test(ua)) appName = 'Instagram';
  else if (/FBAN|FBAV|FB_IAB/i.test(ua)) appName = 'Facebook';
  else if (/BytedanceWebview|musical_ly|TikTok/i.test(ua)) appName = 'TikTok';
  else if (/LinkedInApp/i.test(ua)) appName = 'LinkedIn';
  else if (/Snapchat/i.test(ua)) appName = 'Snapchat';
  else if (/Twitter/i.test(ua)) appName = 'X (Twitter)';
  else if (/Line\//i.test(ua)) appName = 'LINE';
  else if (/MicroMessenger/i.test(ua)) appName = 'WeChat';
  else if (/; wv\)/i.test(ua)) appName = 'an in-app browser';
  else if (
    isIOS &&
    /AppleWebKit/i.test(ua) &&
    !/Safari\//i.test(ua) &&
    !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua)
  ) {
    appName = 'an iOS in-app browser';
  }

  return {
    isInApp: Boolean(appName),
    appName,
    isAndroid,
    isIOS,
  };
};

/**
 * Build an Android Chrome intent:// URL for leaving embedded WebViews into full Chrome.
 * Returns null for non-HTTPS or non-Android contexts.
 */
export const getExternalBrowserUrl = (pageUrl, isAndroid = false) => {
  if (!isAndroid || !pageUrl) return null;
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol !== 'https:') return null;
    return `intent://${parsed.host}${parsed.pathname}${parsed.search}#Intent;scheme=https;package=com.android.chrome;end`;
  } catch {
    return null;
  }
};

/**
 * Top-level redirect to ANZ Worldline Hosted Checkout (safe for desktop, iOS Safari, and Android Chrome).
 */
export const navigateToHostedCheckout = (redirectUrl) => {
  if (!redirectUrl || typeof window === 'undefined') return;
  window.location.assign(redirectUrl);
};

