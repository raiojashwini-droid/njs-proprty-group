import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { sendWebsiteEnquiryNotificationEmail, sendQuoteProposalEmail } from '../services/emailService.js';
import { ensureCustomerUser } from '../services/customerUserService.js';
import { normalizeLeadStatus } from '../utils/jobStages.js';
import { DASHBOARD_COUNTER_WHERE } from '../utils/dashboardDefinitions.js';
import { generateLeadReference, generateInvoiceNumber, generateTermReference } from '../utils/references.js';
import {
  parseLsdEmailText,
  parseLsdCsvText,
  ingestNormalizedLsdLead,
} from '../services/lsdIngestionService.js';

/**
 * Superadmin Menu 5: CRM & Leads (Leads, Call Notes, Complaints Log)
 */
export const getCrmAndLeads = async (req, res, next) => {
  try {
    const { status, source, search, dashboardFilter } = req.query;
    const where = {};

    if (dashboardFilter && DASHBOARD_COUNTER_WHERE[dashboardFilter]?.entity === 'lead') {
      Object.assign(where, DASHBOARD_COUNTER_WHERE[dashboardFilter].where);
    }
    if (status) where.status = normalizeLeadStatus(status);
    if (source) where.source = source.toUpperCase();
    if (search) {
      where.OR = [
        { clientName: { contains: search } },
        { clientEmail: { contains: search } },
        { propertyAddress: { contains: search } },
        { postcode: { contains: search } },
        { reference: { contains: search } },
      ];
    }

    const leads = await prisma.lead.findMany({
      where,
      include: {
        company: { select: { id: true, name: true, branchName: true } },
        callLogs: { orderBy: { callTime: 'desc' } },
        complaints: { orderBy: { createdAt: 'desc' } },
        quotes: true,
        jobs: { select: { id: true, reference: true }, take: 1, orderBy: { createdAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const mappedLeads = leads.map((lead) => {
      let fee = lead.estimatedValue;
      if (!fee && lead.quotes?.length > 0 && lead.quotes[0].totalAmount) {
        fee = lead.quotes[0].totalAmount;
      }
      return {
        ...lead,
        estimatedValue: fee ? parseFloat(fee) : null,
      };
    });

    return ApiResponse.success(res, { leads: mappedLeads, total: mappedLeads.length });
  } catch (error) {
    next(error);
  }
};

export const markLeadViewed = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) throw ApiError.badRequest('Invalid lead ID');
    const existing = await prisma.lead.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Lead not found');

    const lead = existing.viewedAt
      ? existing
      : await prisma.lead.update({
          where: { id },
          data: { viewedAt: new Date(), viewedById: req.user.id },
        });
    return ApiResponse.success(res, { lead });
  } catch (error) {
    return next(error);
  }
};

export const getCrmMetrics = async (req, res, next) => {
  try {
    const [totalLeads, convertedLeads, newLeads] = await Promise.all([
      prisma.lead.count(),
      prisma.lead.count({ where: { status: 'CONVERTED' } }),
      prisma.lead.count({ where: { status: 'NEW' } }),
    ]);

    const conversionRate = totalLeads > 0 ? ((convertedLeads / totalLeads) * 100).toFixed(1) : 0;

    return ApiResponse.success(res, {
      inboundLeads: totalLeads,
      converted: convertedLeads,
      conversionRate: `${conversionRate}%`,
      newLeads,
    });
  } catch (error) {
    next(error);
  }
};

export const createLead = async (req, res, next) => {
  try {
    const {
      clientName,
      clientEmail,
      clientPhone,
      propertyAddress,
      postcode,
      serviceType = 'RICS Level 2 Home Survey',
      propertyType,
      estimatedValue,
      source = 'WEBSITE',
      companyId,
    } = req.body;

    if (!clientName || !clientEmail || !propertyAddress || !postcode) {
      throw ApiError.badRequest('Client name, email, property address and postcode are required');
    }

    const isLsd = String(source || '').toUpperCase().includes('LSD') || String(source || '').toUpperCase().includes('LOCAL');
    const prefix = isLsd ? 'LSD' : 'NJS';
    const reference = await generateLeadReference(prefix);

    const lead = await prisma.lead.create({
      data: {
        reference,
        clientName,
        clientEmail: clientEmail.toLowerCase(),
        clientPhone,
        propertyAddress,
        postcode: postcode.toUpperCase(),
        serviceType,
        propertyType,
        estimatedValue: estimatedValue ? parseFloat(estimatedValue) : null,
        source: source.toUpperCase(),
        companyId: companyId ? parseInt(companyId) : null,
        status: 'NEW',
      },
    });

    // Ensure customer account is provisioned in DB users table (Status: PENDING)
    await ensureCustomerUser({
      email: clientEmail,
      name: clientName,
      phone: clientPhone,
    }).catch((e) => console.error('[ensureCustomerUser lead error]:', e.message));

    return ApiResponse.created(res, { lead }, 'CRM lead captured');
  } catch (error) {
    next(error);
  }
};

export const updateLeadStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, estimatedValue } = req.body;
    const numId = Number(id);

    const where = !isNaN(numId) && String(numId) === String(id) ? { id: numId } : { reference: String(id) };

    const updateData = {};
    if (status) updateData.status = normalizeLeadStatus(status);
    if (estimatedValue !== undefined && !isNaN(Number(estimatedValue))) {
      updateData.estimatedValue = parseFloat(estimatedValue);
    } else if (status && (status.toUpperCase() === 'CONVERTED' || status.toUpperCase() === 'QUOTED' || status.toUpperCase() === 'QUOTE_SENT')) {
      const existingLead = await prisma.lead.findUnique({ where, include: { quotes: true } });
      if (!existingLead?.estimatedValue) {
        updateData.estimatedValue = existingLead?.quotes?.[0]?.totalAmount || null;
      }
    }

    const lead = await prisma.lead.update({
      where,
      data: updateData,
    });

    const upperStatus = normalizeLeadStatus(status);

    // 2. If status is CONVERTED (e.g. Admin clicked "Convert to Won Job"), create prisma.job, term & invoice
    if (upperStatus === 'CONVERTED') {
      try {
        const existingJob = await prisma.job.findFirst({
          where: { leadId: lead.id },
        });

        let jobId = existingJob?.id;
        if (!existingJob) {
          const jobRef = lead.reference?.startsWith('NJS-')
            ? lead.reference.replace('NJS-', 'JOB-')
            : `JOB-2026-${lead.id}`;

          const newJob = await prisma.job.create({
            data: {
              reference: jobRef,
              clientName: lead.clientName,
              clientEmail: lead.clientEmail,
              clientPhone: lead.clientPhone,
              propertyAddress: lead.propertyAddress,
              postcode: lead.postcode,
              serviceType: lead.serviceType,
              stage: 'QUOTE_ACCEPTED',
              leadId: lead.id,
            },
          });
          jobId = newJob.id;
        } else if (existingJob.stage === 'QUOTE') {
          await prisma.job.update({
            where: { id: existingJob.id },
            data: { stage: 'ACCEPTED' },
          });
        }

        // Ensure terms record exists
        if (jobId) {
          const existingTerm = await prisma.term.findFirst({ where: { jobId } });
          if (!existingTerm) {
            try {
              await prisma.term.create({
                data: {
                  reference: `TRM-2026-${jobId}`,
                  jobId,
                  clientName: lead.clientName,
                  clientEmail: lead.clientEmail,
                  documentTitle: `${lead.serviceType} Terms of Engagement`,
                  content: 'RICS Standard Terms of Engagement',
                  signed: false,
                },
              });
            } catch (termErr) {
              console.error('[crmAndLeadsController] Failed to create terms on lead won:', termErr.message);
            }
          }

          // Ensure invoice record exists
          const existingInvoice = await prisma.invoice.findFirst({ where: { jobId } });
          const total = lead.estimatedValue ? Number(lead.estimatedValue) : null;
          if (!existingInvoice && total && total > 0) {
            const subtotal = Math.round((total / 1.2) * 100) / 100;
            const vat = Math.round((total - subtotal) * 100) / 100;
            try {
              await prisma.invoice.create({
                data: {
                  invoiceNumber: await generateInvoiceNumber(),
                  jobId,
                  clientName: lead.clientName,
                  clientEmail: lead.clientEmail,
                  subtotal,
                  vatAmount: vat,
                  total,
                  status: 'PENDING',
                },
              });
            } catch (invErr) {
              console.error('[crmAndLeadsController] Failed to create invoice on lead won:', invErr.message);
            }
          }
        }
      } catch (cErr) {
        console.warn('[updateLeadStatus] convert to job warning:', cErr.message);
      }
    }

    return ApiResponse.success(res, { lead }, `Lead status updated to ${status}`);
  } catch (error) {
    next(error);
  }
};

// Client Requirement #1: Call Notes
export const addCallLog = async (req, res, next) => {
  try {
    const { leadId, jobId, callerName, summary, durationMinutes } = req.body;

    if (!summary || !callerName) {
      throw ApiError.badRequest('Caller name and call summary are required');
    }

    const callLog = await prisma.callLog.create({
      data: {
        leadId: leadId ? parseInt(leadId) : null,
        jobId: jobId ? parseInt(jobId) : null,
        callerName,
        summary,
        durationMinutes: durationMinutes ? parseInt(durationMinutes) : null,
        handlerName: req.user.name,
      },
    });

    return ApiResponse.created(res, { callLog }, 'Call log appended');
  } catch (error) {
    next(error);
  }
};

// Client Requirement #1: Dedicated Complaints Log
export const addComplaint = async (req, res, next) => {
  try {
    const { leadId, jobId, title, description, severity = 'MEDIUM', category = 'GENERAL' } = req.body;

    if (!title || !description) {
      throw ApiError.badRequest('Complaint title and description are required');
    }

    const complaint = await prisma.complaintLog.create({
      data: {
        leadId: leadId ? parseInt(leadId) : null,
        jobId: jobId ? parseInt(jobId) : null,
        title,
        category: String(category || 'GENERAL').toUpperCase().trim(),
        description,
        severity: severity.toUpperCase(),
        status: 'OPEN',
      },
    });

    return ApiResponse.created(res, { complaint }, 'Complaint registered');
  } catch (error) {
    next(error);
  }
};

export const resolveComplaint = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { resolutionNotes } = req.body;
    const complaintId = parseInt(id);

    const complaint = await prisma.complaintLog.update({
      where: { id: complaintId },
      data: {
        status: 'RESOLVED',
        resolutionNotes,
        resolvedAt: new Date(),
      },
    });

    return ApiResponse.success(res, { complaint }, 'Complaint marked as resolved');
  } catch (error) {
    next(error);
  }
};

const verifyLsdSecret = (req) => {
  const configuredSecret = process.env.LSD_WEBHOOK_SECRET || process.env.LSD_INBOUND_EMAIL_SECRET;
  const providedSecret =
    req.headers['x-lsd-secret'] ||
    req.headers['x-webhook-secret'] ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : req.headers.authorization);

  if (!configuredSecret || !providedSecret || providedSecret !== configuredSecret) {
    throw ApiError.unauthorized('Invalid or missing LSD webhook security secret.');
  }
};

/**
 * Webhook / Intake for Local Surveyors Direct (LSD) Leads
 * Endpoint: POST /api/v1/crm-and-leads/lsd
 */
export const ingestLsdLead = async (req, res, next) => {
  try {
    verifyLsdSecret(req);
    const result = await ingestNormalizedLsdLead(req.body || {}, { ingestionChannel: 'Webhook' });

    if (result.duplicate) {
      return ApiResponse.success(
        res,
        {
          lead: result.lead,
          duplicate: true,
          duplicateReason: result.duplicateReason,
          reference: result.reference,
        },
        result.duplicateReason || 'Duplicate LSD enquiry detected. Existing lead preserved.'
      );
    }

    return ApiResponse.created(
      res,
      {
        lead: result.lead,
        duplicate: false,
        reference: result.reference,
        source: 'Local Surveyors Direct',
        emailSent: Boolean(result.notification?.emailSent),
      },
      'LSD lead ingested successfully and admin notified'
    );
  } catch (error) {
    next(error);
  }
};

/**
 * Inbound Email Webhook for Local Surveyors Direct (LSD) notification emails
 * Endpoint: POST /api/v1/crm-and-leads/lsd/email
 */
export const ingestLsdEmail = async (req, res, next) => {
  try {
    verifyLsdSecret(req);
    const rawEmail = req.body?.text || req.body?.body || req.body?.html || req.body?.rawText || '';
    if (!String(rawEmail).trim()) {
      throw ApiError.badRequest('Email text/body is required');
    }

    const parsed = parseLsdEmailText(rawEmail);
    const result = await ingestNormalizedLsdLead(parsed, { ingestionChannel: 'Email' });

    if (result.duplicate) {
      return ApiResponse.success(
        res,
        {
          lead: result.lead,
          duplicate: true,
          duplicateReason: result.duplicateReason,
          reference: result.reference,
        },
        result.duplicateReason || 'Duplicate LSD email enquiry detected.'
      );
    }

    return ApiResponse.created(
      res,
      {
        lead: result.lead,
        duplicate: false,
        reference: result.reference,
        source: 'Local Surveyors Direct',
      },
      'LSD email ingested successfully and admin notified'
    );
  } catch (error) {
    next(error);
  }
};

/**
 * Admin Manual Import from LSD Email Paste or CSV Upload/Paste
 * Endpoint: POST /api/v1/crm-and-leads/lsd/import (ADMIN only)
 */
export const importLsdAdmin = async (req, res, next) => {
  try {
    const { mode = 'email', rawText = '' } = req.body || {};
    if (!String(rawText).trim()) {
      throw ApiError.badRequest('Please paste LSD email text or CSV content to import');
    }

    const items =
      String(mode).toLowerCase() === 'csv'
        ? parseLsdCsvText(rawText)
        : [parseLsdEmailText(rawText)];

    const created = [];
    const duplicates = [];
    const errors = [];

    for (let idx = 0; idx < items.length; idx += 1) {
      try {
        const result = await ingestNormalizedLsdLead(items[idx], {
          ingestionChannel: String(mode).toLowerCase() === 'csv' ? 'Admin CSV' : 'Admin Email Import',
        });
        if (result.duplicate) {
          duplicates.push({
            row: idx + 1,
            reference: result.reference,
            reason: result.duplicateReason,
            lead: result.lead,
          });
        } else {
          created.push({
            row: idx + 1,
            reference: result.reference,
            lead: result.lead,
          });
        }
      } catch (err) {
        errors.push({
          row: idx + 1,
          error: err.message || 'Invalid row',
        });
      }
    }

    return ApiResponse.success(
      res,
      {
        created,
        duplicates,
        errors,
        summary: {
          createdCount: created.length,
          duplicateCount: duplicates.length,
          errorCount: errors.length,
        },
      },
      `Processed ${items.length} LSD record(s): ${created.length} created, ${duplicates.length} duplicate(s) flagged, ${errors.length} error(s).`
    );
  } catch (error) {
    next(error);
  }
};

export const deleteLead = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (typeof id === 'string' && id.includes('@')) {
      const cleanEmail = id.toLowerCase().trim();
      const emailLeads = await prisma.lead.findMany({ where: { clientEmail: cleanEmail }, select: { id: true } });
      if (emailLeads.length === 0) {
        return ApiResponse.success(res, { deleted: 0 }, `No leads found matching email: ${cleanEmail}`);
      }
      for (const el of emailLeads) {
        try {
          await prisma.$transaction([
            prisma.callLog.deleteMany({ where: { leadId: el.id } }),
            prisma.complaintLog.deleteMany({ where: { leadId: el.id } }),
            prisma.quote.deleteMany({ where: { leadId: el.id } }),
            prisma.job.updateMany({ where: { leadId: el.id }, data: { leadId: null } }),
            prisma.lead.delete({ where: { id: el.id } }),
          ]);
        } catch (delErr) {
          console.error(`[crmAndLeadsController] Failed to delete lead ${el.id}:`, delErr.message);
          throw delErr;
        }
      }
      return ApiResponse.success(res, null, 'Leads removed successfully');
    }

    const numId = parseInt(id, 10);
    const where = !isNaN(numId) && String(numId) === String(id)
      ? { OR: [{ id: numId }, { reference: String(id) }] }
      : { reference: String(id) };

    const targetLead = await prisma.lead.findFirst({ where });
    if (!targetLead) {
      throw ApiError.notFound(`Lead not found for deletion: ${id}`);
    }

    try {
      await prisma.$transaction([
        prisma.callLog.deleteMany({ where: { leadId: targetLead.id } }),
        prisma.complaintLog.deleteMany({ where: { leadId: targetLead.id } }),
        prisma.quote.deleteMany({ where: { leadId: targetLead.id } }),
        prisma.job.updateMany({ where: { leadId: targetLead.id }, data: { leadId: null } }),
        prisma.lead.delete({ where: { id: targetLead.id } }),
      ]);
    } catch (delErr) {
      console.error('[crmAndLeadsController] Failed to delete lead and cascade records:', delErr.message);
      throw delErr;
    }

    return ApiResponse.success(res, null, 'Lead deleted successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * Aggregated Client File for Admin Portal
 * GET /api/v1/crm-and-leads/client-file?leadId=...&jobId=...&email=...
 */
export const getClientFile = async (req, res, next) => {
  try {
    const { leadId, jobId, email } = req.query;
    const parsedLeadId = leadId ? parseInt(leadId, 10) : null;
    const parsedJobId = jobId ? parseInt(jobId, 10) : null;
    let resolvedEmail = email ? String(email).toLowerCase().trim() : null;

    if (!resolvedEmail && parsedJobId && !Number.isNaN(parsedJobId)) {
      const j = await prisma.job.findUnique({
        where: { id: parsedJobId },
        select: { clientEmail: true },
      });
      if (j?.clientEmail) resolvedEmail = j.clientEmail.toLowerCase().trim();
    }

    if (!resolvedEmail && parsedLeadId && !Number.isNaN(parsedLeadId)) {
      const l = await prisma.lead.findUnique({
        where: { id: parsedLeadId },
        select: { clientEmail: true },
      });
      if (l?.clientEmail) resolvedEmail = l.clientEmail.toLowerCase().trim();
    }

    if (!resolvedEmail && !parsedLeadId && !parsedJobId) {
      throw ApiError.badRequest('Provide leadId, jobId, or email to load client file');
    }

    const leadWhere = resolvedEmail
      ? { clientEmail: resolvedEmail }
      : { id: parsedLeadId || -1 };
    const jobWhere = resolvedEmail
      ? { clientEmail: resolvedEmail }
      : { id: parsedJobId || -1 };

    const [leads, jobs, user] = await Promise.all([
      prisma.lead.findMany({
        where: leadWhere,
        include: {
          quotes: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.job.findMany({
        where: jobWhere,
        include: {
          surveyor: { select: { id: true, name: true } },
          quotes: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'desc' },
          },
          terms: {
            select: {
              id: true,
              reference: true,
              documentTitle: true,
              signed: true,
              signedAt: true,
              templateId: true,
              templateVersion: true,
            },
            orderBy: { createdAt: 'desc' },
          },
          invoices: {
            select: {
              id: true,
              invoiceNumber: true,
              subtotal: true,
              vatAmount: true,
              total: true,
              status: true,
              bacsReference: true,
              paidAt: true,
            },
            orderBy: { createdAt: 'desc' },
          },
          documents: {
            select: {
              id: true,
              type: true,
              originalName: true,
              mime: true,
              size: true,
              visibleToCustomer: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      resolvedEmail
        ? prisma.user.findUnique({
            where: { email: resolvedEmail },
            select: { id: true, name: true, email: true, phone: true, status: true },
          })
        : Promise.resolve(null),
    ]);

    const leadIds = [...new Set([...(parsedLeadId ? [parsedLeadId] : []), ...leads.map((l) => l.id)])];
    const jobIds = [...new Set([...(parsedJobId ? [parsedJobId] : []), ...jobs.map((j) => j.id)])];

    const logOr = [];
    if (leadIds.length) logOr.push({ leadId: { in: leadIds } });
    if (jobIds.length) logOr.push({ jobId: { in: jobIds } });

    const [callLogs, complaints, messages] = await Promise.all([
      logOr.length
        ? prisma.callLog.findMany({ where: { OR: logOr }, orderBy: { callTime: 'desc' } })
        : Promise.resolve([]),
      logOr.length
        ? prisma.complaintLog.findMany({ where: { OR: logOr }, orderBy: { createdAt: 'desc' } })
        : Promise.resolve([]),
      jobIds.length || user?.id
        ? prisma.message.findMany({
            where: {
              OR: [
                ...(jobIds.length ? [{ jobId: { in: jobIds } }] : []),
                ...(user?.id ? [{ senderId: user.id }] : []),
              ],
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
          })
        : Promise.resolve([]),
    ]);

    const quoteMap = new Map();
    for (const q of [...leads.flatMap((l) => l.quotes || []), ...jobs.flatMap((j) => j.quotes || [])]) {
      if (!quoteMap.has(q.id)) {
        quoteMap.set(q.id, {
          ...q,
          baseFee: Number(q.baseFee),
          vatRate: Number(q.vatRate),
          vatAmount: Number(q.vatAmount),
          totalAmount: Number(q.totalAmount),
        });
      }
    }

    const primaryLead = leads[0] || null;
    const primaryJob = jobs[0] || null;

    return ApiResponse.success(res, {
      client: {
        name: user?.name || primaryJob?.clientName || primaryLead?.clientName || 'Client',
        email: resolvedEmail || primaryJob?.clientEmail || primaryLead?.clientEmail || '',
        phone: user?.phone || primaryJob?.clientPhone || primaryLead?.clientPhone || '',
        status: user?.status || null,
      },
      leads,
      jobs,
      quotes: [...quoteMap.values()],
      callLogs,
      complaints,
      messages,
      documents: jobs.flatMap((j) => j.documents || []),
    });
  } catch (error) {
    next(error);
  }
};

