import nodemailer from 'nodemailer';
import Enquiry from '../models/Enquiry.js';

const RESEND_EMAILS_ENDPOINT = 'https://api.resend.com/emails';
const DEFAULT_FROM_EMAIL = 'Aussie Smart Energy <no-reply@aussiesmartenergy.com.au>';
const DEFAULT_EMAIL_TIMEOUT_MS = 5000;
const MAX_TRACKED_ENQUIRY_IDS = 2000;
const EMAIL_ADDRESS_REGEX = /^[^\s@<>()[\]\\.,;:\s@"]+(?:\.[^\s@<>()[\]\\.,;:\s@"]+)*@(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$/;

let customEnquiryEmailSender = null;
let customSmtpTransportFactory = null;
const notifiedEnquiryIds = new Set();
const inFlightEnquiryIds = new Set();

/**
 * Test-only hook to intercept or simulate email delivery without external network calls.
 */
export const __setEnquiryEmailSenderForTests = (senderFn) => {
    customEnquiryEmailSender = senderFn;
    notifiedEnquiryIds.clear();
    inFlightEnquiryIds.clear();
};

/**
 * Test-only hook to inspect or simulate Nodemailer SMTP/Gmail transport calls.
 */
export const __setSmtpTransportFactoryForTests = (factoryFn) => {
    customSmtpTransportFactory = factoryFn;
    notifiedEnquiryIds.clear();
    inFlightEnquiryIds.clear();
};

const rememberNotifiedEnquiryId = (enquiryId) => {
    if (!enquiryId) return;
    if (notifiedEnquiryIds.size >= MAX_TRACKED_ENQUIRY_IDS) {
        const oldest = notifiedEnquiryIds.values().next().value;
        if (oldest) notifiedEnquiryIds.delete(oldest);
    }
    notifiedEnquiryIds.add(enquiryId);
};

const sanitizeHeaderValue = (value = '') =>
    String(value || '').split(/[\r\n]+/).join('').split(String.fromCharCode(0)).join('').trim();

const escapeHtml = (value = '') =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

const extractBareEmail = (entry = '') => {
    const clean = sanitizeHeaderValue(entry);
    if (!clean) return '';
    const angleMatch = clean.match(/<([^<>]+)>/);
    return (angleMatch ? angleMatch[1] : clean).trim();
};

/**
 * Parse a comma- or semicolon-separated list of recipient emails into a deduplicated array.
 */
export const parseRecipientEmails = (rawValue = '') => {
    const tokens = String(rawValue || '')
        .split(/[,;\n]+/)
        .map((item) => sanitizeHeaderValue(item))
        .filter(Boolean);

    const valid = [];
    const seen = new Set();
    let invalidCount = 0;

    for (const token of tokens) {
        const bareEmail = extractBareEmail(token).toLowerCase();
        if (!EMAIL_ADDRESS_REGEX.test(bareEmail)) {
            invalidCount += 1;
            continue;
        }
        if (seen.has(bareEmail)) {
            continue;
        }
        seen.add(bareEmail);
        valid.push(token);
    }

    return { valid, invalidCount };
};

/**
 * Resolve backend email notification configuration (Gmail SMTP, Generic SMTP, or Resend)
 * dynamically from environment variables. Never logs or exposes secrets.
 */
export const getEnquiryEmailConfig = () => {
    const preferredProvider = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
    const gmailUser = sanitizeHeaderValue(process.env.GMAIL_USER || '');
    const gmailAppPassword = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '').trim();

    const smtpHost = sanitizeHeaderValue(process.env.SMTP_HOST || '');
    const smtpPort = Number(process.env.SMTP_PORT || 587) || 587;
    const smtpSecure = String(process.env.SMTP_SECURE || '').trim().toLowerCase() === 'true' || smtpPort === 465;
    const smtpUser = sanitizeHeaderValue(process.env.SMTP_USER || '');
    const smtpPass = String(process.env.SMTP_PASS || '').trim();

    const resendApiKey = String(process.env.RESEND_API_KEY || '').trim();
    const explicitResendFrom = sanitizeHeaderValue(process.env.RESEND_FROM_EMAIL || '');
    const explicitSmtpFrom = sanitizeHeaderValue(process.env.SMTP_FROM_EMAIL || '');
    const fallbackFromEmail = sanitizeHeaderValue(process.env.EMAIL_FROM || DEFAULT_FROM_EMAIL);

    const hasGmailConfig = Boolean(gmailUser && gmailAppPassword);
    const hasGenericSmtpConfig = Boolean(smtpHost && smtpUser && smtpPass);
    const hasResendConfig = Boolean(resendApiKey);

    let provider = 'none';
    if (preferredProvider === 'gmail' && hasGmailConfig) {
        provider = 'gmail';
    } else if (preferredProvider === 'smtp' && hasGenericSmtpConfig) {
        provider = 'smtp';
    } else if (preferredProvider === 'resend' && hasResendConfig) {
        provider = 'resend';
    } else if (hasGmailConfig) {
        provider = 'gmail';
    } else if (hasGenericSmtpConfig) {
        provider = 'smtp';
    } else if (hasResendConfig) {
        provider = 'resend';
    }

    const rawOwnerEmails = String(process.env.OWNER_NOTIFICATION_EMAILS || '').trim();
    const effectiveRecipientInput = rawOwnerEmails || (provider === 'gmail' ? gmailUser : '');
    const { valid: recipients, invalidCount: invalidRecipientCount } = parseRecipientEmails(effectiveRecipientInput);

    let fromEmail = explicitResendFrom || fallbackFromEmail;
    let usingFallbackFrom = !explicitResendFrom;
    if (provider === 'gmail') {
        fromEmail = explicitSmtpFrom || `Aussie Smart Energy <${gmailUser}>`;
        usingFallbackFrom = false;
    } else if (provider === 'smtp') {
        fromEmail = explicitSmtpFrom || sanitizeHeaderValue(process.env.EMAIL_FROM || '') || `Aussie Smart Energy <${smtpUser}>`;
        usingFallbackFrom = !explicitSmtpFrom && !process.env.EMAIL_FROM;
    }

    const missingVars = [];
    if (provider === 'none') {
        missingVars.push('GMAIL_USER + GMAIL_APP_PASSWORD (or RESEND_API_KEY)');
    }
    if (recipients.length === 0) missingVars.push('OWNER_NOTIFICATION_EMAILS');
    if (provider === 'resend' && !explicitResendFrom) missingVars.push('RESEND_FROM_EMAIL');

    const hasCustomSender = typeof customEnquiryEmailSender === 'function';
    const isConfigured = hasCustomSender
        ? recipients.length > 0 && Boolean(fromEmail)
        : provider !== 'none' && recipients.length > 0 && Boolean(fromEmail);

    return {
        provider,
        gmailUser,
        gmailAppPassword,
        smtpHost,
        smtpPort,
        smtpSecure,
        smtpUser,
        smtpPass,
        resendApiKey,
        fromEmail,
        usingFallbackFrom,
        recipients,
        invalidRecipientCount,
        missingVars,
        isConfigured,
    };
};

export const logEnquiryNotificationStartupStatus = () => {
    const config = getEnquiryEmailConfig();
    if (config.isConfigured && config.provider === 'gmail') {
        console.log(
            `📧 [EnquiryNotification] Gmail SMTP notifications enabled (${config.recipients.length} owner recipient(s)).`
        );
        return config;
    }

    if (config.isConfigured && config.provider === 'smtp') {
        console.log(
            `📧 [EnquiryNotification] SMTP notifications enabled via ${config.smtpHost}:${config.smtpPort} (${config.recipients.length} owner recipient(s)).`
        );
        return config;
    }

    if (config.isConfigured && config.missingVars.length === 0) {
        console.log(
            `📧 [EnquiryNotification] Resend email notifications enabled (${config.recipients.length} owner recipient(s)).`
        );
        return config;
    }

    if (config.isConfigured && config.usingFallbackFrom) {
        console.warn(
            `⚠️ [EnquiryNotification] RESEND_FROM_EMAIL is not set; using fallback sender address. Set RESEND_FROM_EMAIL in production.`
        );
        return config;
    }

    console.warn(
        `ℹ️ [EnquiryNotification] Automatic owner email notifications inactive (missing: ${config.missingVars.join(', ')}). Enquiries will still be saved in MongoDB.`
    );
    return config;
};

const formatFormTypeLabel = (formType = '') => {
    const clean = String(formType || '').trim().toLowerCase();
    if (!clean) return 'General Enquiry';
    if (clean === 'hero') return 'Hero Form';
    if (clean === 'contact') return 'Contact Us';
    if (clean === 'veu-rebate-enquiry') return 'VEU Rebate Enquiry';
    if (clean === 'nsw-battery-finance-calculator') return 'NSW Battery & Finance Calculator';
    if (clean === 'commercial-proposal') return 'Commercial Proposal';
    if (clean.startsWith('residential-')) return `Residential Solar (${clean.replace('residential-', '').toUpperCase()})`;
    if (clean.startsWith('commercial-')) return `Commercial Solar (${clean.replace('commercial-', '').toUpperCase()})`;
    if (clean.startsWith('quote-')) return `Battery Quote (${clean.replace('quote-', '').replace(/-/g, ' ').toUpperCase()})`;
    return clean.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
};

const formatMelbourneTimestamp = (dateValue) => {
    const date = dateValue ? new Date(dateValue) : new Date();
    if (Number.isNaN(date.getTime())) return 'Just now';
    try {
        return new Intl.DateTimeFormat('en-AU', {
            dateStyle: 'medium',
            timeStyle: 'short',
            timeZone: 'Australia/Melbourne',
        }).format(date) + ' (AEST/AEDT)';
    } catch {
        return date.toISOString();
    }
};

/**
 * Build branded responsive HTML and plain-text email content for a saved customer enquiry.
 */
export const buildEnquiryEmailContent = (enquiry = {}) => {
    const subject = 'New Customer Enquiry – Aussie Smart Energy';
    const firstName = String(enquiry.firstName || '').trim();
    const lastName = String(enquiry.lastName || '').trim();
    const fullName = `${firstName} ${lastName}`.trim() || 'Website Customer';
    const email = sanitizeHeaderValue(enquiry.email || '');
    const phone = String(enquiry.phone || '').trim();
    const address = String(enquiry.address || '').trim();
    const message = String(enquiry.message || '').trim();
    const consentLabel = enquiry.consent ? 'Yes (Consented)' : 'No';
    const rawFormType = String(enquiry.formType || 'contact').trim();
    const formTypeLabel = formatFormTypeLabel(rawFormType);
    const source = String(enquiry.source || 'website').trim();
    const enquiryId = enquiry._id ? String(enquiry._id) : 'Pending ID';
    const submittedAt = formatMelbourneTimestamp(enquiry.createdAt);

    const frontendBase = String(process.env.FRONTEND_URL || 'https://www.aussiesmartenergy.com.au')
        .trim()
        .replace(/\/+$/, '');
    const adminUrl = `${frontendBase}/admin`;

    const safeName = escapeHtml(fullName);
    const safeFirstName = escapeHtml(firstName || 'Customer');
    const safeLastName = escapeHtml(lastName || '—');
    const safeEmail = escapeHtml(email || 'Not provided');
    const safePhone = escapeHtml(phone || 'Not provided');
    const safeAddress = escapeHtml(address || 'Not provided');
    const safeFormLabel = escapeHtml(formTypeLabel);
    const safeRawFormType = escapeHtml(rawFormType);
    const safeSource = escapeHtml(source);
    const safeConsent = escapeHtml(consentLabel);
    const safeEnquiryId = escapeHtml(enquiryId);
    const safeSubmittedAt = escapeHtml(submittedAt);
    const safeMessageHtml = message
        ? escapeHtml(message).replace(/\r?\n/g, '<br />')
        : '<span style="color:#64748b;font-style:italic;">No additional message provided.</span>';

    const telHref = phone ? `tel:${encodeURIComponent(phone.replace(/[^\d+]/g, ''))}` : '';
    const mailtoHref = email ? `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(`Re: Your Aussie Smart Energy Enquiry`)}` : '';

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">
    New ${safeFormLabel} enquiry from ${safeName} (${safePhone}) — Aussie Smart Energy
  </div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f1f5f9;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:620px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 10px 30px rgba(15,28,63,0.08);">
          <!-- Top Brand Accent -->
          <tr>
            <td style="height:6px;background:linear-gradient(90deg,#39b54a 0%,#2e9a3d 60%,#1d2e57 100%);font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,#0f1c3f 0%,#1d2e57 100%);padding:28px 28px 24px 28px;color:#ffffff;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td>
                    <span style="display:inline-block;padding:5px 12px;border-radius:999px;background-color:rgba(57,181,74,0.18);border:1px solid rgba(57,181,74,0.45);color:#7cf08b;font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;">
                      Aussie Smart Energy
                    </span>
                    <h1 style="margin:12px 0 6px 0;font-size:22px;line-height:1.3;font-weight:800;color:#ffffff;">
                      New Customer Enquiry
                    </h1>
                    <p style="margin:0;font-size:14px;line-height:1.5;color:#cbd5e1;">
                      A customer submitted an enquiry on the website. Full details are below and saved in the Admin Panel.
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Enquiry Type & Timestamp Banner -->
          <tr>
            <td style="padding:18px 28px 0 28px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
                <tr>
                  <td style="padding:14px 16px;">
                    <div style="font-size:11px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:#64748b;margin-bottom:4px;">
                      Enquiry Category
                    </div>
                    <div style="font-size:15px;font-weight:700;color:#0f1c3f;">
                      <span style="display:inline-block;padding:3px 10px;border-radius:999px;background-color:#dcfce7;color:#166534;font-size:13px;font-weight:700;">
                        ${safeFormLabel}
                      </span>
                      <span style="font-size:12px;font-weight:500;color:#64748b;margin-left:8px;">(${safeRawFormType})</span>
                    </div>
                    <div style="margin-top:8px;font-size:12px;color:#475569;">
                      Submitted: <strong>${safeSubmittedAt}</strong>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Customer Details Table -->
          <tr>
            <td style="padding:20px 28px 0 28px;">
              <h2 style="margin:0 0 10px 0;font-size:14px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#1d2e57;">
                Customer Details
              </h2>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">First Name</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:600;color:#0f172a;">${safeFirstName}</td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">Last Name</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:600;color:#0f172a;">${safeLastName}</td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">Email Address</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">
                    ${mailtoHref ? `<a href="${mailtoHref}" style="color:#133ea1;font-weight:600;text-decoration:none;">${safeEmail}</a>` : safeEmail}
                  </td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">Phone Number</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">
                    ${telHref ? `<a href="${telHref}" style="color:#133ea1;font-weight:600;text-decoration:none;">${safePhone}</a>` : safePhone}
                  </td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">Address</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">${safeAddress}</td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">Marketing Consent</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">${safeConsent}</td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#475569;">Form Type / Source</td>
                  <td style="padding:11px 14px;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">${safeFormLabel} (${safeSource})</td>
                </tr>
                <tr>
                  <td style="width:36%;padding:11px 14px;background-color:#f8fafc;font-size:13px;font-weight:600;color:#475569;">Enquiry ID</td>
                  <td style="padding:11px 14px;font-size:12px;font-family:monospace;color:#475569;">${safeEnquiryId}</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Message / Notes -->
          <tr>
            <td style="padding:20px 28px 0 28px;">
              <h2 style="margin:0 0 10px 0;font-size:14px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#1d2e57;">
                Customer Message
              </h2>
              <div style="padding:14px 16px;background-color:#f8fafc;border-left:4px solid #39b54a;border-radius:8px;font-size:14px;line-height:1.6;color:#1e293b;">
                ${safeMessageHtml}
              </div>
            </td>
          </tr>

          <!-- Action Buttons -->
          <tr>
            <td style="padding:24px 28px 28px 28px;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  ${mailtoHref ? `
                  <td style="padding-right:10px;padding-bottom:8px;">
                    <a href="${mailtoHref}" style="display:inline-block;padding:11px 18px;background-color:#39b54a;color:#ffffff;font-size:13px;font-weight:700;text-decoration:none;border-radius:10px;">
                      Reply to Customer
                    </a>
                  </td>` : ''}
                  ${telHref ? `
                  <td style="padding-right:10px;padding-bottom:8px;">
                    <a href="${telHref}" style="display:inline-block;padding:11px 18px;background-color:#1d2e57;color:#ffffff;font-size:13px;font-weight:700;text-decoration:none;border-radius:10px;">
                      Call ${safeFirstName}
                    </a>
                  </td>` : ''}
                  <td style="padding-bottom:8px;">
                    <a href="${escapeHtml(adminUrl)}" style="display:inline-block;padding:11px 18px;background-color:#f1f5f9;color:#0f1c3f;border:1px solid #cbd5e1;font-size:13px;font-weight:700;text-decoration:none;border-radius:10px;">
                      Open Admin Panel
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:16px 28px;background-color:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;">
              This is an automated lead notification from the <strong>Aussie Smart Energy</strong> website.
              Tip: You can reply directly to this email to reach ${safeName}.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
        'New Customer Enquiry – Aussie Smart Energy',
        '==========================================',
        `Enquiry Type: ${formTypeLabel} (${rawFormType})`,
        `Source: ${source}`,
        `Submitted: ${submittedAt}`,
        `Enquiry ID: ${enquiryId}`,
        '',
        'Customer Details:',
        `- First Name: ${firstName || 'Not provided'}`,
        `- Last Name: ${lastName || 'Not provided'}`,
        `- Email: ${email || 'Not provided'}`,
        `- Phone: ${phone || 'Not provided'}`,
        `- Address: ${address || 'Not provided'}`,
        `- Marketing Consent: ${consentLabel}`,
        '',
        'Message:',
        message || 'No additional message provided.',
        '',
        `Admin Panel: ${adminUrl}`,
    ].join('\n');

    return {
        subject,
        html,
        text,
        replyTo: EMAIL_ADDRESS_REGEX.test(extractBareEmail(email).toLowerCase()) ? email : undefined,
    };
};

/**
 * Send owner notification email via Resend for a newly saved enquiry.
 * Never throws: any error is safely logged without secrets so customer submission never fails.
 */
export const notifyOwnerNewEnquiry = async (enquiry) => {
    if (!enquiry) {
        return { sent: false, skipped: true, reason: 'missing_enquiry' };
    }

    const enquiryId = enquiry._id ? String(enquiry._id) : '';
    if (enquiry.ownerNotificationSent === true || (enquiryId && (notifiedEnquiryIds.has(enquiryId) || inFlightEnquiryIds.has(enquiryId)))) {
        return { sent: false, skipped: true, reason: 'already_notified' };
    }

    const config = getEnquiryEmailConfig();
    if (config.invalidRecipientCount > 0) {
        console.warn(
            `⚠️ [EnquiryNotification] Ignored ${config.invalidRecipientCount} invalid email address(es) in OWNER_NOTIFICATION_EMAILS.`
        );
    }

    if (!config.isConfigured) {
        console.warn(
            `ℹ️ [EnquiryNotification] Skipped email for enquiry ${enquiryId || 'n/a'} (missing: ${config.missingVars.join(', ')}).`
        );
        return { sent: false, skipped: true, reason: 'email_not_configured', missingVars: config.missingVars };
    }

    if (enquiryId) {
        inFlightEnquiryIds.add(enquiryId);
    }

    const timeoutMs = Math.max(1000, Number(process.env.ENQUIRY_EMAIL_TIMEOUT_MS || DEFAULT_EMAIL_TIMEOUT_MS) || DEFAULT_EMAIL_TIMEOUT_MS);
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const { subject, html, text, replyTo } = buildEnquiryEmailContent(enquiry);
        const idempotencyKey = enquiryId ? `enquiry-notification/${enquiryId}` : undefined;
        const payload = {
            from: config.fromEmail,
            to: config.recipients,
            subject,
            html,
            text,
            ...(replyTo ? { reply_to: replyTo } : {}),
        };

        let responseData = null;

        if (typeof customEnquiryEmailSender === 'function') {
            responseData = await customEnquiryEmailSender({
                ...payload,
                idempotencyKey,
                enquiryId,
                formType: enquiry.formType || 'contact',
            });
        } else if (config.provider === 'gmail' || config.provider === 'smtp') {
            const transportOptions = config.provider === 'gmail'
                ? {
                    service: 'gmail',
                    auth: {
                        user: config.gmailUser,
                        pass: config.gmailAppPassword,
                    },
                    connectionTimeout: timeoutMs,
                    greetingTimeout: timeoutMs,
                    socketTimeout: timeoutMs,
                }
                : {
                    host: config.smtpHost,
                    port: config.smtpPort,
                    secure: config.smtpSecure,
                    auth: {
                        user: config.smtpUser,
                        pass: config.smtpPass,
                    },
                    connectionTimeout: timeoutMs,
                    greetingTimeout: timeoutMs,
                    socketTimeout: timeoutMs,
                };

            const createTransport = typeof customSmtpTransportFactory === 'function'
                ? customSmtpTransportFactory
                : nodemailer.createTransport;
            const transporter = createTransport(transportOptions);

            const smtpResult = await transporter.sendMail({
                from: config.fromEmail,
                to: config.recipients,
                subject,
                html,
                text,
                ...(replyTo ? { replyTo } : {}),
                ...(idempotencyKey ? { headers: { 'X-Entity-Ref-ID': idempotencyKey } } : {}),
            });

            responseData = { id: smtpResult?.messageId || '' };
        } else {
            const headers = {
                Authorization: `Bearer ${config.resendApiKey}`,
                'Content-Type': 'application/json',
            };
            if (idempotencyKey) {
                headers['Idempotency-Key'] = idempotencyKey;
            }

            const response = await fetch(RESEND_EMAILS_ENDPOINT, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: controller.signal,
            });

            const rawBody = await response.text().catch(() => '');
            let parsedBody = null;
            try {
                parsedBody = rawBody ? JSON.parse(rawBody) : null;
            } catch {
                parsedBody = null;
            }

            if (!response.ok) {
                const detail = parsedBody?.message || parsedBody?.name || `HTTP ${response.status}`;
                throw new Error(`Resend API error (${response.status}): ${detail}`);
            }

            responseData = parsedBody;
        }

        const messageId = String(responseData?.id || '').trim();
        rememberNotifiedEnquiryId(enquiryId);

        if (enquiryId && typeof Enquiry.updateOne === 'function') {
            await Enquiry.updateOne(
                { _id: enquiry._id },
                {
                    $set: {
                        ownerNotificationSent: true,
                        ownerNotificationSentAt: new Date(),
                        ownerNotificationMessageId: messageId,
                    },
                }
            ).catch(() => {});
        }

        console.log(
            `📧 [EnquiryNotification] Delivered owner alert via ${config.provider === 'none' ? 'custom' : config.provider} for enquiry ${enquiryId || 'n/a'} (formType=${enquiry.formType || 'contact'}, recipients=${config.recipients.length}${messageId ? `, messageId=${messageId}` : ''}).`
        );

        return {
            sent: true,
            provider: config.provider,
            recipientsCount: config.recipients.length,
            messageId: messageId || null,
        };
    } catch (error) {
        let safeErrMsg = error?.name === 'AbortError'
            ? `Email request timed out after ${timeoutMs}ms`
            : String(error?.message || 'Unknown email delivery error').replace(/re_[a-zA-Z0-9_-]+/g, '[REDACTED]');

        if (config.gmailAppPassword) {
            safeErrMsg = safeErrMsg.split(config.gmailAppPassword).join('[REDACTED]');
        }
        if (config.smtpPass) {
            safeErrMsg = safeErrMsg.split(config.smtpPass).join('[REDACTED]');
        }

        console.error(
            `❌ [EnquiryNotification] Email delivery failed for enquiry ${enquiryId || 'n/a'} (formType=${enquiry.formType || 'contact'}): ${safeErrMsg}`
        );

        return {
            sent: false,
            error: safeErrMsg,
        };
    } finally {
        clearTimeout(timeoutHandle);
        if (enquiryId) {
            inFlightEnquiryIds.delete(enquiryId);
        }
    }
};

export default {
    parseRecipientEmails,
    getEnquiryEmailConfig,
    logEnquiryNotificationStartupStatus,
    buildEnquiryEmailContent,
    notifyOwnerNewEnquiry,
    __setEnquiryEmailSenderForTests,
    __setSmtpTransportFactoryForTests,
};
