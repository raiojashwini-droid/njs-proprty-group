import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { sendReportReadyEmail } from '../services/emailService.js';
import { buildDocumentDownloadUrl } from '../utils/fileStorage.js';
import { getAnalyticsSummary } from '../services/analyticsService.js';
import { scheduleReviewInvitation } from '../services/trustpilotService.js';

/**
 * Superadmin Menu 10: Reports & Analytics (RICS Final Reports, QA Audit, Metrics)
 */
export const getReportsAndAnalytics = async (req, res, next) => {
  try {
    const { status, surveyorId, search } = req.query;

    const where = {
      stage: { in: ['INSPECTED', 'DRAFTING', 'QA_REVIEW', 'COMPLETE'] },
    };

    if (surveyorId) where.surveyorId = parseInt(surveyorId);
    if (search) {
      where.OR = [
        { reference: { contains: search } },
        { clientName: { contains: search } },
        { propertyAddress: { contains: search } },
      ];
    }

    const rawReports = await prisma.job.findMany({
      where,
      select: {
        id: true,
        reference: true,
        serviceType: true,
        propertyAddress: true,
        postcode: true,
        clientName: true,
        clientEmail: true,
        stage: true,
        inspectionDate: true,
        reportPdfUrl: true,
        reportGeneratedAt: true,
        qaApprovedBy: true,
        qaApprovedAt: true,
        surveyor: {
          select: { id: true, name: true, surveyorProfile: true },
        },
        reportVersions: {
          orderBy: { version: 'desc' },
          select: {
            id: true,
            version: true,
            status: true,
            reviewNotes: true,
            submittedAt: true,
            reviewedAt: true,
            releasedAt: true,
            document: { select: { id: true, originalName: true, size: true } },
            submittedBy: { select: { id: true, name: true } },
            reviewedBy: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const reports = rawReports.map((r) => {
      const isInvoiceMismatch = /njs_vat_invoice|vat_invoice|inv-\d+/i.test(String(r.reportPdfUrl || ''));
      return {
        ...r,
        needsAttention: isInvoiceMismatch,
        attentionReason: isInvoiceMismatch
          ? 'reportPdfUrl points to a VAT invoice file instead of a survey report'
          : null,
      };
    });

    return ApiResponse.success(res, { reports, total: reports.length });
  } catch (error) {
    next(error);
  }
};

export const getReportsMetrics = async (req, res, next) => {
  try {
    const { from, to } = req.query || {};
    const summary = await getAnalyticsSummary({ from, to });

    const breakdown = summary.revenueByService.map((r) => ({
      discipline: r.service,
      jobs: summary.totalJobs,
      amount: `£${Number(r.total).toLocaleString()}`,
      percentage: Math.round(r.percentage),
    }));

    return ApiResponse.success(res, {
      completedReports: summary.completedReports,
      settledRevenue: `£${summary.totalRevenue.toLocaleString()}`,
      totalPaidRaw: summary.totalRevenue,
      totalRevenue: summary.totalRevenue,
      turnaroundTime: summary.avgTurnaroundHours !== null ? `${summary.avgTurnaroundHours} Hours` : '—',
      conversionRate: summary.conversionFunnel.conversionRate,
      pendingQaReview: summary.pendingQaReview,
      breakdown,
      totalJobs: summary.totalJobs,
      summary,
    });
  } catch (error) {
    next(error);
  }
};

export const approveQaReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { versionId, releaseNow = true } = req.body || {};
    const jobId = parseInt(id, 10);

    const existing = await prisma.job.findFirst({
      where: {
        OR: [
          ...(!isNaN(jobId) ? [{ id: jobId }] : []),
          { reference: String(id) },
        ],
      },
    });
    if (!existing) {
      throw ApiError.notFound(`Job #${id} not found`);
    }

    // Resolve target ReportVersion (specific versionId or latest SUBMITTED/DRAFT/QA_APPROVED)
    let targetVersion = null;
    if (versionId) {
      targetVersion = await prisma.reportVersion.findFirst({
        where: { id: parseInt(versionId, 10), jobId: existing.id },
      });
    } else {
      targetVersion = await prisma.reportVersion.findFirst({
        where: {
          jobId: existing.id,
          status: { in: ['SUBMITTED', 'QA_APPROVED', 'DRAFT'] },
        },
        orderBy: { version: 'desc' },
      });
    }

    let promotedReportUrl = existing.reportPdfUrl;
    const now = new Date();

    if (targetVersion) {
      if (releaseNow) {
        // Hide any previous report documents on this job so only the newly released version is visible
        const allReportVersions = await prisma.reportVersion.findMany({
          where: { jobId: existing.id },
          select: { documentId: true },
        });
        const allDocIds = allReportVersions.map((rv) => rv.documentId).filter(Boolean);
        if (allDocIds.length > 0) {
          await prisma.document.updateMany({
            where: { id: { in: allDocIds } },
            data: { visibleToCustomer: false },
          });
        }
        await prisma.document.update({
          where: { id: targetVersion.documentId },
          data: { type: 'REPORT_FINAL', visibleToCustomer: true },
        });
        await prisma.reportVersion.update({
          where: { id: targetVersion.id },
          data: {
            status: 'RELEASED',
            reviewedById: req.user.id,
            reviewedAt: now,
            releasedAt: now,
          },
        });
        promotedReportUrl = buildDocumentDownloadUrl(targetVersion.documentId);
      } else {
        await prisma.reportVersion.update({
          where: { id: targetVersion.id },
          data: {
            status: 'QA_APPROVED',
            reviewedById: req.user.id,
            reviewedAt: now,
          },
        });
        const jobOnlyApproved = await prisma.job.update({
          where: { id: existing.id },
          data: {
            qaApprovedBy: req.user.name,
            qaApprovedAt: now,
          },
        });
        await prisma.auditLog.create({
          data: {
            jobId: existing.id,
            userId: req.user.id,
            action: 'REPORT_QA_APPROVED',
            details: `Report v${targetVersion.version} approved by ${req.user.name} (awaiting explicit release).`,
          },
        });
        return ApiResponse.success(
          res,
          { job: jobOnlyApproved, versionId: targetVersion.id, released: false },
          'Report version QA approved; ready for release to customer'
        );
      }
    } else {
      // Fallback for legacy Document without ReportVersion row
      const latestReportDoc = await prisma.document.findFirst({
        where: {
          jobId: existing.id,
          type: { in: ['REPORT_FINAL', 'REPORT_DRAFT'] },
        },
        orderBy: [{ version: 'desc' }, { createdAt: 'desc' }],
      });
      if (latestReportDoc) {
        await prisma.document.update({
          where: { id: latestReportDoc.id },
          data: {
            type: 'REPORT_FINAL',
            visibleToCustomer: true,
          },
        });
        promotedReportUrl = buildDocumentDownloadUrl(latestReportDoc.id);
      }
    }

    const job = await prisma.job.update({
      where: { id: existing.id },
      data: {
        qaApprovedBy: req.user.name,
        qaApprovedAt: now,
        reportGeneratedAt: existing.reportGeneratedAt || now,
        stage: 'COMPLETE',
        ...(promotedReportUrl ? { reportPdfUrl: promotedReportUrl } : {}),
      },
    });

    await prisma.auditLog.create({
      data: {
        jobId: job.id,
        userId: req.user.id,
        action: 'REPORT_QA_APPROVED',
        details: `RICS Report approved by ${req.user.name} and released to customer portal.`,
      },
    });

    // Dispatch Official Final Report Ready Email to Customer & CC Admin
    let emailSent = false;
    let emailError = null;
    try {
      if (job.clientEmail && job.clientEmail.includes('@')) {
        const emailRes = await sendReportReadyEmail({
          to: job.clientEmail,
          clientName: job.clientName || 'Valued Client',
          jobRef: job.reference,
          propertyAddress: job.propertyAddress || 'Subject Property',
          surveyType: job.serviceType || 'RICS Level 2 Home Survey',
          reportPdfUrl: job.reportPdfUrl,
        });
        emailSent = Boolean(emailRes?.success);
        emailError = emailRes?.error || null;
      }

      let targetCustomerId = job.clientId || null;
      if (job.clientEmail && job.clientEmail.includes('@')) {
        const targetUser = await prisma.user.findFirst({
          where: { email: job.clientEmail.toLowerCase().trim() },
          select: { id: true },
        });
        if (targetUser) targetCustomerId = targetUser.id;
      }

      if (targetCustomerId) {
        await prisma.notification.create({
          data: {
            userId: targetCustomerId,
            role: 'CUSTOMER',
            title: '🎉 RICS Survey Report Ready',
            desc: `Your accredited RICS survey report for ${job.propertyAddress} has passed QA review and is ready for download.`,
            type: 'report',
            link: '/customer/my-reports',
          },
        });
      }

      await prisma.notification.create({
        data: {
          role: 'ADMIN',
          title: `Report QA Approved - ${job.reference}`,
          desc: `Survey report for ${job.propertyAddress} approved and published to client portal.`,
          type: 'report',
          link: '/admin/reports-and-analytics',
        },
      });
    } catch (emailErr) {
      console.error('[sendReportReadyEmail QA] error:', emailErr.message);
      emailError = emailErr.message;
    }

    try {
      await scheduleReviewInvitation(job);
    } catch (tpErr) {
      console.error('[scheduleReviewInvitation] error:', tpErr.message);
    }

    return ApiResponse.success(res, { job, emailSent, emailError }, 'RICS report passed QA audit and released to customer');
  } catch (error) {
    next(error);
  }
};

export const uploadReportUrl = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reportPdfUrl } = req.body;
    const jobId = parseInt(id);

    if (!reportPdfUrl) {
      throw ApiError.badRequest('Report PDF download URL is required');
    }

    const job = await prisma.job.update({
      where: { id: jobId },
      data: {
        reportPdfUrl,
        reportGeneratedAt: new Date(),
        stage: 'QA_REVIEW',
      },
    });

    return ApiResponse.success(res, { job }, 'Report PDF attached for QA review');
  } catch (error) {
    next(error);
  }
};

export const releaseQaReport = async (req, res, next) => {
  req.body = { ...(req.body || {}), releaseNow: true };
  return approveQaReport(req, res, next);
};

export const rejectQaReport = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { notes, versionId } = req.body || {};
    const jobId = parseInt(id, 10);

    const existing = await prisma.job.findFirst({
      where: {
        OR: [
          ...(!isNaN(jobId) ? [{ id: jobId }] : []),
          { reference: String(id) },
        ],
      },
    });
    if (!existing) {
      throw ApiError.notFound(`Job #${id} not found`);
    }

    const targetVersion = versionId
      ? await prisma.reportVersion.findFirst({
          where: { id: parseInt(versionId, 10), jobId: existing.id },
        })
      : await prisma.reportVersion.findFirst({
          where: {
            jobId: existing.id,
            status: { in: ['SUBMITTED', 'QA_APPROVED', 'DRAFT'] },
          },
          orderBy: { version: 'desc' },
        });

    if (targetVersion) {
      await prisma.reportVersion.update({
        where: { id: targetVersion.id },
        data: {
          status: 'QA_REJECTED',
          reviewedById: req.user.id,
          reviewedAt: new Date(),
          reviewNotes: notes || 'Revisions required on defect analysis',
        },
      });
      await prisma.document.update({
        where: { id: targetVersion.documentId },
        data: { visibleToCustomer: false },
      });
    }

    const job = await prisma.job.update({
      where: { id: existing.id },
      data: {
        stage: 'DRAFTING',
        qaApprovedAt: null,
      },
    });

    await prisma.auditLog.create({
      data: {
        jobId: job.id,
        userId: req.user.id,
        action: 'REPORT_QA_REJECTED',
        details: `QA Revision requested by Admin: ${notes || 'Revisions required on defect analysis'}`,
      },
    });

    if (job.surveyorId) {
      try {
        await prisma.notification.create({
          data: {
            userId: job.surveyorId,
            role: 'SURVEYOR',
            title: `QA Revision Requested - ${job.reference}`,
            desc: `Admin requested revisions: ${notes || 'Please review defect observations.'}`,
            type: 'REPORT',
            link: '/surveyor/upload-reports',
          },
        });
      } catch (notifErr) {
        console.error('[reportsAndAnalyticsController] Failed to dispatch surveyor QA notification:', notifErr.message);
      }
    }

    return ApiResponse.success(res, { job }, 'Report returned to surveyor for revision');
  } catch (error) {
    next(error);
  }
};

