import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = {
  job: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(async ({ data }) => ({ id: 7, ...data })) },
  user: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
  document: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
  reportVersion: { findFirst: vi.fn(async () => null) },
  notification: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
  auditLog: { create: vi.fn(async () => ({})) },
};
const sendReportReadyEmail = vi.fn(async () => ({ success: true }));

vi.mock('../src/config/db.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/emailService.js', () => ({
  sendReportReadyEmail: (...a) => sendReportReadyEmail(...a),
  sendPostInspectionUpdateEmail: vi.fn(async () => ({ success: true })),
  sendInspectionBookedEmail: vi.fn(async () => ({ success: true })),
  sendInspectionWentAheadEmail: vi.fn(async () => ({ success: true })),
  sendReportDueDateChangedEmail: vi.fn(async () => ({ success: true })),
}));
vi.mock('../src/services/emailAutomationService.js', () => ({ dispatchAutomatedEventEmail: vi.fn(async () => ({})) }));
vi.mock('../src/services/activityService.js', () => ({ logActivity: vi.fn(async () => ({})) }));
vi.mock('../src/services/trustpilotService.js', () => ({ scheduleReviewInvitation: vi.fn(async () => null) }));
vi.mock('../src/services/dashboardHistoryService.js', () => ({ clearHistoryCache: vi.fn() }));

const { updateJobStage } = await import('../src/controllers/surveyJobsController.js');
const { approveQaReport } = await import('../src/controllers/reportsAndAnalyticsController.js');
const { getPreviousSurveys } = await import('../src/controllers/customer/customerPreviousSurveysController.js');

const admin = { id: 1, role: 'ADMIN', name: 'Admin' };
const qaJob = {
  id: 7, reference: 'JOB-2026-7', stage: 'QA_REVIEW', clientEmail: 'client@example.invalid',
  propertyAddress: '10 Test St', reportPdfUrl: null, qaApprovedAt: null, invoices: [], terms: [],
};
const call = async (handler, req) => {
  const res = { status(c) { this.statusCode = c; return this; }, json(p) { this.body = p; return this; } };
  const next = vi.fn();
  await handler({ params: { id: '7' }, query: {}, body: {}, user: admin, ...req }, res, next);
  return { res, error: next.mock.calls[0]?.[0] };
};

beforeEach(() => vi.clearAllMocks());

describe('a delivered job always has a report the client can download', () => {
  it('refuses COMPLETE when the report was never approved', async () => {
    prismaMock.job.findUnique.mockResolvedValueOnce({ ...qaJob, reportPdfUrl: '/api/v1/documents/5/download' });
    const { error } = await call(updateJobStage, { body: { newStage: 'COMPLETE' } });
    expect(error.statusCode).toBe(400);
    expect(prismaMock.job.update).not.toHaveBeenCalled();
  });

  it('refuses COMPLETE when it is approved but no final file is visible to the client', async () => {
    prismaMock.job.findUnique.mockResolvedValueOnce({ ...qaJob, qaApprovedAt: new Date() });
    const { error } = await call(updateJobStage, { body: { newStage: 'COMPLETE' } });
    expect(error.statusCode).toBe(400);
    expect(prismaMock.document.findFirst.mock.calls[0][0].where).toMatchObject({
      jobId: 7, type: 'REPORT_FINAL', visibleToCustomer: true,
    });
  });

  it('allows COMPLETE once the released file exists', async () => {
    prismaMock.job.findUnique.mockResolvedValueOnce({ ...qaJob, qaApprovedAt: new Date() });
    prismaMock.document.findFirst.mockResolvedValueOnce({ id: 5 });
    const { error } = await call(updateJobStage, { body: { newStage: 'COMPLETE' } });
    expect(error).toBeUndefined();
    expect(prismaMock.job.update.mock.calls[0][0].data.stage).toBe('COMPLETE');
  });

  it('refuses to approve and email a report when no PDF was uploaded', async () => {
    prismaMock.job.findFirst.mockResolvedValueOnce(qaJob);
    const { error } = await call(approveQaReport, { body: { releaseNow: true } });
    expect(error.statusCode).toBe(400);
    expect(sendReportReadyEmail).not.toHaveBeenCalled();
    expect(prismaMock.job.update).not.toHaveBeenCalled();
  });
});

describe('Previous Surveys download link', () => {
  const list = async (row) => {
    prismaMock.job.findMany.mockResolvedValueOnce([{ id: 7, reference: 'JOB-2026-7', reportVersions: [], documents: [], ...row }]);
    const { res } = await call(getPreviousSurveys, { user: { id: 10, role: 'CUSTOMER' } });
    return res.body.data.previousSurveys[0];
  };

  it('uses the released version, or a final report uploaded without a version', async () => {
    const approved = { qaApprovedAt: new Date() };
    expect((await list({ ...approved, reportVersions: [{ document: { id: 5 } }], documents: [{ id: 6 }] })).documentId).toBe(5);
    expect((await list({ ...approved, documents: [{ id: 6 }] })).reportPdfUrl).toContain('/documents/6/download');
  });

  it('gives no link for an unapproved report', async () => {
    expect((await list({ qaApprovedAt: null, documents: [{ id: 6 }] })).reportPdfUrl).toBeNull();
  });
});
