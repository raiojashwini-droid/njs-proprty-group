import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = {};
const base = () => ({
  job: {
    id: 7, reference: 'JOB-7', stage: 'QUOTE_ISSUED', clientId: 10, leadId: 3, cancelled: false,
    clientName: 'Client', clientEmail: 'client@example.invalid', propertyAddress: '10 Test St',
    postcode: 'AB1 2CD', serviceType: 'Level 3',
  },
  quotes: [{ status: 'SENT' }],
  term: { id: 5, jobId: 7, reference: 'TRM-5', documentTitle: 'Terms', content: 'Full terms text. '.repeat(100), signed: false, signedAt: null, clientEmail: 'client@example.invalid' },
  invoice: { id: 9, jobId: 7, invoiceNumber: 'INV-9', total: 1200, status: 'PENDING', createdAt: new Date() },
});
const quote = () => ({
  id: 1, reference: 'QUO-1', jobId: 7, leadId: 3, status: 'SENT', totalAmount: 1200, baseFee: 1000, vatAmount: 200,
  createdAt: new Date('2026-12-01'), sentAt: new Date('2026-12-01'), deletedAt: null, job: db.job, lead: null,
});

const fn = (impl) => vi.fn(impl);
const prismaMock = {
  quote: {
    findMany: fn(async () => db.quotes),
    findUnique: fn(async () => quote()),
    findFirst: fn(async () => null),
    update: fn(async ({ data }) => ({ ...quote(), ...data })),
  },
  job: {
    findUnique: fn(async () => db.job),
    findFirst: fn(async () => db.job),
    update: fn(async ({ data }) => Object.assign(db.job, data)),
  },
  term: {
    findUnique: fn(async () => ({ ...db.term, job: db.job })),
    findFirst: fn(async ({ where }) => (where.signed && !db.term.signed ? null : { ...db.term, job: db.job })),
    update: fn(async ({ data }) => Object.assign(db.term, data)),
    create: fn(async () => ({})),
  },
  invoice: {
    findUnique: fn(async () => ({ ...db.invoice, job: { ...db.job, terms: [db.term] } })),
    findFirst: fn(async ({ where }) => (where.status && where.status !== db.invoice.status ? null : db.invoice)),
    findMany: fn(async () => [{ ...db.invoice, bacsReference: 'R', job: db.job }]),
    update: fn(async ({ data }) => Object.assign(db.invoice, data)),
  },
  payment: { create: fn(async () => ({ id: 1 })) },
  lead: { update: fn(async () => ({})) },
  document: { findFirst: fn(async () => null) },
  emailLog: { findUnique: fn(async () => ({ id: 1 })), create: fn(async () => ({})) },
  notification: { create: fn(async () => ({})) },
  auditLog: { create: fn(async () => ({})) },
  systemSetting: { findUnique: fn(async () => null) },
};
prismaMock.$transaction = fn(async (cb) => cb(prismaMock));

vi.mock('../src/config/db.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/emailService.js', () => ({ sendQuoteAcceptedEmail: vi.fn(async () => ({})), sendTermsSignedEmail: vi.fn(async () => ({})) }));
vi.mock('../src/services/adminNotificationService.js', () => ({ notifyAdmins: vi.fn(async () => ({})) }));
vi.mock('../src/services/activityService.js', () => ({ logActivity: vi.fn(async () => ({})), recordQuoteView: vi.fn(async () => ({})), recordTermsView: vi.fn(async () => ({})) }));
vi.mock('../src/services/dashboardHistoryService.js', () => ({ clearHistoryCache: vi.fn() }));
vi.mock('../src/services/termsTemplateService.js', () => ({
  ensureFullTermsContent: vi.fn(async (t) => t),
  isPlaceholderTermsContent: (c) => String(c || '').length < 1000,
  renderTermsFromTemplate: vi.fn(async () => ({ documentTitle: 'Terms', templateId: 't', templateVersion: '1', renderedContent: 'New terms text. '.repeat(100) })),
  generateAndStoreSignedTermsPdf: vi.fn(async () => ({ downloadUrl: '/x', document: null })),
}));
vi.mock('../src/utils/bankDetails.js', () => ({ getBankDetails: vi.fn(async () => ({})), generateUniquePaymentReference: vi.fn(() => 'REF') }));

const { executeDigitalSignature, getTermsToSign } = await import('../src/controllers/customer/customerTermsToSignController.js');
const { payInvoiceWithCard, getCustomerInvoices } = await import('../src/controllers/customer/customerInvoicesAndPaymentsController.js');
const { acceptCustomerQuotation } = await import('../src/controllers/customer/customerQuotationsController.js');

const customer = { id: 10, role: 'CUSTOMER', status: 'ACTIVE', name: 'Client', email: 'client@example.invalid' };
const signBody = { clientConcerns: 'a', secondCustomerName: 'None', correspondenceAddress: 'b', purchasePrice: '1', propertyLink: 'c', vendorAgentDetails: 'd' };
const call = async (handler, id, body = {}, user = customer) => {
  const res = { status() { return this; }, json(p) { this.body = p; return this; } };
  const next = vi.fn();
  await handler({ params: { id: String(id) }, query: {}, headers: {}, socket: {}, user, body }, res, next);
  return { data: res.body?.data, error: next.mock.calls[0]?.[0] };
};

describe('Client order: accept quote -> sign terms -> pay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(db, base());
  });

  it('blocks signing and payment until the quote is accepted, and tells the portal', async () => {
    const signed = await call(executeDigitalSignature, 5, signBody);
    expect(signed.error?.statusCode).toBe(400);
    expect(signed.error.message).toMatch(/accept your quotation first/i);
    expect(db.term.signed).toBe(false);

    db.term.signed = true;
    expect((await call(payInvoiceWithCard, 9)).error?.message).toMatch(/accept your quotation first/i);
    expect(db.invoice.status).toBe('PENDING');
    db.term.signed = false;

    expect((await call(getTermsToSign, 0)).data.term.quoteAcceptanceRequired).toBe(true);
    expect((await call(getCustomerInvoices, 0)).data.invoices[0].quoteAcceptanceRequired).toBe(true);
  });

  it('runs the full normal flow: accept, sign, pay', async () => {
    expect((await call(acceptCustomerQuotation, 1)).error).toBeUndefined();
    expect(db.job.stage).toBe('QUOTE_ACCEPTED');
    db.quotes = [{ status: 'ACCEPTED' }];
    expect((await call(executeDigitalSignature, 5, signBody)).error).toBeUndefined();
    expect(db.job.stage).toBe('TERMS_SIGNED');
    expect((await call(payInvoiceWithCard, 9)).error).toBeUndefined();
    expect(db.invoice.status).toBe('CLAIMED');
  });

  it('does not block jobs without a quotation, but blocks declined quotes', async () => {
    db.quotes = [];
    expect((await call(executeDigitalSignature, 5, signBody)).error).toBeUndefined();
    Object.assign(db, base(), { quotes: [{ status: 'DECLINED' }] });
    expect((await call(executeDigitalSignature, 5, signBody)).error?.message).toMatch(/no longer valid/i);
  });

  it.each(['PAID', 'BOOKED', 'INSPECTED', 'DRAFTING', 'QA_REVIEW', 'COMPLETE'])(
    'late acceptance never moves a %s job back or wipes its signature and payment',
    async (stage) => {
      db.job.stage = stage;
      Object.assign(db.term, { signed: true, signedAt: new Date('2026-12-05') });
      db.invoice.status = 'PAID';
      expect((await call(acceptCustomerQuotation, 1)).error).toBeUndefined();
      expect(db.job.stage).toBe(stage);
      expect(db.term.signed).toBe(true);
      expect(db.invoice.status).toBe('PAID');
    }
  );

  it('keeps an existing signature and payment claim when the same quote is accepted late', async () => {
    db.job.stage = 'TERMS_SIGNED';
    Object.assign(db.term, { signed: true, signedAt: new Date('2026-12-05') });
    db.invoice.status = 'CLAIMED';
    await call(acceptCustomerQuotation, 1);
    expect(db.job.stage).toBe('TERMS_SIGNED');
    expect(db.term.signed).toBe(true);
    expect(db.invoice.status).toBe('CLAIMED');
  });

  it('still asks for a new signature when a revised quote is accepted before payment', async () => {
    db.job.stage = 'TERMS_SIGNED';
    Object.assign(db.term, { signed: true, signedAt: new Date('2026-11-20') });
    await call(acceptCustomerQuotation, 1);
    expect(db.job.stage).toBe('QUOTE_ACCEPTED');
    expect(db.term.signed).toBe(false);
  });

  it('lets a client accept by email when the job is not linked yet, but not a stranger', async () => {
    db.job.clientId = null;
    const stranger = { ...customer, id: 99, email: 'other@example.invalid' };
    expect((await call(acceptCustomerQuotation, 1, {}, stranger)).error?.statusCode).toBe(404);
    expect((await call(acceptCustomerQuotation, 1)).error).toBeUndefined();
  });
});
