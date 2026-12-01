import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import {
  buildEmailHeader,
  buildEmailFooter,
  getResend,
  handleUnconfiguredOrFailedEmail,
} from './emailService.js';
import { getActiveEmailProvider, maskSensitiveLinks } from './emailProvider.js';
import { renderAccreditationBadgesHtml } from '../utils/emailLogo.js';
import { STORAGE_ROOT, ensureDir, toRelativeStoragePath } from '../utils/fileStorage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ATTACHMENTS_BASE_DIR = path.resolve(__dirname, '../../data/email_attachments');
export const PROTECTED_ATTACHMENTS_DIR = path.join(STORAGE_ROOT, 'email-attachments');

export const ATTACHMENT_CATEGORIES = [
  { slug: 'level-2', label: 'Level 2 Home Survey', mappedSurveyTypes: 'Level 2 / Homebuyer Survey' },
  { slug: 'level-3', label: 'Level 3 Building Survey', mappedSurveyTypes: 'Level 3 / Building Survey' },
  { slug: 'valuation', label: 'Valuation', mappedSurveyTypes: 'RICS Valuation / Red Book Valuation' },
  { slug: 'damp', label: 'Damp & Defect Survey', mappedSurveyTypes: 'Damp & Timber / Defect Survey' },
  { slug: 'snagging', label: 'Snagging Report', mappedSurveyTypes: 'Snagging / New Build Inspection' },
  { slug: 'general', label: 'General (Fallback)', mappedSurveyTypes: 'All other survey types / Expert Witness' },
];

export const DEFAULT_STAGE_TEMPLATES = {
  STAGE_1_WELCOME: {
    stageKey: 'STAGE_1_WELCOME',
    name: 'Stage 1 — Enquiry Received (Welcome, No Price)',
    subject: 'Enquiry Received: {{service}} — {{propertyAddress}}',
    enabled: true,
    bodyHtml: `<p>Dear {{customerName}},</p>
<p>Thank you for contacting NJS Property Group regarding <strong>{{propertyAddress}}</strong> ({{service}}).</p>
<p><strong>Our RICS Registered Surveying Firm are reviewing your enquiry</strong> and assessing the property details so we can prepare an accurate, tailored fee proposal for you.</p>
<p>We have enclosed a short overview of the requested survey type and an example report where available so you can see what is covered.</p>
<p>You do not need to do anything right now — we will send your formal quotation shortly.</p>`,
  },
  STAGE_2_QUOTE_ISSUED: {
    stageKey: 'STAGE_2_QUOTE_ISSUED',
    name: 'Stage 2 — Quote Issued (With Fee & Portal Link)',
    subject: 'Your Survey Quotation: {{service}} — {{propertyAddress}}',
    enabled: true,
    bodyHtml: `<p>Dear {{customerName}},</p>
<p>We have now reviewed your request for <strong>{{propertyAddress}}</strong> ({{service}}) and confirmed our price is <strong>{{fee}}</strong> (including VAT where applicable).</p>
<p><strong>What happens next:</strong></p>
<ol>
  <li>Review your quotation and terms of engagement via the secure link below.</li>
  <li>Accept the quote, e-sign our Terms of Engagement, and complete payment by bank transfer.</li>
  <li>We will confirm your inspection appointment with your assigned surveyor.</li>
</ol>
<p style="text-align:center;margin:24px 0;"><a href="{{link}}" style="background:#2563EB;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Review &amp; Accept Your Quote</a></p>`,
  },
  STAGE_3_QUOTE_REMINDER: {
    stageKey: 'STAGE_3_QUOTE_REMINDER',
    name: 'Stage 3 — Optional Quote Follow-Up Reminder',
    subject: 'Reminder: Your Survey Quotation for {{propertyAddress}}',
    enabled: false,
    bodyHtml: `<p>Dear {{customerName}},</p>
<p>This is a polite reminder regarding your quotation of <strong>{{fee}}</strong> for {{service}} at <strong>{{propertyAddress}}</strong>.</p>
<p>If you would like to proceed or have any questions, please use your secure portal link below:</p>
<p style="text-align:center;margin:24px 0;"><a href="{{link}}" style="background:#2563EB;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">View Quotation</a></p>`,
  },
};

export function mapServiceToAttachmentSlug(serviceName = '') {
  const s = String(serviceName).toLowerCase().trim();
  if (ATTACHMENT_CATEGORIES.some((c) => c.slug === s)) return s;
  if (s.includes('level 3') || s.includes('building survey')) return 'level-3';
  if (s.includes('level 2') || s.includes('homebuyer')) return 'level-2';
  if (s.includes('valuation') || s.includes('red book')) return 'valuation';
  if (s.includes('damp') || s.includes('defect')) return 'damp';
  if (s.includes('snagging')) return 'snagging';
  return 'general';
}

export function stripAttachmentMentionWhenEmpty(bodyHtml = '', attachmentsCount = 0) {
  if (attachmentsCount > 0) return bodyHtml;
  return String(bodyHtml || '').replace(
    /<p[^>]*>[^<]*(?:enclosed|attached)[^<]*(?:example report|overview)[^<]*<\/p>/gi,
    ''
  );
}

export async function loadServiceAttachmentsAsync(serviceNameOrSlug) {
  const slug = mapServiceToAttachmentSlug(serviceNameOrSlug);
  const loaded = [];
  const seenNames = new Set();

  try {
    const dbRows = await prisma.stageEmailAttachment.findMany({
      where: { serviceSlug: slug },
      orderBy: { createdAt: 'asc' },
    });
    for (const row of dbRows) {
      const absPath = path.resolve(STORAGE_ROOT, row.storagePath);
      if (absPath.startsWith(path.resolve(STORAGE_ROOT)) && fs.existsSync(absPath)) {
        loaded.push({
          filename: row.originalName,
          content: fs.readFileSync(absPath),
        });
        seenNames.add(row.originalName.toLowerCase());
      }
    }
  } catch {
    // Fallback to filesystem if DB unavailable
  }

  const legacyDir = path.join(ATTACHMENTS_BASE_DIR, slug);
  if (fs.existsSync(legacyDir)) {
    const files = fs.readdirSync(legacyDir).filter((f) => f.toLowerCase().endsWith('.pdf'));
    for (const filename of files) {
      if (!seenNames.has(filename.toLowerCase())) {
        loaded.push({
          filename,
          content: fs.readFileSync(path.join(legacyDir, filename)),
        });
      }
    }
  }

  return loaded;
}

export function loadServiceAttachments(serviceName) {
  const slug = mapServiceToAttachmentSlug(serviceName);
  const dir = path.join(ATTACHMENTS_BASE_DIR, slug);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.pdf'));
  return files.map((filename) => ({
    filename,
    content: fs.readFileSync(path.join(dir, filename)),
  }));
}

export function renderTemplateStrict(templateStr, vars = {}, { allowFallback = false, fallbackValue = 'your survey enquiry' } = {}) {
  let out = String(templateStr || '');
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined && v !== null) {
      out = out.replaceAll(`{{${k}}}`, String(v));
    }
  }
  const unresolved = out.match(/\{\{[^}]+\}\}/g);
  if (unresolved && unresolved.length > 0) {
    if (allowFallback) {
      return out.replace(/\{\{[^}]+\}\}/g, fallbackValue);
    }
    throw ApiError.badRequest(`Unresolved template variable(s): ${[...new Set(unresolved)].join(', ')}`);
  }
  return out;
}

export async function ensureStageTemplatesSeeded() {
  const results = [];
  for (const def of Object.values(DEFAULT_STAGE_TEMPLATES)) {
    const existing = await prisma.emailTemplate.findUnique({ where: { stageKey: def.stageKey } });
    if (existing) {
      results.push(existing);
    } else {
      const created = await prisma.emailTemplate.create({ data: def });
      results.push(created);
    }
  }
  return results;
}

export async function getStageTemplate(stageKey) {
  const existing = await prisma.emailTemplate.findUnique({ where: { stageKey } });
  if (existing) return existing;
  const def = DEFAULT_STAGE_TEMPLATES[stageKey];
  if (!def) throw ApiError.notFound(`Unknown email template stageKey: ${stageKey}`);
  return prisma.emailTemplate.create({ data: def });
}

async function dispatchCustomerStageEmail({
  to,
  subject,
  bodyHtml,
  templateKey,
  dedupeKey,
  jobId = null,
  leadId = null,
  attachments = [],
}) {
  const existingLog = await prisma.emailLog.findUnique({ where: { dedupeKey } });
  if (existingLog) {
    return { sent: false, deduplicated: true, emailLogId: existingLog.id };
  }

  const wrappedHtml = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
      ${buildEmailHeader('NJS PROPERTY GROUP')}
      <div style="padding:26px;color:#1e293b;font-size:14px;line-height:1.6;">
        ${bodyHtml}
      </div>
      ${templateKey === 'STAGE_1_WELCOME' ? renderAccreditationBadgesHtml() : ''}
      ${buildEmailFooter()}
    </div>
  `;

  const resend = getResend();
  const from = process.env.EMAIL_FROM || 'NJS Property Group <info@njspropertygroup.com>';

  const maskedHtml = maskSensitiveLinks(wrappedHtml);
  const provider = getActiveEmailProvider();

  if (!resend) {
    await handleUnconfiguredOrFailedEmail({
      to,
      subject,
      html: wrappedHtml,
      jobId,
      isUnconfigured: true,
    });
    await prisma.emailLog.create({
      data: {
        jobId,
        leadId,
        recipientEmail: to,
        recipientRole: 'CUSTOMER',
        templateKey,
        dedupeKey,
        status: 'FAILED',
        provider,
        subject,
        htmlBody: maskedHtml,
        errorMessage: 'RESEND_API_KEY missing or invalid',
      },
    });
    return { sent: false, loggedFallback: true, attachmentsCount: attachments.length };
  }

  try {
    const resp = await resend.emails.send({
      from,
      to: [to],
      subject,
      html: wrappedHtml,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    await prisma.emailLog.create({
      data: {
        jobId,
        leadId,
        recipientEmail: to,
        recipientRole: 'CUSTOMER',
        templateKey,
        dedupeKey,
        status: 'SENT',
        provider,
        providerId: resp?.data?.id || null,
        subject,
        htmlBody: maskedHtml,
      },
    });
    return { sent: true, providerId: resp?.data?.id || null, attachmentsCount: attachments.length };
  } catch (err) {
    await handleUnconfiguredOrFailedEmail({
      to,
      subject,
      html: wrappedHtml,
      jobId,
      error: err.message,
    });
    await prisma.emailLog.create({
      data: {
        jobId,
        leadId,
        recipientEmail: to,
        recipientRole: 'CUSTOMER',
        templateKey,
        dedupeKey,
        status: 'FAILED',
        provider,
        subject,
        htmlBody: maskedHtml,
        errorMessage: err.message,
      },
    });
    return { sent: false, error: err.message, attachmentsCount: attachments.length };
  }
}

/**
 * Stage 1: Welcome / Enquiry Received (Customer ONLY, NO price, NO portal link, with per-service attachments)
 */
export async function sendStage1WelcomeEmail({ lead, force = false }) {
  if (!lead || !lead.clientEmail) return { skipped: true, reason: 'No recipient email' };
  if (lead.isHistorical && !force) return { skipped: true, reason: 'Historical import suppressed' };

  const tpl = await getStageTemplate('STAGE_1_WELCOME');
  if (!tpl.enabled && !force) return { skipped: true, reason: 'Template disabled' };

  const isLsd = lead.source === 'Local Surveyors Direct';
  const hasAddress = Boolean(String(lead.propertyAddress || '').trim());
  const isLsdMissingAddress = isLsd && (Boolean(lead.needsPropertyDetails) || !hasAddress);

  const vars = {
    customerName: lead.clientName || 'Client',
    propertyAddress: hasAddress
      ? [lead.propertyAddress, lead.postcode].filter(Boolean).join(', ')
      : isLsd
        ? 'your survey enquiry'
        : [lead.postcode].filter(Boolean).join(', '),
    service: lead.serviceType || (isLsd ? 'your survey enquiry' : 'RICS Property Survey'),
  };

  const subject = renderTemplateStrict(tpl.subject, vars, { allowFallback: isLsd });
  const rawBodyHtml = renderTemplateStrict(tpl.bodyHtml, vars, { allowFallback: isLsd });
  const attachments = await loadServiceAttachmentsAsync(lead.serviceType);
  let bodyHtml = stripAttachmentMentionWhenEmpty(rawBodyHtml, attachments.length);
  if (isLsdMissingAddress) {
    bodyHtml += `<p>To help us prepare an accurate quotation, please reply to <strong>info@njspropertygroup.com</strong> with the <strong>full property address</strong> and the <strong>survey type</strong> you require.</p>`;
  }
  const dedupeKey = force
    ? `STAGE_1_WELCOME:lead:${lead.id}:resend:${Date.now()}`
    : `STAGE_1_WELCOME:lead:${lead.id}`;

  return dispatchCustomerStageEmail({
    to: lead.clientEmail,
    subject,
    bodyHtml,
    templateKey: 'STAGE_1_WELCOME',
    dedupeKey,
    leadId: lead.id,
    attachments,
    ...(isLsdMissingAddress ? { replyTo: 'info@njspropertygroup.com' } : {}),
  });
}

/**
 * Stage 2: Quote Issued (Customer ONLY, stored fee + secure portal link)
 */
export async function sendStage2QuoteIssuedEmail({
  quote,
  to,
  clientName,
  propertyAddress,
  serviceType,
  quoteLink,
  isExplicitResend = false,
}) {
  if (!to || !quote) return { skipped: true, reason: 'Missing quote or recipient' };
  if (quote.isHistorical && !isExplicitResend) return { skipped: true, reason: 'Historical import suppressed' };

  const tpl = await getStageTemplate('STAGE_2_QUOTE_ISSUED');
  const vars = {
    customerName: clientName || 'Client',
    propertyAddress: propertyAddress || 'Subject Property',
    service: serviceType || 'RICS Home Survey',
    fee: `£${Number(quote.totalAmount).toFixed(2)}`,
    link: quoteLink,
  };

  const subject = renderTemplateStrict(tpl.subject, vars);
  const bodyHtml = renderTemplateStrict(tpl.bodyHtml, vars);
  const dedupeKey = isExplicitResend
    ? `STAGE_2_QUOTE_ISSUED:quote:${quote.id}:resend:${Date.now()}`
    : `STAGE_2_QUOTE_ISSUED:quote:${quote.id}`;

  return dispatchCustomerStageEmail({
    to,
    subject,
    bodyHtml,
    templateKey: 'STAGE_2_QUOTE_ISSUED',
    dedupeKey,
    jobId: quote.jobId || null,
    leadId: quote.leadId || null,
  });
}
