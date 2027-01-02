import { describe, it, expect, vi, beforeEach } from 'vitest';

const JOB = {
  id: 7,
  reference: 'JOB-2026-7',
  stage: 'DRAFTING',
  surveyorId: 50,
  clientId: 10,
  clientName: 'Test Client',
  clientEmail: 'client@example.invalid',
  propertyAddress: '10 Test St',
  serviceType: 'Level 3 Survey',
};

const prismaMock = {
  job: {
    findFirst: vi.fn(async () => JOB),
    findUnique: vi.fn(async () => JOB),
    findMany: vi.fn(async () => []),
    update: vi.fn(async ({ data }) => ({ ...JOB, ...data })),
  },
  document: {
    findFirst: vi.fn(async () => ({ id: 99, jobId: 7 })),
    count: vi.fn(async () => 0),
    create: vi.fn(async () => ({ id: 99 })),
    update: vi.fn(async () => ({ id: 99 })),
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  reportVersion: {
    findFirst: vi.fn(async () => null),
    count: vi.fn(async () => 0),
    create: vi.fn(async () => ({ id: 1, versionNumber: 1 })),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
  message: {
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => [{ id: 1, conversationId: 'conv-sc-7', content: 'old message' }]),
    count: vi.fn(async () => 0),
    create: vi.fn(async ({ data }) => ({ id: 1, ...data })),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
  user: {
    findFirst: vi.fn(async () => ({ id: 10 })),
    findUnique: vi.fn(async () => null),
  },
  notification: {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async ({ data }) => ({ id: 1, ...data })),
  },
  auditLog: { create: vi.fn(async () => ({ id: 1 })) },
};
prismaMock.$transaction = vi.fn(async (arg) =>
  typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)
);

const notifyAdmins = vi.fn(async () => ({}));
const sendReportReadyEmail = vi.fn(async () => ({ success: true }));

vi.mock('../src/config/db.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/emailService.js', () => ({
  sendReportReadyEmail: (...args) => sendReportReadyEmail(...args),
  sendAdminReplyToClientNotificationEmail: vi.fn(async () => ({})),
  sendClientMessageToAdminNotificationEmail: vi.fn(async () => ({})),
}));
vi.mock('../src/services/adminNotificationService.js', () => ({
  notifyAdmins: (...args) => notifyAdmins(...args),
}));
vi.mock('../src/services/userPresenceService.js', () => ({
  checkIsUserOnline: vi.fn(() => false),
  getUserLastSeen: vi.fn(() => null),
}));
vi.mock('../src/services/activityService.js', () => ({ logActivity: vi.fn(async () => ({})) }));
vi.mock('../src/services/trustpilotService.js', () => ({
  scheduleReviewInvitation: vi.fn(async () => null),
}));
vi.mock('../src/services/dashboardHistoryService.js', () => ({ clearHistoryCache: vi.fn() }));

const { releaseReportToClient, submitDraftReport } = await import(
  '../src/controllers/surveyor/surveyorUploadReportsController.js'
);
const { getMessageContacts, getCustomerMessages, sendCustomerMessage } = await import(
  '../src/controllers/customer/customerMessagesController.js'
);
const { createNotification } = await import('../src/controllers/notificationController.js');
const { releaseQaReport } = await import('../src/controllers/reportsAndAnalyticsController.js');

const surveyor = { id: 50, role: 'SURVEYOR', name: 'Sam Surveyor', email: 'sam@example.invalid' };
const customer = { id: 10, role: 'CUSTOMER', name: 'Test Client', email: 'client@example.invalid' };
const admin = { id: 1, role: 'ADMIN', name: 'Admin', email: 'admin@example.invalid' };

const call = async (handler, req) => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  const next = vi.fn();
  await handler({ params: {}, query: {}, body: {}, ...req }, res, next);
  return { res, error: next.mock.calls[0]?.[0] };
};

const notificationsFor = (role) =>
  prismaMock.notification.create.mock.calls.map(([arg]) => arg.data).filter((d) => d.role === role);

describe('surveyors cannot reach clients', () => {
  beforeEach(() => vi.clearAllMocks());

  it('gets 403 when releasing a report and nothing is published or emailed', async () => {
    const { error } = await call(releaseReportToClient, {
      user: surveyor,
      params: { id: '7' },
      body: { documentId: 99 },
    });
    expect(error.statusCode).toBe(403);
    expect(prismaMock.job.update).not.toHaveBeenCalled();
    expect(prismaMock.document.update).not.toHaveBeenCalled();
    expect(sendReportReadyEmail).not.toHaveBeenCalled();
  });

  it('submitting a draft notifies admin only', async () => {
    const { error, res } = await call(submitDraftReport, {
      user: surveyor,
      params: { id: '7' },
      body: { documentId: 99 },
    });
    expect(error).toBeUndefined();
    expect(res.body.data.job.stage).toBe('QA_REVIEW');
    expect(notificationsFor('ADMIN')).toHaveLength(1);
    expect(notificationsFor('CUSTOMER')).toHaveLength(0);
  });

  it('gets 403 when messaging or opening a client thread', async () => {
    const sent = await call(sendCustomerMessage, {
      user: surveyor,
      body: { content: 'hi', conversationId: 'conv-sc-7' },
    });
    const read = await call(getCustomerMessages, {
      user: surveyor,
      query: { conversationId: 'conv-sc-7' },
    });
    expect(sent.error.statusCode).toBe(403);
    expect(read.error.statusCode).toBe(403);
    expect(prismaMock.message.create).not.toHaveBeenCalled();
  });

  it('only sees the admin desk as a contact', async () => {
    const { error, res } = await call(getMessageContacts, { user: surveyor });
    expect(error).toBeUndefined();
    expect(res.body.data.contacts.map((c) => c.id)).toEqual(['conv-user-50']);
  });

  it('gets 403 when sending a client notification', async () => {
    for (const role of ['CUSTOMER', undefined]) {
      const { error } = await call(createNotification, {
        user: surveyor,
        body: { role, userId: 10, title: 't', desc: 'd' },
      });
      expect(error.statusCode).toBe(403);
    }
    expect(prismaMock.notification.create).not.toHaveBeenCalled();
  });

  it('cannot address a client by id or email through an admin or surveyor notification', async () => {
    const body = { userId: 10, recipientEmail: customer.email, title: 't', desc: 'd' };
    await call(createNotification, { user: surveyor, body: { ...body, role: 'ADMIN' } });
    await call(createNotification, { user: surveyor, body: { ...body, role: 'SURVEYOR' } });
    const targets = prismaMock.notification.create.mock.calls.map(([arg]) => arg.data.userId);
    expect(targets).toEqual([null, 50]);
  });
});

describe('internal and admin flows still work', () => {
  beforeEach(() => vi.clearAllMocks());

  it('surveyor can still message admin', async () => {
    const { error } = await call(sendCustomerMessage, { user: surveyor, body: { content: 'hello' } });
    expect(error).toBeUndefined();
    expect(prismaMock.message.create.mock.calls[0][0].data.conversationId).toBe('conv-user-50');
    expect(notificationsFor('ADMIN')).toHaveLength(1);
  });

  it('admin can still read old surveyor-client messages', async () => {
    const { error, res } = await call(getCustomerMessages, {
      user: admin,
      query: { conversationId: 'conv-sc-7' },
    });
    expect(error).toBeUndefined();
    expect(res.body.data.messages).toHaveLength(1);
  });

  it('a client message in an old surveyor thread alerts admin, not the surveyor', async () => {
    const { error } = await call(sendCustomerMessage, {
      user: customer,
      body: { content: 'question', conversationId: 'conv-sc-7' },
    });
    expect(error).toBeUndefined();
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notificationsFor('SURVEYOR')).toHaveLength(0);
  });

  it('admin can still release a report to the client', async () => {
    prismaMock.job.findFirst.mockResolvedValueOnce({ ...JOB, stage: 'QA_REVIEW', reportPdfUrl: '/api/v1/documents/99/download' });
    prismaMock.job.findUnique.mockResolvedValueOnce({ ...JOB, stage: 'QA_REVIEW', reportPdfUrl: '/api/v1/documents/99/download' });
    const { error } = await call(releaseQaReport, { user: admin, params: { id: '7' } });
    expect(error).toBeUndefined();
    expect(prismaMock.job.update.mock.calls.some(([a]) => a.data.stage === 'COMPLETE')).toBe(true);
    expect(sendReportReadyEmail).toHaveBeenCalledTimes(1);
  });
});
