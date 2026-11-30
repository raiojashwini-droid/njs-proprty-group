import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import {
  ATTACHMENT_CATEGORIES,
  PROTECTED_ATTACHMENTS_DIR,
  ensureStageTemplatesSeeded,
  loadServiceAttachmentsAsync,
  renderTemplateStrict,
  stripAttachmentMentionWhenEmpty,
} from '../services/twoStageEmailService.js';
import { getResend } from '../services/emailService.js';
import { STORAGE_ROOT, ensureDir, toRelativeStoragePath } from '../utils/fileStorage.js';

const SERVICE_SLUGS = ATTACHMENT_CATEGORIES.map((c) => c.slug);
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

function validateUploadedPdf(file) {
  if (!file || !file.buffer) {
    throw ApiError.badRequest('PDF file is required.');
  }
  if (file.size > MAX_ATTACHMENT_BYTES || file.buffer.length > MAX_ATTACHMENT_BYTES) {
    throw ApiError.badRequest('PDF file exceeds the 10 MB size limit.');
  }
  const header = file.buffer.subarray(0, 5).toString('utf8');
  if (header !== '%PDF-') {
    throw ApiError.badRequest('Only valid PDF files (%PDF-) are permitted.');
  }
}

function storeProtectedAttachmentFile(serviceSlug, file) {
  const dir = path.join(PROTECTED_ATTACHMENTS_DIR, serviceSlug);
  ensureDir(dir);
  const baseSafe = path.basename(file.originalname || 'attachment.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
  const originalName = baseSafe.toLowerCase().endsWith('.pdf') ? baseSafe : `${baseSafe}.pdf`;
  const storedName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${originalName}`;
  const absPath = path.join(dir, storedName);
  fs.writeFileSync(absPath, file.buffer);
  return {
    originalName,
    storedName,
    storagePath: toRelativeStoragePath(absPath),
    sizeBytes: file.buffer.length,
  };
}

export const listStageTemplates = async (req, res, next) => {
  try {
    const templates = await ensureStageTemplatesSeeded();
    return ApiResponse.success(res, { templates });
  } catch (err) {
    return next(err);
  }
};

export const updateStageTemplate = async (req, res, next) => {
  try {
    const { stageKey } = req.params;
    const { subject, bodyHtml, enabled } = req.body || {};
    await ensureStageTemplatesSeeded();

    const existing = await prisma.emailTemplate.findUnique({ where: { stageKey } });
    if (!existing) throw ApiError.notFound(`Template ${stageKey} not found`);

    const updated = await prisma.emailTemplate.update({
      where: { stageKey },
      data: {
        ...(subject !== undefined ? { subject: String(subject).trim() } : {}),
        ...(bodyHtml !== undefined ? { bodyHtml: String(bodyHtml) } : {}),
        ...(enabled !== undefined ? { enabled: Boolean(enabled) } : {}),
        updatedById: req.user.id,
      },
    });
    return ApiResponse.success(res, { template: updated }, 'Email template updated');
  } catch (err) {
    return next(err);
  }
};

export const testSendStageTemplate = async (req, res, next) => {
  try {
    const { stageKey } = req.params;
    const { serviceSlug = 'level-2', vars: customVars = {} } = req.body || {};
    await ensureStageTemplatesSeeded();
    const tpl = await prisma.emailTemplate.findUnique({ where: { stageKey } });
    if (!tpl) throw ApiError.notFound(`Template ${stageKey} not found`);

    const cat = ATTACHMENT_CATEGORIES.find((c) => c.slug === serviceSlug) || ATTACHMENT_CATEGORIES[0];
    const sampleVars = {
      customerName: req.user.name || 'Test Client',
      propertyAddress: '10 High Street, Ealing, W5 2AA',
      service: cat.label,
      fee: '£660.00',
      link: 'https://njspropertygroup.com/customer/my-quotations',
      ...customVars,
    };

    // Unresolved variables must block sending
    const renderedSubject = renderTemplateStrict(tpl.subject, sampleVars);
    const rawBody = renderTemplateStrict(tpl.bodyHtml, sampleVars);

    const attachments =
      stageKey === 'STAGE_1_WELCOME' ? await loadServiceAttachmentsAsync(cat.slug) : [];
    const renderedBody =
      stageKey === 'STAGE_1_WELCOME'
        ? stripAttachmentMentionWhenEmpty(rawBody, attachments.length)
        : rawBody;

    const resend = getResend();
    let dispatched = false;
    if (resend) {
      await resend.emails.send({
        from: process.env.EMAIL_FROM || 'NJS Property Group <info@njspropertygroup.com>',
        to: [req.user.email],
        subject: `[TEST] ${renderedSubject}`,
        html: renderedBody,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      dispatched = true;
    }

    return ApiResponse.success(res, {
      to: req.user.email,
      subject: renderedSubject,
      html: renderedBody,
      dispatched,
      serviceSlug: cat.slug,
      attachmentsCount: attachments.length,
      attachedFilenames: attachments.map((a) => a.filename),
    });
  } catch (err) {
    return next(err);
  }
};

export const listStageAttachments = async (req, res, next) => {
  try {
    const dbRows = await prisma.stageEmailAttachment.findMany({
      orderBy: [{ serviceSlug: 'asc' }, { createdAt: 'asc' }],
    });
    const bySlug = new Map();
    for (const row of dbRows) {
      if (!bySlug.has(row.serviceSlug)) bySlug.set(row.serviceSlug, []);
      bySlug.get(row.serviceSlug).push({
        id: row.id,
        serviceSlug: row.serviceSlug,
        originalName: row.originalName,
        sizeBytes: row.sizeBytes,
        createdAt: row.createdAt,
      });
    }

    const services = ATTACHMENT_CATEGORIES.map((cat) => {
      const files = bySlug.get(cat.slug) || [];
      return {
        slug: cat.slug,
        label: cat.label,
        mappedSurveyTypes: cat.mappedSurveyTypes,
        files,
        hasAttachments: files.length > 0,
        warning:
          files.length === 0
            ? 'Welcome emails for this survey type will be sent without attachments'
            : null,
      };
    });

    return ApiResponse.success(res, { services, maxSizeBytes: MAX_ATTACHMENT_BYTES });
  } catch (err) {
    return next(err);
  }
};

export const uploadStageAttachment = async (req, res, next) => {
  try {
    const { serviceSlug } = req.params;
    if (!SERVICE_SLUGS.includes(serviceSlug)) {
      throw ApiError.badRequest(`Invalid service slug. Allowed: ${SERVICE_SLUGS.join(', ')}`);
    }
    validateUploadedPdf(req.file);

    const stored = storeProtectedAttachmentFile(serviceSlug, req.file);
    const record = await prisma.stageEmailAttachment.create({
      data: {
        serviceSlug,
        originalName: stored.originalName,
        storedName: stored.storedName,
        storagePath: stored.storagePath,
        sizeBytes: stored.sizeBytes,
        mimeType: 'application/pdf',
        uploadedById: req.user?.id || null,
      },
    });

    return ApiResponse.created(
      res,
      {
        attachment: {
          id: record.id,
          serviceSlug: record.serviceSlug,
          originalName: record.originalName,
          sizeBytes: record.sizeBytes,
          createdAt: record.createdAt,
        },
        filename: record.originalName,
      },
      'Attachment uploaded to protected storage'
    );
  } catch (err) {
    return next(err);
  }
};

export const replaceStageAttachment = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) throw ApiError.badRequest('Invalid attachment ID.');
    const existing = await prisma.stageEmailAttachment.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Attachment not found.');

    validateUploadedPdf(req.file);
    const stored = storeProtectedAttachmentFile(existing.serviceSlug, req.file);

    const oldAbs = path.resolve(STORAGE_ROOT, existing.storagePath);
    if (oldAbs.startsWith(path.resolve(STORAGE_ROOT)) && fs.existsSync(oldAbs)) {
      fs.unlinkSync(oldAbs);
    }

    const updated = await prisma.stageEmailAttachment.update({
      where: { id },
      data: {
        originalName: stored.originalName,
        storedName: stored.storedName,
        storagePath: stored.storagePath,
        sizeBytes: stored.sizeBytes,
        uploadedById: req.user?.id || null,
      },
    });

    return ApiResponse.success(res, { attachment: updated }, 'Attachment replaced');
  } catch (err) {
    return next(err);
  }
};

export const deleteStageAttachment = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) throw ApiError.badRequest('Invalid attachment ID.');
    const existing = await prisma.stageEmailAttachment.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Attachment not found.');

    const absPath = path.resolve(STORAGE_ROOT, existing.storagePath);
    if (absPath.startsWith(path.resolve(STORAGE_ROOT)) && fs.existsSync(absPath)) {
      fs.unlinkSync(absPath);
    }

    await prisma.stageEmailAttachment.delete({ where: { id } });
    return ApiResponse.success(res, { id }, 'Attachment deleted');
  } catch (err) {
    return next(err);
  }
};

export const downloadStageAttachment = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) throw ApiError.badRequest('Invalid attachment ID.');
    const existing = await prisma.stageEmailAttachment.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Attachment not found.');

    const absPath = path.resolve(STORAGE_ROOT, existing.storagePath);
    if (!absPath.startsWith(path.resolve(STORAGE_ROOT)) || !fs.existsSync(absPath)) {
      throw ApiError.notFound('Attachment file missing from protected storage.');
    }

    const isInline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${isInline ? 'inline' : 'attachment'}; filename="${existing.originalName}"`
    );
    return res.sendFile(absPath);
  } catch (err) {
    return next(err);
  }
};
