import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import zlib from 'zlib';

const tmpRoot = vi.hoisted(() => `${process.env.TEMP || '/tmp'}/njs-terms-${process.pid}`);
const STUB = 'RICS Standard Terms of Engagement';
const db = {};
const reset = () =>
  Object.assign(db, {
    settings: [{ key: 'vat_status', value: 'REGISTERED' }, { key: 'vat_number', value: 'GB000000000' }],
    job: { id: 7, leadId: 3, reference: 'JOB-7', clientId: 10, clientName: 'Client', clientEmail: 'c@example.invalid', propertyAddress: '10 Test Street', postcode: 'AB1 2CD', serviceType: 'Building L3 (RICS Level 3)', stage: 'QUOTE_ACCEPTED' },
    // Sent before the job existed: linked to the lead only
    quotes: [{ id: 1, jobId: null, leadId: 3, status: 'ACCEPTED', totalAmount: 1200, baseFee: 1000, vatAmount: 200 }],
    term: { id: 5, jobId: 7, reference: 'TRM-5', clientName: 'Client', clientEmail: 'c@example.invalid', documentTitle: 'Terms', content: STUB, signed: false },
    createdTerm: null,
  });

const prismaMock = {
  systemSetting: { findMany: vi.fn(async ({ where }) => db.settings.filter((s) => where.key.in.includes(s.key))) },
  termsTemplateVersion: { findFirst: vi.fn(async () => null) },
  job: { findUnique: vi.fn(async () => db.job), findFirst: vi.fn(async () => db.job) },
  quote: { findMany: vi.fn(async ({ where }) => (where.OR.some((o) => o.leadId === 3) ? db.quotes : [])) },
  invoice: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
  lead: {
    findUnique: vi.fn(async () => ({ quotes: db.quotes })),
    update: vi.fn(async () => ({ id: 3, clientName: 'Client', clientEmail: 'c@example.invalid', serviceType: 'Level 3', estimatedValue: 1200 })),
  },
  term: {
    findUnique: vi.fn(async () => ({ ...db.term, job: db.job })),
    findFirst: vi.fn(async () => (db.term ? { ...db.term, job: db.job } : null)),
    updateMany: vi.fn(async ({ data }) => { Object.assign(db.term, data); return { count: 1 }; }),
    create: vi.fn(async ({ data }) => { db.createdTerm = data; return data; }),
  },
  document: { count: vi.fn(async () => 0), findFirst: vi.fn(async () => null), create: vi.fn(async ({ data }) => ({ id: 1, ...data })) },
};
vi.mock('../src/config/db.js', () => ({ prisma: prismaMock }));
vi.mock('../src/utils/fileStorage.js', () => ({
  STORAGE_ROOT: tmpRoot,
  ensureDir: (d) => fs.mkdirSync(d, { recursive: true }),
  toRelativeStoragePath: (p) => p,
  resolveStoragePath: (p) => p,
  buildDocumentDownloadUrl: (id) => `/documents/${id}/download`,
}));
vi.mock('../src/services/emailService.js', () => ({ sendTermsSignedEmail: vi.fn(), sendQuoteProposalEmail: vi.fn() }));
vi.mock('../src/services/twoStageEmailService.js', () => ({ sendStage1WelcomeEmail: vi.fn() }));
vi.mock('../src/services/adminNotificationService.js', () => ({ notifyAdmins: vi.fn() }));
vi.mock('../src/services/activityService.js', () => ({ logActivity: vi.fn(async () => ({})), recordTermsView: vi.fn(async () => ({})) }));
vi.mock('../src/services/customerUserService.js', () => ({ ensureCustomerUser: vi.fn(), ensureContactRecord: vi.fn() }));
vi.mock('../src/services/lsdIngestionService.js', () => ({}));
vi.mock('../src/utils/references.js', () => ({ generateLeadReference: vi.fn(), generateInvoiceNumber: vi.fn(async () => 'INV-1'), generateTermReference: vi.fn(async () => 'TRM-9') }));

const svc = await import('../src/services/termsTemplateService.js');
const { getTermsToSign, executeDigitalSignature } = await import('../src/controllers/customer/customerTermsToSignController.js');

// Decodes the hex text runs pdfkit writes
const pdfText = (file) => {
  const raw = fs.readFileSync(file).toString('latin1');
  return [...raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((m) => { try { return zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; } })
    .filter((s) => s.includes('BT'))
    .map((s) => s.split(/\bET\b/).map((b) => [...b.matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join('')).join('\n'))
    .join('\n').replace(/\s+/g, ' ');
};
const signedPdf = async () => {
  const term = await svc.ensureFullTermsContent(db.term);
  const res = await svc.generateAndStoreSignedTermsPdf({
    term: { ...term, signed: true, signatureData: 'Client', signedAt: new Date() },
    job: { id: 7, reference: 'JOB-7' },
    customerSupplied: { secondCustomerName: 'Second Person' },
  });
  return res.document.storagePath;
};
const call = async (handler, body = {}) => {
  const res = { status() { return this; }, json(p) { this.body = p; return this; } };
  const next = vi.fn();
  await handler({ params: { id: '5' }, query: {}, headers: {}, socket: {}, user: { id: 10, role: 'CUSTOMER', email: 'c@example.invalid' }, body }, res, next);
  return { data: res.body?.data, error: next.mock.calls[0]?.[0] };
};

describe('Terms of Engagement content and signed PDF', () => {
  beforeEach(() => { vi.clearAllMocks(); reset(); });
  afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  it('prints the full terms, fee, address and additional client, and no fake VAT number', async () => {
    const file = await signedPdf();
    if (process.env.KEEP_TERMS_PDF) fs.copyFileSync(file, process.env.KEEP_TERMS_PDF);
    const text = pdfText(file);
    expect(text).toContain('These terms and conditions form part of the contract');
    expect(text).toContain('Complaints Handling Procedure');
    expect(text).toContain('£1200.00');
    expect(text).toContain('10 Test Street, AB1 2CD');
    expect(text).toContain('Second Person');
    expect(text).toContain('To be confirmed');
    expect(text).not.toContain('GB000000000');
  });

  it('prints a real VAT number, and never the "Subject Property" placeholder', async () => {
    db.settings[1].value = 'GB123456789';
    Object.assign(db.job, { propertyAddress: 'Subject Property', postcode: 'N/A' });
    const text = pdfText(await signedPdf());
    expect(text).toContain('GB123456789');
    expect(text).not.toContain('Subject Property');
  });

  it.each(svc.TERMS_TEMPLATE_CATALOG.map((t) => t.templateId))('template %s is complete', async (templateId) => {
    const { renderedContent } = await svc.renderTermsFromTemplate({ templateId, job: db.job, quote: db.quotes[0] });
    expect(svc.isPlaceholderTermsContent(renderedContent)).toBe(false);
  });

  it('shows the client the full terms when the stored agreement is a stub', async () => {
    const { data, error } = await call(getTermsToSign);
    expect(error).toBeUndefined();
    expect(data.term.content).toContain('These terms and conditions form part of the contract');
    expect(svc.isPlaceholderTermsContent(db.term.content)).toBe(false);
  });

  it('refuses a signature on a stub and never alters a signed agreement', async () => {
    const { error } = await call(executeDigitalSignature);
    expect(error?.statusCode).toBe(409);
    expect(db.term.signed).toBe(false);

    reset();
    db.term.signed = true;
    expect((await svc.ensureFullTermsContent(db.term)).content).toBe(STUB);
    expect(prismaMock.term.updateMany).toHaveBeenCalledTimes(1);
  });

  it('creates full terms when Admin converts a lead to a job', async () => {
    db.term = null;
    const { updateLeadStatus } = await import('../src/controllers/crmAndLeadsController.js');
    await call(updateLeadStatus, { status: 'CONVERTED' });
    expect(svc.isPlaceholderTermsContent(db.createdTerm?.content)).toBe(false);
    expect(db.createdTerm.content).toContain('1200.00');
  });
});
