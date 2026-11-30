import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { sendViaProvider } from './emailProvider.js';

export const ADMIN_ALLOWED_EVENTS = [
  'QUOTE_REQUEST',
  'QUOTE_ACCEPTED',
  'TERMS_SIGNED',
  'PAYMENT',
  'CUSTOMER_MESSAGE',
  'RESCHEDULE_REQUESTED',
  'CANCELLATION_REQUESTED',
];

const escapeHtml = (str) =>
  String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const getFrontendBaseUrl = () => {
  const raw =
    process.env.FRONTEND_URL ||
    process.env.CLIENT_URL ||
    env.CLIENT_URL ||
    (process.env.NODE_ENV === 'production' ? 'https://njspropertygroup.com' : 'http://localhost:5175');
  return String(raw).split(',')[0].trim().replace(/\/+$/, '');
};

export const getAdminOperationsEmail = async () => {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: 'operations_email' },
      select: { value: true },
    });
    const val = String(setting?.value || '').trim();
    if (val && val.includes('@')) return val;
  } catch {
    // Fallback to env if settings lookup fails
  }
  return (
    process.env.ENQUIRY_NOTIFICATION_EMAIL ||
    env.ENQUIRY_NOTIFICATION_EMAIL ||
    'info@njspropertygroup.com'
  );
};

const EVENT_CONFIG = {
  QUOTE_REQUEST: {
    notifType: 'ENQUIRY',
    defaultLink: '/admin/leads/enquiries',
    buildTitle: ({ customerName }) => `New Quote Request — ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `New quote request from ${customerName} (Ref: ${jobReference}).`,
    buildSubject: ({ customerName, jobReference }) =>
      `[NEW QUOTE REQUEST] ${customerName} (${jobReference}) — NJS Property Group`,
  },
  QUOTE_ACCEPTED: {
    notifType: 'terms',
    defaultLink: '/admin/quotes',
    buildTitle: ({ customerName }) => `Quote Accepted — ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `${customerName} accepted quotation (Ref: ${jobReference}).`,
    buildSubject: ({ customerName, jobReference }) =>
      `[QUOTE ACCEPTED] ${customerName} (${jobReference}) — NJS Property Group`,
  },
  TERMS_SIGNED: {
    notifType: 'terms',
    defaultLink: '/admin/terms',
    buildTitle: ({ customerName }) => `Terms Signed — ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `${customerName} signed RICS Terms of Engagement (Ref: ${jobReference}).`,
    buildSubject: ({ customerName, jobReference }) =>
      `[TERMS SIGNED] ${customerName} (${jobReference}) — NJS Property Group`,
  },
  PAYMENT: {
    notifType: 'PAYMENT',
    defaultLink: '/admin/finance/invoices',
    buildTitle: ({ customerName, amount }) =>
      amount ? `Payment Activity (${amount}) — ${customerName}` : `Payment Activity — ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `Payment update from ${customerName} (Ref: ${jobReference}).`,
    buildSubject: ({ customerName, jobReference, amount }) =>
      `[PAYMENT] ${customerName}${amount ? ` (${amount})` : ''} — ${jobReference}`,
  },
  CUSTOMER_MESSAGE: {
    notifType: 'message',
    defaultLink: '/admin/messages',
    buildTitle: ({ customerName }) => `New Message from ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `New message from ${customerName} (Ref: ${jobReference}).`,
    buildSubject: ({ customerName, jobReference }) =>
      `[CLIENT MESSAGE] ${customerName} (${jobReference}) — NJS Property Group`,
  },
  RESCHEDULE_REQUESTED: {
    notifType: 'booking',
    defaultLink: '/admin/calendar',
    buildTitle: ({ customerName }) => `Reschedule Request — ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `${customerName} requested a reschedule for ${jobReference}.`,
    buildSubject: ({ customerName, jobReference }) =>
      `[RESCHEDULE REQUEST] ${customerName} (${jobReference}) — NJS Property Group`,
  },
  CANCELLATION_REQUESTED: {
    notifType: 'booking',
    defaultLink: '/admin/jobs',
    buildTitle: ({ customerName }) => `Cancellation Request — ${customerName}`,
    buildDesc: ({ customerName, jobReference, summary }) =>
      summary || `${customerName} requested cancellation for ${jobReference}.`,
    buildSubject: ({ customerName, jobReference }) =>
      `[CANCELLATION REQUEST] ${customerName} (${jobReference}) — NJS Property Group`,
  },
};

const defaultSendEmail = async ({ to, subject, html }) => {
  const from = process.env.EMAIL_FROM || 'NJS Property Group <info@njspropertygroup.com>';
  const result = await sendViaProvider({ from, to: [to], subject, html });
  return { emailSent: result.success, error: result.error };
};

/**
 * Central Admin Notification Dispatcher.
 * Enforces the 5-event allow-list: QUOTE_REQUEST, QUOTE_ACCEPTED, TERMS_SIGNED, PAYMENT, CUSTOMER_MESSAGE.
 * Any other event is ignored so admins are never spammed on outbound quotes or internal actions.
 */
export const notifyAdmins = async (event, payload = {}, options = {}) => {
  if (!ADMIN_ALLOWED_EVENTS.includes(event)) {
    return {
      notified: false,
      emailSent: false,
      notificationCreated: false,
      reason: 'EVENT_NOT_ALLOWLISTED',
    };
  }

  const config = EVENT_CONFIG[event];
  const customerName = String(payload.customerName || payload.clientName || 'Client').trim();
  const jobReference = String(payload.jobReference || payload.reference || 'N/A').trim();
  const amount = payload.amount ? String(payload.amount) : null;
  const relativeLink = payload.link || config.defaultLink;
  const secureLink = relativeLink.startsWith('http')
    ? relativeLink
    : `${getFrontendBaseUrl()}${relativeLink.startsWith('/') ? '' : '/'}${relativeLink}`;

  const title = payload.title || config.buildTitle({ customerName, jobReference, amount });
  const desc = config.buildDesc({ customerName, jobReference, summary: payload.summary || payload.desc });
  const subject = config.buildSubject({ customerName, jobReference, amount });

  let notification = null;
  try {
    notification = await prisma.notification.create({
      data: {
        role: 'ADMIN',
        title,
        desc,
        type: config.notifType,
        amount,
        link: relativeLink,
      },
    });
  } catch (err) {
    console.error('[notifyAdmins] Notification DB error:', err.message);
  }

  const recipient = await getAdminOperationsEmail();
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; color: #1e293b;">
      <h2 style="margin: 0 0 12px; color: #0B1F4D; font-size: 18px;">${escapeHtml(title)}</h2>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">${escapeHtml(desc)}</p>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 20px;">
        <tr><td style="padding: 6px 0; color: #64748b; width: 35%;">Customer Name:</td><td style="font-weight: 700; color: #0B1F4D;">${escapeHtml(customerName)}</td></tr>
        <tr><td style="padding: 6px 0; color: #64748b;">Job Reference:</td><td style="font-weight: 700; color: #0B1F4D;">${escapeHtml(jobReference)}</td></tr>
        ${amount ? `<tr><td style="padding: 6px 0; color: #64748b;">Amount:</td><td style="font-weight: 700; color: #059669;">${escapeHtml(amount)}</td></tr>` : ''}
      </table>
      <a href="${escapeHtml(secureLink)}" style="background: #0B1F4D; color: #ffffff; padding: 10px 20px; border-radius: 8px; font-weight: 700; text-decoration: none; display: inline-block; font-size: 13px;">Open in NJS Admin Portal &rarr;</a>
    </div>
  `;

  const sendFn = options.sendEmailFn || defaultSendEmail;
  let emailResult = { emailSent: false, error: null };
  try {
    emailResult = await sendFn({ to: recipient, subject, html });
  } catch (err) {
    emailResult = { emailSent: false, error: err.message };
  }

  return {
    notified: true,
    notificationCreated: Boolean(notification),
    notificationId: notification?.id || null,
    emailSent: Boolean(emailResult?.emailSent),
    recipient,
    subject,
    html,
  };
};
