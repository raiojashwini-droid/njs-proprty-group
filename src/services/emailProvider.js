import { Resend } from 'resend';
import nodemailer from 'nodemailer';
import { prisma } from '../config/db.js';
import { logActivity } from './activityService.js';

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
    if (!templateKey && !dedupeKey) return;
    const key = dedupeKey || `${templateKey}:${recipients[0]}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
    try {
      const createdLog = await prisma.emailLog.create({
        data: {
          jobId,
          leadId,
          recipientEmail: recipients[0] || 'unknown',
          recipientRole,
          templateKey: templateKey || 'GENERAL',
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
          type: templateKey === 'STAGE_1_WELCOME' ? 'WELCOME_EMAIL_SENT' : 'EMAIL_SENT',
          actorType: 'SYSTEM',
          summary: `Email (${templateKey || 'GENERAL'}): ${subject}`,
          dedupeKey: `email-${createdLog.id}`,
          metadata: {
            emailLogId: createdLog.id,
            templateKey: templateKey || 'GENERAL',
            subject,
            recipientEmail: recipients[0] || 'unknown',
            emailStatus: createdLog.status,
          },
        }).catch(() => {});
      }
    } catch {
      // ignore duplicate dedupeKey
    }
  };

  if (provider === 'smtp') {
    if (!process.env.SMTP_HOST) {
      return { success: false, provider: 'smtp', error: 'SMTP_HOST is not configured', messageId: null };
    }
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' }
        : undefined,
    });
    const info = await transporter.sendMail({
      from: process.env.SMTP_FROM || from,
      to: recipients.join(', '),
      subject,
      html,
      replyTo,
      attachments,
    });
    const resObj = { success: true, provider: 'smtp', messageId: info?.messageId || null, error: null };
    await writeLog(resObj);
    return resObj;
  }

  const key = (process.env.RESEND_API_KEY || '').trim();
  if (!key || !key.startsWith('re_') || key.length < 12) {
    const resObj = { success: false, provider: 'not_configured', error: 'RESEND_API_KEY missing or invalid', messageId: null };
    await writeLog(resObj);
    return resObj;
  }
  try {
    const resend = new Resend(key);
    const res = await resend.emails.send({
      from,
      to: recipients,
      subject,
      html,
      reply_to: replyTo,
      attachments,
    });
    if (res?.error) {
      const resObj = { success: false, provider: 'resend', error: res.error.message || JSON.stringify(res.error), messageId: null };
      await writeLog(resObj);
      return resObj;
    }
    const resObj = { success: true, provider: 'resend', messageId: res?.data?.id || null, error: null };
    await writeLog(resObj);
    return resObj;
  } catch (err) {
    const resObj = { success: false, provider: 'resend', error: err?.message || 'Resend request failed', messageId: null };
    await writeLog(resObj);
    return resObj;
  }
};
