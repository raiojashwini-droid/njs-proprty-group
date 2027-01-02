import { describe, it, expect, vi, beforeEach } from 'vitest';

const baseJob = {
  id: 7,
  reference: 'JOB-2026-7',
  stage: 'BOOKED',
  surveyorId: 50,
  clientId: 10,
  clientName: 'Test Client',
  clientEmail: 'client@example.invalid',
  propertyAddress: '10 Test St',
  postcode: 'AB1 2CD',
  serviceType: 'Level 3 Survey',
  reportPdfUrl: null,
  invoices: [],
  terms: [],
};
let job = baseJob;

const prismaMock = {
  job: {
    findFirst: vi.fn(async () => job),
    findUnique: vi.fn(async () => job),
    update: vi.fn(async ({ data }) => ({ ...job, ...data })),
  },
  user: {
    findFirst: vi.fn(async () => ({ id: 10 })),
    findUnique: vi.fn(async () => ({ name: 'Sam Surveyor' })),
  },
  appointment: { updateMany: vi.fn(async () => ({ count: 1 })) },
  document: { findFirst: vi.fn(async () => null) },
  reportVersion: { findFirst: vi.fn(async () => null) },
  notification: {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async () => ({ id: 1 })),
  },
  auditLog: { create: vi.fn(async () => ({ id: 1 })) },
};
const emails = {
  postInspection: vi.fn(async () => ({ success: true })),
  wentAhead: vi.fn(async () => ({ success: true })),
  reportReady: vi.fn(async () => ({ success: true })),
  automated: vi.fn(async () => ({ success: true })),
};

vi.mock('../src/config/db.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/emailService.js', () => ({
  sendInspectionBookedEmail: vi.fn(async () => ({ success: true })),
  sendReportDueDateChangedEmail: vi.fn(async () => ({ success: true })),
  sendPostInspectionUpdateEmail: (...a) => emails.postInspection(...a),
  sendInspectionWentAheadEmail: (...a) => emails.wentAhead(...a),
  sendReportReadyEmail: (...a) => emails.reportReady(...a),
}));
vi.mock('../src/services/emailAutomationService.js', () => ({
  dispatchAutomatedEventEmail: (...a) => emails.automated(...a),
}));
vi.mock('../src/services/activityService.js', () => ({ logActivity: vi.fn(async () => ({})) }));
vi.mock('../src/services/dashboardHistoryService.js', () => ({ clearHistoryCache: vi.fn() }));

const { updateJobStage, confirmInspectionWentAhead, createSurveyJob } = await import(
  '../src/controllers/surveyJobsController.js'
);

const admin = { id: 1, role: 'ADMIN', name: 'Admin' };
const surveyor = { id: 50, role: 'SURVEYOR', name: 'Sam Surveyor' };
const otherSurveyor = { id: 51, role: 'SURVEYOR', name: 'Other' };
const customer = { id: 10, role: 'CUSTOMER', name: 'Test Client' };

const call = async (handler, user, body = {}) => {
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; },
  };
  const next = vi.fn();
  await handler({ params: { id: '7' }, user, body }, res, next);
  return { res, error: next.mock.calls[0]?.[0] };
};

const expectClientNotContacted = () => {
  expect(prismaMock.notification.create).not.toHaveBeenCalled();
  Object.values(emails).forEach((send) => expect(send).not.toHaveBeenCalled());
};
const expectBlocked = (error) => {
  expect(error?.statusCode).toBe(403);
  expect(prismaMock.job.update).not.toHaveBeenCalled();
  expectClientNotContacted();
};

describe('Job stage permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    job = { ...baseJob };
  });

  it('blocks a customer from changing any stage, even on their own job', async () => {
    for (const newStage of ['INSPECTED', 'BOOKED', 'COMPLETE']) {
      const { error } = await call(updateJobStage, customer, { newStage });
      expectBlocked(error);
    }
  });

  it('blocks a surveyor on a job assigned to someone else or to nobody', async () => {
    expectBlocked((await call(updateJobStage, otherSurveyor, { newStage: 'INSPECTED' })).error);
    expectBlocked((await call(confirmInspectionWentAhead, otherSurveyor)).error);
    job = { ...baseJob, surveyorId: null };
    expectBlocked((await call(updateJobStage, surveyor, { newStage: 'INSPECTED' })).error);
  });

  it('blocks a surveyor from COMPLETE and every other admin stage', async () => {
    job = { ...baseJob, stage: 'QA_REVIEW', reportPdfUrl: '/x.pdf' };
    for (const newStage of ['COMPLETE', 'DELIVERED', 'BOOKED', 'PAID', 'QUOTE_ISSUED']) {
      const { error } = await call(updateJobStage, surveyor, { newStage });
      expectBlocked(error);
    }
  });

  it('lets the assigned surveyor mark INSPECTED and DRAFTING, with client updates kept on', async () => {
    const inspected = await call(updateJobStage, surveyor, { newStage: 'INSPECTED' });
    expect(inspected.error).toBeUndefined();
    expect(inspected.res.body.data.job.stage).toBe('INSPECTED');
    expect(emails.postInspection).toHaveBeenCalledTimes(1);
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(1);

    job = { ...baseJob, stage: 'INSPECTED' };
    const drafting = await call(updateJobStage, surveyor, { newStage: 'DRAFTING' });
    expect(drafting.error).toBeUndefined();
    expect(drafting.res.body.data.job.stage).toBe('DRAFTING');
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(2);
  });

  it('moves a surveyor submission to QA_REVIEW without contacting the client', async () => {
    job = { ...baseJob, stage: 'DRAFTING' };
    const { res, error } = await call(updateJobStage, surveyor, { newStage: 'QA_REVIEW' });
    expect(error).toBeUndefined();
    expect(res.body.data.job.stage).toBe('QA_REVIEW');
    expectClientNotContacted();
  });

  it('lets the assigned surveyor confirm the inspection went ahead', async () => {
    const { error } = await call(confirmInspectionWentAhead, surveyor);
    expect(error).toBeUndefined();
    expect(emails.wentAhead).toHaveBeenCalledTimes(1);
  });

  it('leaves admin behaviour unchanged', async () => {
    job = { ...baseJob, stage: 'DRAFTING' };
    expect((await call(updateJobStage, admin, { newStage: 'QA_REVIEW' })).error).toBeUndefined();
    expect(emails.automated).toHaveBeenCalledTimes(1);
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(1);

    job = { ...baseJob, stage: 'QA_REVIEW', reportPdfUrl: '/x.pdf', qaApprovedAt: new Date() };
    prismaMock.document.findFirst.mockResolvedValueOnce({ id: 5 });
    const done = await call(updateJobStage, admin, { newStage: 'COMPLETE' });
    expect(done.error).toBeUndefined();
    expect(done.res.body.data.job.stage).toBe('COMPLETE');
    expect(emails.reportReady).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing stage when a customer re-submits the same instruction', async () => {
    job = { ...baseJob, stage: 'PAID' };
    const { error } = await call(createSurveyJob, customer, {
      propertyAddress: job.propertyAddress,
      postcode: job.postcode,
      clientName: job.clientName,
      clientEmail: job.clientEmail,
    });
    expect(error).toBeUndefined();
    expect(prismaMock.job.update.mock.calls[0][0].data.stage).toBe('PAID');
  });
});
