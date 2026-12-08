import { useState } from 'react';
import { AlertTriangle, Copy, Check, ExternalLink } from 'lucide-react';
import { getExternalBrowserUrl } from '../utils/paymentSession';

/**
 * Shared mobile in-app WebView warning with Copy Link & Android Chrome launcher
 * so users leave Instagram/WhatsApp/Facebook WebViews before entering bank 3-D Secure.
 */
const InAppBrowserWarning = ({ inAppInfo, compact = false }) => {
  const [copied, setCopied] = useState(false);

  if (!inAppInfo?.isInApp) return null;

  const currentUrl = typeof window !== 'undefined' ? window.location.href : '';
  const chromeIntentUrl = getExternalBrowserUrl(currentUrl, inAppInfo.isAndroid);

  const handleCopyLink = async () => {
    if (!currentUrl) return;
    try {
      await navigator.clipboard.writeText(currentUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard API may be blocked in restricted WebViews
    }
  };

  return (
    <div
      className={`${compact ? 'p-3 rounded-xl text-xs space-y-2' : 'p-4 rounded-2xl text-xs sm:text-sm space-y-2.5'} bg-amber-50 border border-amber-200 text-amber-900`}
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle className={`${compact ? 'w-4 h-4' : 'w-5 h-5'} text-amber-600 shrink-0 mt-0.5`} />
        <div>
          <strong>Opened inside {inAppInfo.appName}?</strong> Bank 3-D Secure pages can freeze inside embedded in-app browsers. For reliable card verification, open this page in Safari or Chrome before paying.
        </div>
      </div>

      {currentUrl && (
        <div className="flex flex-wrap items-center gap-2 pl-7">
          {chromeIntentUrl && (
            <a
              href={chromeIntentUrl}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open in Chrome</span>
            </a>
          )}
          <button
            type="button"
            onClick={handleCopyLink}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold text-xs hover:bg-amber-100 transition-colors cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Link Copied' : 'Copy Payment Link'}</span>
          </button>
        </div>
      )}
    </div>
  );
};

export default InAppBrowserWarning;
