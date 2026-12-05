import fs from 'fs';
import { Resend } from 'resend';
import nodemailer from 'nodemailer';
import { prisma } from '../config/db.js';
import { logActivity } from './activityService.js';

let cachedTransporter = null;
let cachedTransporterKey = '';

function getOrCreateSmtpTransporter() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true';
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const key = `${host}|${port}|${secure}|${user}|${pass ? '1' : '0'}:${pass.length}`;

  if (cachedTransporter && cachedTransporterKey === key) {
    return cachedTransporter;
  }

  cachedTransporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 5,
    maxMessages: 100,
    host,
    port,
    secure,
    family: 4,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 120000,
    auth: user ? { user, pass } : undefined,
  });
  cachedTransporterKey = key;
  return cachedTransporter;
}

function normalizeAttachmentsForResend(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  const out = [];
  for (const att of attachments) {
    if (!att) continue;
    if (att.content) {
      out.push({ filename: att.filename || 'attachment.pdf', content: att.content });
    } else if (att.path && fs.existsSync(att.path)) {
      try {
        out.push({
          filename: att.filename || 'attachment.pdf',
          content: fs.readFileSync(att.path),
        });
      } catch {
        // skip unreadable attachment
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeAttachmentsForNodemailer(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  const out = attachments.filter((att) => att && (att.content || att.path));
  return out.length > 0 ? out : undefined;
}

/**
 * Mask sensitive tokens/passwords in stored HTML bodies so secrets are never persisted in EmailLog.
 */
export const maskSensitiveLinks = (html) => {
  if (!html) return html;
  return String(html)
    .replace(/([?&](?:token|activationToken|resetToken|password|secret)=)([^&"'\s<>]+)/gi, '$1***MASKED***')
    .replace(/(\/(?:activate|reset-password)\/)([A-Za-z0-9._-]{12,})/gi, '$1***MASKED***');
};

/**
 * Email Provider Abstraction (Resend or SMTP via env vars).
 * Allows switching to client SMTP without code changes:
 *   EMAIL_PROVIDER=smtp (or auto-detected if SMTP_HOST is set and EMAIL_PROVIDER !== 'resend')
 *   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM
 *   RESEND_API_KEY, EMAIL_FROM
 */
export const getActiveEmailProvider = () => {
  const explicit = (process.env.EMAIL_PROVIDER || '').toLowerCase().trim();
  if (explicit === 'smtp') return 'smtp';
  if (explicit === 'resend') return 'resend';
  if (process.env.SMTP_HOST) return 'smtp';
  return 'resend';
};

export const isEmailProviderConfigured = () => {
  const provider = getActiveEmailProvider();
  if (provider === 'smtp') {
    return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  }
  const key = (process.env.RESEND_API_KEY || '').trim();
  return Boolean(key && key.startsWith('re_') && key.length >= 12);
};

export const sendViaProvider = async ({
  from,
  to,
  subject,
  html,
  replyTo,
  attachments,
  jobId = null,
  leadId = null,
  templateKey = null,
  recipientRole = null,
  dedupeKey = null,
}) => {
  const provider = getActiveEmailProvider();
  const recipients = Array.isArray(to) ? to : [to];

  const writeLog = async (result) => {
    const resolvedTemplateKey = templateKey || 'GENERAL';
    const key =
      dedupeKey ||
      `${resolvedTemplateKey}:${recipients[0] || 'unknown'}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
    try {
      const createdLog = await prisma.emailLog.create({
        data: {
          jobId,
          leadId,
          recipientEmail: recipients[0] || 'unknown',
          recipientRole,
          templateKey: resolvedTemplateKey,
          dedupeKey: key,
          status: result.success ? 'SENT' : 'FAILED',
          provider: result.provider || provider,
          providerId: result.messageId || null,
          subject,
          htmlBody: maskSensitiveLinks(html),
          errorMessage: result.error || null,
        },
      });
      if (jobId || leadId) {
        await logActivity({
          jobId,
          leadId,
          type: resolvedTemplateKey === 'STAGE_1_WELCOME' ? 'WELCOME_EMAIL_SENT' : 'EMAIL_SENT',
          actorType: 'SYSTEM',
          summary: `Email (${resolvedTemplateKey}): ${subject}`,
          dedupeKey: `email-${createdLog.id}`,
          metadata: {
            emailLogId: createdLog.id,
            templateKey: resolvedTemplateKey,
            subject,
            recipientEmail: recipients[0] || 'unknown',
            emailStatus: createdLog.status,
          },
        }).catch(() => {});
      }
      return createdLog.id;
    } catch (dbErr) {
      if (dbErr?.code !== 'P2002') {
        console.error('[emailProvider EmailLog DB error]:', dbErr?.message || String(dbErr));
      }
      return null;
    }
  };

  const sendViaResend = async (fallbackReason = null) => {
    const key = (process.env.RESEND_API_KEY || '').trim();
    if (!key || !key.startsWith('re_') || key.length < 12) {
      const errMsg = fallbackReason
        ? `SMTP failed (${fallbackReason}); RESEND_API_KEY missing or invalid`
        : 'RESEND_API_KEY missing or invalid';
      const resObj = { success: false, provider: fallbackReason ? 'smtp' : 'not_configured', error: errMsg, messageId: null };
      const emailLogId = await writeLog(resObj);
      return { ...resObj, emailLogId };
    }
    try {
      const resend = new Resend(key);
      const resendAttachments = normalizeAttachmentsForResend(attachments);
      const res = await resend.emails.send({
        from,
        to: recipients,
        subject,
        html,
        reply_to: replyTo,
        ...(resendAttachments ? { attachments: resendAttachments } : {}),
      });
      if (res?.error) {
        const resObj = {
          success: false,
          provider: 'resend',
          error: res.error.message || JSON.stringify(res.error),
          messageId: null,
        };
        const emailLogId = await writeLog(resObj);
        return { ...resObj, emailLogId };
      }
      const resObj = { success: true, provider: 'resend', messageId: res?.data?.id || null, error: null };
      const emailLogId = await writeLog(resObj);
      return { ...resObj, emailLogId };
    } catch (err) {
      const resObj = { success: false, provider: 'resend', error: err?.message || 'Resend request failed', messageId: null };
      const emailLogId = await writeLog(resObj);
      return { ...resObj, emailLogId };
    }
  };

  if (provider === 'smtp') {
    if (!process.env.SMTP_HOST) {
      return await sendViaResend('SMTP_HOST is not configured');
    }
    try {
      const transporter = getOrCreateSmtpTransporter();
      const smtpAttachments = normalizeAttachmentsForNodemailer(attachments);
      const info = await transporter.sendMail({
        from: process.env.SMTP_FROM || from,
        to: recipients.join(', '),
        subject,
        html,
        replyTo,
        ...(smtpAttachments ? { attachments: smtpAttachments } : {}),
      });
      const resObj = { success: true, provider: 'smtp', messageId: info?.messageId || null, error: null };
      const emailLogId = await writeLog(resObj);
      return { ...resObj, emailLogId };
    } catch (smtpErr) {
      const safeErr = smtpErr?.message || 'SMTP send failed';
      console.error('[emailProvider SMTP error]:', safeErr);
      const resendKey = (process.env.RESEND_API_KEY || '').trim();
      const hasValidResendKey = Boolean(resendKey && resendKey.startsWith('re_') && resendKey.length >= 12);
      if (hasValidResendKey) {
        return await sendViaResend(safeErr);
      }
      const resObj = { success: false, provider: 'smtp', error: safeErr, messageId: null };
      const emailLogId = await writeLog(resObj);
      return { ...resObj, emailLogId };
    }
  }

  return await sendViaResend();
};
