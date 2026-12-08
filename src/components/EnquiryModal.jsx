/**
 * EnquiryModal — Reusable enquiry form modal
 *
 * Usage:
 *   <EnquiryModal
 *     isOpen={open}
 *     onClose={() => setOpen(false)}
 *     formType="savings-check"          // any valid formType string
 *     title="Check Your Savings"        // optional custom title
 *     subtitle="Tell us about your home and we'll calculate your potential savings."
 *     accentColor="#1a7a44"             // optional hex for the header gradient
 *   />
 */
import { useState, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { X, User, Mail, Phone, MapPin, MessageSquare, CheckCircle, AlertCircle, Loader2, ArrowRight } from 'lucide-react';
import api from '../utils/api';

const EMPTY_FORM = {
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  address: '',
  message: '',
  consent: false,
};

/* ─────────────────────────────────────────────────────────
   Field is defined OUTSIDE EnquiryModal so React never
   recreates the component function on re-renders —
   keeping keyboard focus stable while the user types.
───────────────────────────────────────────────────────── */
const Field = ({ id, fieldKey, label, icon: Icon, type = 'text', placeholder, required, textarea, value, onChange, error, accentColor, maxLength }) => (
  <div className="flex flex-col gap-1" data-field={fieldKey}>
    <label htmlFor={id} className="text-xs font-semibold text-slate-600 flex items-center gap-1.5">
      <Icon className="w-3.5 h-3.5" style={{ color: accentColor }} />
      {label}{required && <span className="text-rose-500">*</span>}
    </label>
    {textarea ? (
      <textarea
        id={id}
        rows={2}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        className={`w-full px-3 py-2 rounded-xl border text-sm text-slate-800 placeholder:text-slate-400 outline-none transition-all resize-none min-h-[60px]
          focus:ring-2 focus:border-transparent
          ${error ? 'border-rose-400 bg-rose-50 focus:ring-rose-300' : 'border-slate-200 bg-slate-50 focus:bg-white'}`}
        style={{ '--accent': accentColor }}
      />
    ) : (
      <input
        id={id}
        type={type}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        maxLength={maxLength}
        className={`w-full px-3 py-2 rounded-xl border text-sm text-slate-800 placeholder:text-slate-400 outline-none transition-all
          focus:ring-2 focus:border-transparent
          ${error ? 'border-rose-400 bg-rose-50 focus:ring-rose-300' : 'border-slate-200 bg-slate-50 focus:bg-white'}`}
        style={{ '--accent': accentColor }}
      />
    )}
    {error && (
      <motion.p
        initial={{ opacity: 0, y: -4 }}
        animate={{ opacity: 1, y: 0 }}
        className="text-[11px] text-rose-500 font-medium flex items-center gap-1 mt-0.5"
      >
        <AlertCircle className="w-3 h-3 shrink-0" />{error}
      </motion.p>
    )}
  </div>
);

const EnquiryModal = ({
  isOpen,
  onClose,
  formType = 'general',
  title = 'Send an Enquiry',
  subtitle = 'Fill in your details and our team will get back to you shortly.',
  accentColor = '#1a7a44',
}) => {
  const uid = useId();
  const formRef = useRef(null);
  const [form, setForm]         = useState(EMPTY_FORM);
  const [errors, setErrors]     = useState({});
  const [status, setStatus]     = useState('idle'); // idle | loading | success | error
  const [serverMsg, setServerMsg] = useState('');

  /* Reset form when modal opens */
  useEffect(() => {
    if (isOpen) { setForm(EMPTY_FORM); setErrors({}); setStatus('idle'); setServerMsg(''); }
  }, [isOpen]);

  /* Lock body scroll & close on Escape while open */
  useEffect(() => {
    document.body.style.overflow = isOpen ? 'hidden' : '';
    if (!isOpen) return () => { document.body.style.overflow = ''; };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  /* ── Validation ── */
  const validate = () => {
    const e = {};
    if (!form.firstName.trim()) e.firstName = 'First name is required';
    if (!form.lastName.trim())  e.lastName  = 'Last name is required';
    if (!form.email.trim())     e.email     = 'Email is required';
    else if (!/\S+@\S+\.\S+/.test(form.email)) e.email = 'Enter a valid email';

    if (!form.phone.trim()) {
      e.phone = 'Phone number is required';
    } else {
      const digits = form.phone.replace(/\D/g, '');
      if (digits.length !== 10) {
        e.phone = 'Phone number must be a 10-digit Australian number';
      } else if (!/^(0[23478]\d{8}|1[38]00\d{6}|0\d{9})$/.test(digits)) {
        e.phone = 'Please enter a valid 10-digit Australian phone number (e.g. 04XX XXX XXX)';
      }
    }

    if (!form.consent) {
      e.consent = 'Please check the box to consent to the terms before submitting';
    }

    return e;
  };

  const handleConsentChange = (e) => {
    const isChecked = e.target.checked;
    setForm(f => ({ ...f, consent: isChecked }));
    if (errors.consent) setErrors(er => ({ ...er, consent: '' }));
  };

  const handleChange = (field) => (e) => {
    let rawVal = e.target.value;

    if (field === 'firstName' || field === 'lastName') {
      // Disallow numeric input for First Name & Last Name
      rawVal = rawVal.replace(/[0-9]/g, '');
    } else if (field === 'phone') {
      // Allow only numeric input, normalize +61 to 0, and limit to 10 digits
      let clean = rawVal.replace(/[^\d+]/g, '');
      if (clean.startsWith('+61')) {
        clean = '0' + clean.slice(3);
      } else if (clean.startsWith('61') && clean.length > 10) {
        clean = '0' + clean.slice(2);
      }
      rawVal = clean.replace(/\D/g, '').slice(0, 10);
    }

    setForm(f => ({ ...f, [field]: rawVal }));
    if (errors[field]) setErrors(er => ({ ...er, [field]: '' }));
  };

  /* ── Submit ── */
  const handleSubmit = async (e) => {
    e.preventDefault();
    const errs = validate();
    if (Object.keys(errs).length) {
      setErrors(errs);
      const firstKey = Object.keys(errs)[0];
      const target = formRef.current?.querySelector(`[data-field="${firstKey}"]`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const focusable = target?.querySelector('input, textarea');
      focusable?.focus({ preventScroll: true });
      return;
    }

    setStatus('loading');
    setServerMsg('');
    try {
      await api.post('/enquiries', { ...form, formType, source: 'website' });
      setStatus('success');
    } catch (err) {
      setStatus('error');
      const firstValidationMsg = err?.response?.data?.errors?.[0]?.msg;
      setServerMsg(firstValidationMsg || err?.response?.data?.message || 'Something went wrong. Please try again.');
    }
  };

  const modalContent = (
    <AnimatePresence>
      {isOpen && (
        /* Backdrop */
        <motion.div
          className="fixed inset-0 z-[1000] flex items-center justify-center p-3 sm:p-4"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
          style={{ backdropFilter: 'blur(8px)', background: 'rgba(10,20,50,0.65)' }}
          onClick={onClose}
        >
          {/* Modal card */}
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${uid}-title`}
            className="relative w-full max-w-lg bg-white rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] sm:max-h-[92vh]"
            initial={{ scale: 0.88, opacity: 0, y: 40 }}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            exit={{ scale: 0.88, opacity: 0, y: 24 }}
            transition={{ type: 'spring', stiffness: 300, damping: 26, mass: 0.8 }}
            onClick={e => e.stopPropagation()}
          >
            {/* ── Header ── */}
            <div
              className="relative px-5 sm:px-6 pt-4 pb-3.5 text-white overflow-hidden shrink-0"
              style={{ background: `linear-gradient(135deg, ${accentColor}ee 0%, ${accentColor}bb 100%)` }}
            >
              {/* Decorative circles */}
              <div className="absolute -top-6 -right-6 w-28 h-28 rounded-full bg-white/10" />
              <div className="absolute -bottom-4 right-16 w-16 h-16 rounded-full bg-white/10" />

              <div className="relative z-10 pr-8">
                <h2 id={`${uid}-title`} className="text-lg sm:text-xl font-extrabold leading-tight">{title}</h2>
                <p className="text-white/85 text-xs mt-1 leading-relaxed">{subtitle}</p>
              </div>

              {/* Close */}
              <motion.button
                type="button"
                onClick={onClose}
                className="absolute top-3 right-3 z-20 w-7 h-7 rounded-full bg-white/20 hover:bg-white/35 flex items-center justify-center text-white transition-colors cursor-pointer"
                whileHover={{ scale: 1.12, rotate: 90 }}
                whileTap={{ scale: 0.9 }}
                transition={{ duration: 0.18 }}
                aria-label="Close"
              >
                <X className="w-3.5 h-3.5" />
              </motion.button>
            </div>

            {/* ── Body + Pinned Footer ── */}
            <AnimatePresence mode="wait">

              {/* SUCCESS state */}
              {status === 'success' && (
                <motion.div
                  key="success"
                  initial={{ opacity: 0, scale: 0.85 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ type: 'spring', stiffness: 300, damping: 22 }}
                  className="px-4 sm:px-6 py-8 flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col items-center gap-4 text-center"
                >
                  <motion.div
                    initial={{ scale: 0 }}
                    animate={{ scale: 1 }}
                    transition={{ type: 'spring', stiffness: 400, damping: 18, delay: 0.1 }}
                    className="w-16 h-16 rounded-full flex items-center justify-center"
                    style={{ background: `${accentColor}18`, border: `2px solid ${accentColor}` }}
                  >
                    <CheckCircle className="w-8 h-8" style={{ color: accentColor }} />
                  </motion.div>
                  <div>
                    <h3 className="text-lg font-extrabold text-slate-800">Thank you!</h3>
                    <p className="text-slate-500 text-sm mt-1 max-w-xs mx-auto">
                      We've received your enquiry and our team will contact you shortly.
                    </p>
                  </div>
                  <motion.button
                    type="button"
                    onClick={onClose}
                    className="mt-2 px-6 py-2 rounded-full text-sm font-bold text-white cursor-pointer"
                    style={{ background: accentColor }}
                    whileHover={{ scale: 1.05 }}
                    whileTap={{ scale: 0.97 }}
                  >
                    Close
                  </motion.button>
                </motion.div>
              )}

              {/* FORM state */}
              {status !== 'success' && (
                <motion.form
                  ref={formRef}
                  key="form"
                  onSubmit={handleSubmit}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="flex flex-col flex-1 min-h-0"
                  noValidate
                >
                  <div className="px-4 sm:px-6 py-3.5 sm:py-4 flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-3">
                    {/* Name row */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Field id={`${uid}-firstName`} fieldKey="firstName" label="First Name" icon={User} placeholder="John" required accentColor={accentColor} value={form.firstName} onChange={handleChange('firstName')} error={errors.firstName} />
                      <Field id={`${uid}-lastName`}  fieldKey="lastName"  label="Last Name"  icon={User} placeholder="Smith" required accentColor={accentColor} value={form.lastName}  onChange={handleChange('lastName')}  error={errors.lastName} />
                    </div>

                    <Field id={`${uid}-email`}   fieldKey="email"   label="Email Address" icon={Mail}   type="email" placeholder="john@example.com"         required accentColor={accentColor} value={form.email}   onChange={handleChange('email')}   error={errors.email} />
                    <Field id={`${uid}-phone`}   fieldKey="phone"   label="Phone Number"  icon={Phone}  type="tel"   placeholder="04XX XXX XXX"              required accentColor={accentColor} value={form.phone}   onChange={handleChange('phone')}   error={errors.phone} maxLength={10} />
                    <Field id={`${uid}-address`} fieldKey="address" label="Address"       icon={MapPin}              placeholder="Your suburb / postcode"             accentColor={accentColor} value={form.address} onChange={handleChange('address')} error={errors.address} />
                    <Field id={`${uid}-message`} fieldKey="message" label="Message"       icon={MessageSquare}       placeholder="Any additional details..." textarea accentColor={accentColor} value={form.message} onChange={handleChange('message')} error={errors.message} />

                    {/* VEU Marketing Consent & Privacy Disclaimer */}
                    <div className="flex flex-col gap-2 pt-1 pb-1" data-field="consent">
                      <label
                        htmlFor={`${uid}-consent`}
                        className="flex items-start gap-2.5 cursor-pointer text-left select-none group"
                      >
                        <input
                          id={`${uid}-consent`}
                          type="checkbox"
                          checked={form.consent}
                          onChange={handleConsentChange}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 cursor-pointer shrink-0 transition-colors"
                          style={{ accentColor }}
                        />
                        <span className={`text-[11px] sm:text-xs leading-relaxed transition-colors ${
                          errors.consent ? 'text-rose-600 font-medium' : 'text-slate-600 group-hover:text-slate-800'
                        }`}>
                          By checking this box, you consent to receiving marketing communications and discussing our energy-efficient products and services that may fall under Government Schemes such as the VEU for the next 24 months with Aussie Smart Energy. These products include but are not limited to: air-conditioners, hot water systems, lighting, weather seals, showerheads and energy monitors.<span className="text-rose-500 font-bold ml-0.5">*</span>
                        </span>
                      </label>

                      {errors.consent && (
                        <motion.p
                          initial={{ opacity: 0, y: -4 }}
                          animate={{ opacity: 1, y: 0 }}
                          className="text-[11px] text-rose-500 font-medium flex items-center gap-1 pl-[26px]"
                        >
                          <AlertCircle className="w-3 h-3 shrink-0" />
                          {errors.consent}
                        </motion.p>
                      )}

                      <p className="text-[11px] sm:text-xs leading-relaxed text-slate-500 pl-[26px]">
                        You have the right to opt out of receiving marketing communications from us at any time and your personal information will be handled in accordance with Aussie Smart Energy's Privacy Policy available at{' '}
                        <a
                          href="https://www.aussiesmartenergy.com.au"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline hover:text-slate-900 transition-colors font-medium break-words"
                          style={{ color: accentColor }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          www.aussiesmartenergy.com.au
                        </a>
                      </p>
                    </div>
                  </div>

                  {/* Pinned Footer — always visible without scrolling */}
                  <div className="shrink-0 px-4 sm:px-6 py-3 sm:py-3.5 border-t border-slate-100 bg-slate-50/90 flex flex-col gap-2">
                    {/* Server error */}
                    {status === 'error' && (
                      <motion.div
                        initial={{ opacity: 0, y: -6 }}
                        animate={{ opacity: 1, y: 0 }}
                        className="flex items-center gap-2 bg-rose-50 border border-rose-200 text-rose-600 text-xs font-medium px-3 py-2 rounded-xl"
                      >
                        <AlertCircle className="w-4 h-4 flex-shrink-0" />
                        <span>{serverMsg}</span>
                      </motion.div>
                    )}

                    {/* Submit */}
                    <motion.button
                      type="submit"
                      disabled={status === 'loading'}
                      className="w-full flex items-center justify-center gap-2 py-2.5 sm:py-3 rounded-xl text-sm font-bold text-white transition-all relative overflow-hidden cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow-sm"
                      style={{ background: `linear-gradient(90deg, ${accentColor}, ${accentColor}cc)` }}
                      whileHover={{ scale: status === 'loading' ? 1 : 1.01, y: status === 'loading' ? 0 : -1 }}
                      whileTap={{ scale: status === 'loading' ? 1 : 0.98 }}
                    >
                      {/* Sheen on hover */}
                      <motion.span
                        className="pointer-events-none absolute inset-0 rounded-xl"
                        initial={{ x: '-110%' }}
                        whileHover={{ x: '110%' }}
                        transition={{ duration: 0.5 }}
                        style={{ background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.25), transparent)' }}
                      />
                      {status === 'loading' ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Submitting…</span>
                        </>
                      ) : (
                        <>
                          <span>Submit Enquiry</span>
                          <ArrowRight className="w-4 h-4" />
                        </>
                      )}
                    </motion.button>

                    <p className="text-center text-[10px] text-slate-400">
                      🔒 Your information is secure and will never be shared.
                    </p>
                  </div>
                </motion.form>
              )}
            </AnimatePresence>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }

  return modalContent;
};

export default EnquiryModal;
