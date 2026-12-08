import { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  CheckCircle2, XCircle, AlertTriangle, RefreshCw,
  Home, PhoneCall, Copy, Check, Clock, RotateCcw, Search
} from 'lucide-react';
import api from '../utils/api';
import SEO from '../components/SEO';
import { getPaymentProductName } from '../components/PaymentLogos';
import {
  getPendingPaymentSession,
  clearPendingPaymentSession,
} from '../utils/paymentSession';

// Poll every 3s for first 30s (10 polls), then every 10s for ~90s (9 polls) => ~2 minutes total
const FAST_POLL_COUNT = 10;
const FAST_POLL_INTERVAL_MS = 3000;
const SLOW_POLL_INTERVAL_MS = 10000;
const MAX_AUTO_POLLS = 19;
// Retry initial load up to 3 times (every 3s) for Render cold-start 503 / transient network errors
const MAX_INITIAL_RETRIES = 3;
const INITIAL_RETRY_DELAY_MS = 3000;

const PaymentResult = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const paymentId = searchParams.get('paymentId');
  const hostedCheckoutId = searchParams.get('hostedCheckoutId');
  const queryStatus = searchParams.get('status');

  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [verificationUnavailable, setVerificationUnavailable] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pollCount, setPollCount] = useState(0);
  const [lookupInput, setLookupInput] = useState('');
  const [recentSession, setRecentSession] = useState(() => getPendingPaymentSession());

  const isMountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const paymentRef = useRef(null);
  const initialRetryCountRef = useRef(0);
  const initialRetryTimerRef = useRef(null);

  const idToUse = paymentId || hostedCheckoutId;

  useEffect(() => {
    paymentRef.current = payment;
  }, [payment]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (initialRetryTimerRef.current) {
        clearTimeout(initialRetryTimerRef.current);
      }
    };
  }, []);

  const verifyPayment = useCallback(async ({ background = false } = {}) => {
    if (!idToUse) {
      if (isMountedRef.current) {
        setRecentSession(getPendingPaymentSession());
        setLoading(false);
        setChecking(false);
      }
      return;
    }

    if (inFlightRef.current) return;
    inFlightRef.current = true;

    if (isMountedRef.current) {
      if (background) {
        setChecking(true);
      } else {
        setLoading(true);
      }
      setError('');
    }

    let schedulingRetry = false;
    try {
      const response = await api.get(`/payments/${encodeURIComponent(idToUse)}/status`, {
        params: { hostedCheckoutId, status: queryStatus },
        timeout: 30000,
      });

      if (!isMountedRef.current) return;

      if (response.data && response.data.success && response.data.data) {
        initialRetryCountRef.current = 0;
        const fetched = response.data.data;
        setPayment(fetched);
        setVerificationUnavailable(fetched.verificationState === 'unavailable');
        const resolvedTerminal =
          ['FAILED', 'CANCELLED', 'REFUNDED'].includes(fetched.status) ||
          (fetched.status === 'SUCCESS' && fetched.isCaptured !== false && !['AUTHORIZED', 'CAPTURE_REQUESTED', 'PENDING_AUTHENTICATION', 'UNKNOWN'].includes(fetched.paymentState));
        if (resolvedTerminal) {
          clearPendingPaymentSession(fetched.paymentId || fetched.orderId);
          setRecentSession(null);
        }
        if (fetched.verificationState === 'mismatch') {
          setError(response.data.message || 'Payment verification flagged a discrepancy. Please contact support.');
        }
      } else {
        setError(response.data?.message || 'Could not verify transaction status.');
      }
    } catch (err) {
      console.error('Payment status verification error:', err);
      if (!isMountedRef.current) return;

      const isTransient =
        err.code === 'ECONNABORTED' ||
        !err.response ||
        err.response.status >= 500;

      // Preserve existing payment state on transient/unavailable errors instead of turning into an error screen
      if (paymentRef.current && isTransient) {
        setVerificationUnavailable(true);
      } else if (!paymentRef.current && isTransient && initialRetryCountRef.current < MAX_INITIAL_RETRIES) {
        initialRetryCountRef.current += 1;
        schedulingRetry = true;
        initialRetryTimerRef.current = setTimeout(() => {
          verifyPayment({ background: false });
        }, INITIAL_RETRY_DELAY_MS);
      } else {
        setError(
          err.code === 'ECONNABORTED'
            ? 'Verification timed out while contacting the payment server. Please check status again.'
            : err.response?.data?.message || 'Unable to verify payment status right now. Please try again.'
        );
      }
    } finally {
      inFlightRef.current = false;
      if (isMountedRef.current) {
        if (!schedulingRetry) {
          setLoading(false);
        }
        setChecking(false);
      }
    }
  }, [idToUse, hostedCheckoutId, queryStatus]);

  // Initial verification on mount / query change (no reliance on cookies or localStorage)
  useEffect(() => {
    if (initialRetryTimerRef.current) {
      clearTimeout(initialRetryTimerRef.current);
    }
    initialRetryCountRef.current = 0;
    setPollCount(0);
    setVerificationUnavailable(false);
    verifyPayment({ background: false });
  }, [verifyPayment]);

  const isVerifiedSuccess = Boolean(
    payment &&
    payment.status === 'SUCCESS' &&
    payment.isCaptured !== false &&
    !['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(payment.paymentState)
  );
  const isUnresolvedPayment = Boolean(
    payment &&
    !isVerifiedSuccess &&
    !['CANCELLED', 'FAILED', 'REFUNDED'].includes(payment.status)
  );

  // 2-minute bounded automatic polling while unresolved (PENDING / 3DS / AUTHORIZED / CAPTURE_REQUESTED / UNKNOWN)
  useEffect(() => {
    if (!isUnresolvedPayment) return;
    if (pollCount >= MAX_AUTO_POLLS) return;

    const delayMs = pollCount < FAST_POLL_COUNT ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
    const timer = setTimeout(() => {
      setPollCount((c) => c + 1);
      verifyPayment({ background: true });
    }, delayMs);

    return () => clearTimeout(timer);
  }, [isUnresolvedPayment, pollCount, verifyPayment]);

  // Immediately re-verify when customer returns to tab (e.g. after 3DS2 banking app approval)
  useEffect(() => {
    if (!isUnresolvedPayment) return;
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        verifyPayment({ background: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [isUnresolvedPayment, verifyPayment]);

  const handleLookupSubmit = (e) => {
    e.preventDefault();
    const cleaned = lookupInput.trim();
    if (!cleaned) return;
    navigate(`/payment/result?paymentId=${encodeURIComponent(cleaned)}`);
  };

  const handleManualRefresh = () => {
    if (initialRetryTimerRef.current) {
      clearTimeout(initialRetryTimerRef.current);
    }
    initialRetryCountRef.current = 0;
    setPollCount(0);
    setVerificationUnavailable(false);
    verifyPayment({ background: Boolean(payment) });
  };

  const handleSafeRetry = () => {
    if (payment?.packageDetails?.formType === 'pay-online-invoice') {
      navigate('/pay-online');
      return;
    }
    navigate('/');
  };

  const copyToClipboard = (text) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const formatDate = (dateStr) => {
    if (!dateStr) return 'N/A';
    return new Date(dateStr).toLocaleString('en-AU', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const formatAmount = (val, curr = 'AUD') => {
    if (val === undefined || val === null) return 'N/A';
    return `$${Number(val).toLocaleString('en-AU', { minimumFractionDigits: 2 })} ${curr}`;
  };

  const pollingExhausted = pollCount >= MAX_AUTO_POLLS;

  return (
    <main className="min-h-screen bg-slate-50/50 pt-36 sm:pt-40 lg:pt-44 pb-20 flex items-center justify-center px-4">
      <SEO
        title="Payment Confirmation | Aussie Smart Energy"
        description="Aussie Smart Energy payment confirmation."
        canonical="/payment/result"
        noIndex={true}
      />
      <motion.div
        initial={{ opacity: 0, y: 25 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="w-full max-w-xl bg-white rounded-3xl shadow-xl border border-slate-200/80 overflow-hidden"
      >
        {/* Loading State */}
        {loading && (
          <div className="p-12 text-center space-y-4">
            <RefreshCw className="w-12 h-12 text-[#006ab7] animate-spin mx-auto" />
            <h2 className="text-2xl font-extrabold text-[#003b73]">Verifying Payment Status</h2>
            <p className="text-sm text-slate-500 max-w-sm mx-auto">
              Please wait while our backend securely verifies your transaction status with ANZ Worldline Solutions...
            </p>
          </div>
        )}

        {/* Missing Reference / Transaction Lookup State (e.g. customer closed browser during 3DS) */}
        {!loading && !idToUse && !payment && (
          <div className="p-6 sm:p-8 space-y-6">
            <div className="text-center space-y-2">
              <div className="w-14 h-14 rounded-full bg-blue-50 text-[#006ab7] flex items-center justify-center mx-auto border border-blue-200">
                <Search className="w-7 h-7" />
              </div>
              <h1 className="text-2xl font-extrabold text-[#003b73]">Check Payment Status</h1>
              <p className="text-sm text-slate-500 max-w-md mx-auto">
                Closed your browser or got stuck during bank 3-D Secure verification? Check your existing transaction directly with ANZ Worldline before attempting another payment.
              </p>
            </div>

            {recentSession && (recentSession.paymentId || recentSession.orderId) && (
              <div className="rounded-2xl bg-blue-50 border border-blue-200 p-4 space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-[#003b73] uppercase tracking-wider">Recent Checkout Session</span>
                  <span className="font-mono font-bold text-slate-700">{recentSession.orderId}</span>
                </div>
                {recentSession.amount > 0 && (
                  <p className="text-xs text-slate-600">
                    Amount: <strong>{formatAmount(recentSession.amount, recentSession.currency)}</strong>
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => navigate(`/payment/result?paymentId=${encodeURIComponent(recentSession.paymentId || recentSession.orderId)}`)}
                  className="w-full py-2.5 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-bold text-sm transition-colors cursor-pointer"
                >
                  Verify Recent Transaction Now
                </button>
              </div>
            )}

            <form onSubmit={handleLookupSubmit} className="space-y-3">
              <label htmlFor="orderLookup" className="block text-xs font-bold text-slate-700 uppercase tracking-wider">
                Order ID or Transaction Reference
              </label>
              <div className="flex flex-col sm:flex-row gap-2.5">
                <input
                  id="orderLookup"
                  type="text"
                  value={lookupInput}
                  onChange={(e) => setLookupInput(e.target.value)}
                  placeholder="e.g. ORD-ANZ-1796292554..."
                  className="flex-1 px-4 py-3 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-sm font-mono text-slate-800 outline-none focus:ring-2 focus:ring-[#006ab7]"
                />
                <button
                  type="submit"
                  disabled={!lookupInput.trim()}
                  className="px-5 py-3 rounded-xl bg-[#006ab7] hover:bg-[#005596] text-white font-bold text-sm transition-colors cursor-pointer disabled:opacity-50"
                >
                  Check Status
                </button>
              </div>
            </form>

            <div className="flex justify-center pt-1">
              <Link to="/pay-online" className="text-xs font-bold text-slate-500 hover:text-[#003b73] underline">
                Return to Pay Online
              </Link>
            </div>
          </div>
        )}

        {/* Error State (only when an ID was provided and no payment object could be loaded) */}
        {!loading && idToUse && error && !payment && (
          <div className="p-8 text-center space-y-6">
            <div className="w-16 h-16 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto">
              <XCircle className="w-10 h-10" />
            </div>
            <div>
              <h2 className="text-2xl font-extrabold text-slate-800">Verification Temporarily Unavailable</h2>
              <p className="text-sm text-slate-500 mt-2">{error}</p>
            </div>
            <div className="flex flex-col sm:flex-row justify-center gap-3">
              {idToUse && (
                <button
                  onClick={handleManualRefresh}
                  disabled={checking}
                  className="px-6 py-3 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-bold text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} />
                  <span>Check Status Again</span>
                </button>
              )}
              <Link
                to="/"
                className="px-6 py-3 rounded-xl bg-slate-100 text-slate-700 font-bold text-sm hover:bg-slate-200 transition-colors"
              >
                Back to Home
              </Link>
            </div>
          </div>
        )}

        {/* Verified SUCCESS (Captured) State */}
        {!loading && payment && isVerifiedSuccess && (
          <div>
            <div className="bg-gradient-to-r from-emerald-600 to-teal-700 p-8 text-center text-white relative overflow-hidden">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <CheckCircle2 className="w-10 h-10 text-white" />
              </div>
              <span className="inline-block px-3 py-1 rounded-full bg-white/20 text-xs font-bold uppercase tracking-wider mb-2">
                ANZ Worldline Payment Verified
              </span>
              <h1 className="text-2xl sm:text-3xl font-black">Payment Successful!</h1>
              <p className="text-emerald-100 text-sm mt-1">
                Thank you, {payment.customer?.firstName || 'Valued Customer'}! Your order has been placed and confirmed.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-5 space-y-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Status</span>
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-xs uppercase">
                    {payment.status}
                  </span>
                </div>

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Order ID</span>
                  <span className="font-mono font-bold text-slate-800 flex items-center gap-1.5">
                    {payment.orderId}
                    <button
                      onClick={() => copyToClipboard(payment.orderId)}
                      className="p-1 text-slate-400 hover:text-slate-600 transition-colors"
                      title="Copy Order ID"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </span>
                </div>

                {payment.projectNumber && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-slate-500 font-medium">Project / Reference No.</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.projectNumber}</span>
                  </div>
                )}

                {payment.transactionId && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-slate-500 font-medium">Transaction ID</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.transactionId}</span>
                  </div>
                )}

                {getPaymentProductName(payment.paymentProductId) && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-slate-500 font-medium">Payment Method</span>
                    <span className="font-bold text-slate-800 text-xs">{getPaymentProductName(payment.paymentProductId)}</span>
                  </div>
                )}

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Package</span>
                  <span className="font-bold text-[#003b73]">{payment.packageDetails?.title || 'Solar Package'}</span>
                </div>

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Amount Paid</span>
                  <span className="font-extrabold text-emerald-600 text-lg">
                    {formatAmount(payment.amount, payment.currency)}
                  </span>
                </div>

                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-500 font-medium">Date &amp; Time</span>
                  <span className="text-xs text-slate-600">{formatDate(payment.createdAt)}</span>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <Link
                  to="/"
                  className="flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-extrabold text-sm shadow-md transition-all"
                >
                  <Home className="w-4 h-4" /> Return to Home
                </Link>
                <Link
                  to="/contact"
                  className="flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all"
                >
                  <PhoneCall className="w-4 h-4" /> Contact Support
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified CANCELLED State */}
        {!loading && payment && payment.status === 'CANCELLED' && (
          <div>
            <div className="bg-gradient-to-r from-amber-500 to-orange-600 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <AlertTriangle className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Cancelled</h1>
              <p className="text-amber-100 text-sm mt-1">
                You cancelled the checkout session before completing payment.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-800 leading-relaxed space-y-1">
                <p>
                  No charges were processed for Order <strong>{payment.orderId}</strong> ({formatAmount(payment.amount, payment.currency)}).
                </p>
                <p>You can try completing your order again whenever you are ready.</p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  onClick={handleSafeRetry}
                  className="flex-1 py-3 px-4 rounded-xl bg-[#006ab7] hover:bg-[#005596] text-white font-extrabold text-sm shadow-md transition-all text-center cursor-pointer"
                >
                  Try Again
                </button>
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all text-center"
                >
                  Back to Home
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified FAILED State */}
        {!loading && payment && payment.status === 'FAILED' && (
          <div>
            <div className="bg-gradient-to-r from-rose-600 to-red-700 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <XCircle className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Failed</h1>
              <p className="text-rose-100 text-sm mt-1">
                The transaction was declined or could not be completed.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-rose-50 border border-rose-200 p-4 text-xs text-rose-800 leading-relaxed space-y-1">
                <p>
                  Order <strong>{payment.orderId}</strong> ({formatAmount(payment.amount, payment.currency)}) could not be charged.
                </p>
                {payment.transactionId && (
                  <p className="font-mono text-[11px]">Reference: {payment.transactionId}</p>
                )}
                <p>Please check your payment details or contact your card issuer.</p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  onClick={handleSafeRetry}
                  className="flex-1 py-3 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-extrabold text-sm shadow-md transition-all text-center cursor-pointer"
                >
                  Retry Payment
                </button>
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all text-center"
                >
                  Back to Home
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified REFUNDED State */}
        {!loading && payment && payment.status === 'REFUNDED' && (
          <div>
            <div className="bg-gradient-to-r from-slate-700 to-slate-800 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <RotateCcw className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">Payment Refunded</h1>
              <p className="text-slate-200 text-sm mt-1">
                This transaction has been refunded.
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-6">
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-5 space-y-2.5 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Order ID</span>
                  <span className="font-mono font-bold text-slate-800">{payment.orderId}</span>
                </div>
                {payment.transactionId && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Transaction ID</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.transactionId}</span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Amount</span>
                  <span className="font-bold text-slate-800">{formatAmount(payment.amount, payment.currency)}</span>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <Link
                  to="/"
                  className="flex-1 py-3 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-extrabold text-sm text-center transition-all"
                >
                  Back to Home
                </Link>
                <Link
                  to="/contact"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm text-center transition-all"
                >
                  Contact Support
                </Link>
              </div>
            </div>
          </div>
        )}

        {/* Verified PENDING / 3DS / AUTHORIZED / CAPTURE_REQUESTED / UNKNOWN State */}
        {!loading && payment && isUnresolvedPayment && (() => {
          const stage = payment.paymentState || payment.status;
          const isUnknown = stage === 'UNKNOWN' || payment.status === 'UNKNOWN';
          const isAuthOnly = stage === 'AUTHORIZED';
          const isCaptureReq = stage === 'CAPTURE_REQUESTED';
          const is3dsPending = stage === 'PENDING_AUTHENTICATION';
          const headerTitle = isUnknown
            ? 'Payment Status Under Review'
            : is3dsPending
              ? '3-D Secure Verification Pending'
              : isAuthOnly
                ? 'Bank Authorization Pending Capture'
                : isCaptureReq
                  ? 'Confirming Payment Capture'
                  : 'Payment Pending Confirmation';
          const statusLabel = isUnknown ? 'UNKNOWN' : stage;

          return (
          <div>
            <div className="bg-gradient-to-r from-blue-600 to-indigo-700 p-8 text-center text-white">
              <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4 border border-white/30">
                <Clock className="w-10 h-10 text-white" />
              </div>
              <h1 className="text-2xl font-black">{headerTitle}</h1>
              <p className="text-blue-100 text-sm mt-1">
                Order Reference: <span className="font-mono font-bold">{payment.orderId}</span>
              </p>
            </div>

            <div className="p-6 sm:p-8 space-y-5">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-4 space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Order ID</span>
                  <span className="font-mono font-bold text-slate-800 text-xs">{payment.orderId}</span>
                </div>
                {payment.projectNumber && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Project / Ref No.</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.projectNumber}</span>
                  </div>
                )}
                {payment.transactionId && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 font-medium">Transaction Ref</span>
                    <span className="font-mono font-bold text-slate-800 text-xs">{payment.transactionId}</span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Amount</span>
                  <span className="font-bold text-[#003b73]">{formatAmount(payment.amount, payment.currency)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-medium">Status</span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold text-xs uppercase">
                    {statusLabel}
                  </span>
                </div>
              </div>

              <div className="rounded-2xl bg-blue-50 border border-blue-200 p-4 text-xs text-blue-900 leading-relaxed text-center space-y-1.5">
                {!pollingExhausted ? (
                  <>
                    <p className="font-semibold">
                      {isUnknown
                        ? 'We could not confirm the final gateway response yet. Please do NOT pay again while we verify.'
                        : is3dsPending
                          ? 'Your bank 3-D Secure check has not finished yet. Please do NOT submit another payment.'
                          : isAuthOnly
                            ? 'Your bank authorized the hold, and we are confirming final capture. Please do NOT pay again.'
                            : 'We\'re confirming your payment with the bank. Please do NOT pay again. This can take a few minutes.'}
                    </p>
                    <p className="font-semibold text-[#006ab7]">
                      {checking
                        ? `Checking with ANZ Worldline... (${pollCount}/${MAX_AUTO_POLLS})`
                        : verificationUnavailable
                          ? `Bank verification temporarily delayed — retrying automatically... (${pollCount}/${MAX_AUTO_POLLS})`
                          : `Automatically checking confirmation... (${pollCount}/${MAX_AUTO_POLLS})`}
                    </p>
                  </>
                ) : (
                  <p className="font-semibold">
                    {isUnknown
                      ? `Your payment result could not be confirmed automatically yet. Do NOT submit another payment — contact our support team with Order ID ${payment.orderId}.`
                      : `Your payment is still being verified by ANZ Worldline. If your bank has debited or held funds, it will be reconciled automatically. Please contact us with reference ${payment.orderId} before retrying.`}
                  </p>
                )}
                {error && <p className="text-rose-600 font-semibold mt-1">{error}</p>}
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  onClick={handleManualRefresh}
                  disabled={checking}
                  className="flex-1 py-3 px-4 rounded-xl bg-[#003b73] hover:bg-[#002850] text-white font-extrabold text-sm shadow-md transition-all text-center cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} />
                  <span>{checking ? 'Checking Status...' : 'Check Status Again'}</span>
                </button>
                <Link
                  to="/contact"
                  className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm transition-all text-center"
                >
                  Contact Support
                </Link>
              </div>
            </div>
          </div>
          );
        })()}
      </motion.div>
    </main>
  );
};

export default PaymentResult;
