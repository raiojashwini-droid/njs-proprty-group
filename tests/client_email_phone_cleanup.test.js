import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/templates/emails/welcome');
// Never let a test reach a real mail provider
vi.mock('../src/services/emailProvider.js', async (original) => ({ ...(await original()), sendViaProvider: db.sendMail }));
vi.mock('../src/services/emailService.js', async (original) => ({ ...(await original()), sendPortalActivationEmail: vi.fn() }));
vi.mock('../src/config/companyConfig.js', async (original) => {
  const actual = await original();
  return { ...actual, getCompanyConfig: async () => ({ ...actual.DEFAULT_COMPANY_CONFIG, vatConfirmed: true, vatStatus: 'NOT_REGISTERED' }) };
});

const db = vi.hoisted(() => ({
  template: null,
  user: null,
  leads: [],
  quote: null,
  sendMail: vi.fn(async () => ({ success: true, messageId: 'test' })),
  quoteUpdateMany: vi.fn(async () => ({ count: 0 })),
  emailLogCreate: vi.fn(async ({ data }) => ({ id: 1, ...data })),
  leadCreate: vi.fn(async ({ data }) => ({ id: 10, ...data })),
  leadUpdate: vi.fn(async ({ data }) => ({ id: 9, ...data })),
  userCreate: vi.fn(async ({ data }) => ({ id: 1, ...data })),
  userUpdate: vi.fn(async ({ data }) => ({ id: 1, ...data })),
}));

vi.mock('../src/config/db.js', () => {
  const empty = { findUnique: async () => null, findFirst: async () => null, findMany: async () => [], upsert: async ({ create }) => create, create: async ({ data }) => data };
  const tables = {
    emailTemplate: { ...empty, findUnique: async () => db.template, findFirst: async () => db.template },
    lead: { ...empty, findUnique: async ({ where }) => db.leads.find((l) => l.id === where.id) || null, findMany: async () => db.leads, create: db.leadCreate, update: db.leadUpdate },
    user: { ...empty, findUnique: async () => db.user, create: db.userCreate, update: db.userUpdate },
  };
  tables.quote = { ...empty, findUnique: async () => db.quote, create: async ({ data }) => ({ id: 5, ...data }), updateMany: db.quoteUpdateMany };
  tables.emailLog = { ...empty, create: db.emailLogCreate };
  const prisma = new Proxy({}, { get: (_t, key) => (key === '$transaction' ? (fn) => fn(prisma) : tables[key] || empty) });
  return { prisma };
});

const { renderWelcomeEmailForService, renderStage2QuoteEmail, getQuoteServiceDisplayName, wrapCustomerEmailHtml } = await import('../src/services/twoStageEmailService.js');
const { ensureCustomerUser } = await import('../src/services/customerUserService.js');
const { resendQuoteProposal } = await import('../src/controllers/quotationsAndPaymentsController.js');
const { issueQuote } = await import('../src/services/quoteService.js');
const { realPhoneOrEmpty } = await import('../src/utils/phoneNormalizer.js');

const level3Body = fs.readFileSync(path.join(templatesDir, 'level-3.html'), 'utf8');
const welcome = (subject) => {
  db.template = { stageKey: 'STAGE_1_WELCOME_LEVEL_3', name: 'L3', subject, bodyHtml: level3Body, enabled: true };
  return renderWelcomeEmailForService({ serviceSlug: 'level-3', lead: { clientName: 'Sample Client', propertyAddress: '1 High Street, Uxbridge' }, attachments: [{ filename: 'sample.pdf' }] });
};

describe('welcome email', () => {
  it.each(['Your RICS Level 3 Home Survey | {{propertyAddress}}', '[WELCOME EMAIL] Your RICS Level 3 Home Survey | {{propertyAddress}}'])(
    'has no [WELCOME EMAIL] tag for template subject "%s"',
    async (subject) => {
      const email = await welcome(subject);
      expect(email.subject).toBe('Your RICS Level 3 Home Survey | 1 High Street, Uxbridge');
      expect(email.fullHtml).not.toMatch(/WELCOME EMAIL/);
      expect(email.fullHtml).toContain('Your RICS Level 3 Home Survey</div>');
    }
  );

  it('sends the same layout that the preview shows, with the wording unchanged', async () => {
    const email = await welcome('Your RICS Level 3 Home Survey | {{propertyAddress}}');
    expect(await wrapCustomerEmailHtml(email.bodyHtml, true, email.subject)).toBe(email.fullHtml);
    const words = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    expect(words(email.fullHtml)).toContain(words(email.bodyHtml));
    if (process.env.DUMP_DIR) fs.writeFileSync(path.join(process.env.DUMP_DIR, 'welcome.html'), email.fullHtml);
  });
});

describe('quote email service name', () => {
  it.each([
    ['Building L3 (RICS Level 3)', 'RICS Home Survey Level 3'],
    ['RICS Level 3 Building Survey', 'RICS Home Survey Level 3'],
    ['Homebuyer L2 (RICS Level 2)', 'RICS Home Survey Level 2'],
    ['RICS Level 2 Home Survey (with Valuation)', 'RICS Home Survey Level 2 with Valuation'],
    ['RICS Red Book Valuation (Matrimonial/Tax/Probate)', 'RICS Red Book Valuation'],
    ['Damp & Timber Survey', 'Damp & Timber Survey'],
    ['', 'RICS Home Survey'],
  ])('%s -> %s', (stored, shown) => expect(getQuoteServiceDisplayName(stored)).toBe(shown));

  it('uses the full name throughout the email', async () => {
    db.template = null;
    const email = await renderStage2QuoteEmail({ clientName: 'Sample Client', serviceType: 'Building L3 (RICS Level 3)', propertyAddress: '1 High Street, Uxbridge', totalAmount: 900, quoteLink: 'https://example.invalid/q' });
    const html = email.fullHtml || email.html || email.bodyHtml;
    expect(`${email.subject} ${html}`).not.toMatch(/Building L3/i);
    expect(html).toMatch(/RICS HOME SURVEY LEVEL 3/i);
    if (process.env.DUMP_DIR) fs.writeFileSync(path.join(process.env.DUMP_DIR, 'quote.html'), html);
  });
});

describe('quote without a real client email', () => {
  it.each(['client@example.co.uk', ' Client@Example.co.uk ', ''])('is refused before anything is saved or emailed: "%s"', async (clientEmail) => {
    db.userCreate.mockClear();
    await expect(issueQuote({ baseFee: 650, clientEmail, clientName: 'A', propertyAddress: '1 High Street' })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.userCreate).not.toHaveBeenCalled();
  });
});

describe('quote for a client found by email only', () => {
  // A zero fee stops issueQuote after the lead step, so nothing later (quote, emails) runs
  const issue = (propertyAddress) =>
    issueQuote({ baseFee: 0, clientEmail: 'jo@example.invalid', clientName: 'Jo Bloggs', clientPhone: '07911 123457', propertyAddress }).catch((e) => e);
  beforeEach(() => vi.clearAllMocks());

  it('saves the name, phone and address that were typed', async () => {
    db.leads = [];
    await issue('1 High Street, UB8 1HE');
    expect(db.leadCreate.mock.calls[0][0].data).toMatchObject({ clientName: 'Jo Bloggs', clientPhone: '07911 123457', propertyAddress: '1 High Street, UB8 1HE' });
  });

  it.each(['1 High Street', 'Subject Property'])('reuses the open lead for the same property (saved as "%s")', async (saved) => {
    db.leads = [{ id: 9, clientEmail: 'jo@example.invalid', clientName: 'Jo', propertyAddress: saved }];
    await issue('1 High Street, UB8 1HE');
    expect(db.leadCreate).not.toHaveBeenCalled();
    expect(db.leadUpdate.mock.calls[0][0].where).toEqual({ id: 9 });
  });

  it.each(['11 High Street', '22 Other Road'])('leaves an open lead for another property alone (%s)', async (saved) => {
    db.leads = [{ id: 9, clientEmail: 'jo@example.invalid', clientName: 'Jo', propertyAddress: saved }];
    await issue('1 High Street');
    expect(db.leadCreate).toHaveBeenCalledTimes(1);
    expect(db.leadUpdate).not.toHaveBeenCalled();
  });
});

describe('extras and drafts', () => {
  const drone = { name: 'Drone Roof & Flashing Inspection', amount: 120 };
  const issue = (over = {}) =>
    issueQuote({ baseFee: 650, discount: 50, clientEmail: 'jo@example.invalid', clientName: 'Jo', propertyAddress: '1 High Street', serviceType: 'Damp Survey', inclusions: JSON.stringify({ extras: [drone], discount: 50 }), ...over });
  beforeEach(() => {
    vi.clearAllMocks();
    db.leads = [{ id: 9, clientEmail: 'jo@example.invalid', clientName: 'Jo', propertyAddress: '1 High Street' }];
  });

  it('adds the extras to the fee once and remembers them', async () => {
    const { quote } = await issue({ asDraft: true });
    expect(quote).toMatchObject({ baseFee: 770, totalAmount: 720 + quote.vatAmount });
    expect(JSON.parse(quote.inclusions)).toEqual({ discount: 50, includedExtras: [drone], surveyType: 'Damp Survey' });
    // Sending the saved draft must not add them again
    const again = await issue({ asDraft: true, baseFee: quote.baseFee, inclusions: quote.inclusions });
    expect(again.quote).toMatchObject({ baseFee: 770, totalAmount: quote.totalAmount });
  });

  it('leaves the fee alone without extras', async () => {
    const { quote } = await issue({ asDraft: true, discount: 0, inclusions: undefined });
    expect(quote.baseFee).toBe(650);
  });

  it('keeps a draft internal: no account, email, lead change or replaced live quote', async () => {
    const res = await issue({ asDraft: true });
    expect(res).toMatchObject({ emailSent: false, quote: { status: 'DRAFT', sentAt: null } });
    expect(db.quoteUpdateMany.mock.calls[0][0].where.status).toEqual({ in: ['DRAFT'] });
    expect(db.userCreate).not.toHaveBeenCalled();
    expect(db.leadUpdate).not.toHaveBeenCalled();
    expect(db.emailLogCreate).not.toHaveBeenCalled();
    expect(db.sendMail).not.toHaveBeenCalled();
  });

  it('still sends a normal quote, with the extras in the total', async () => {
    db.user = null;
    const { quote } = await issue();
    expect(quote).toMatchObject({ status: 'SENT', baseFee: 770 });
    expect(db.quoteUpdateMany.mock.calls[0][0].where.status).toEqual({ in: ['DRAFT', 'SENT'] });
    expect(db.leadUpdate.mock.calls.at(-1)[0].data).toMatchObject({ status: 'QUOTE_SENT', estimatedValue: quote.totalAmount });
    expect(db.userCreate).toHaveBeenCalled();
    const mails = db.sendMail.mock.calls.map(([mail]) => JSON.stringify(mail));
    expect(mails.some((mail) => mail.includes('£720.00') && mail.includes('Drone Roof'))).toBe(true);
  }, 20000);

  it('issues a draft properly when it is sent from the list, without adding the extras again', async () => {
    db.user = null;
    db.quote = { id: 5, reference: 'QUO-5', status: 'DRAFT', leadId: 9, jobId: null, baseFee: 770, lead: db.leads[0], inclusions: JSON.stringify({ discount: 50, includedExtras: [drone], surveyType: 'Damp Survey' }) };
    const res = { status: () => res, json: vi.fn() };
    const next = vi.fn();
    await resendQuoteProposal({ params: { id: '5' }, user: { id: 1 } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(db.leadUpdate.mock.calls.at(-1)[0].data).toMatchObject({ status: 'QUOTE_SENT', serviceType: 'Damp Survey', estimatedValue: 720 });
    expect(db.sendMail.mock.calls.some(([mail]) => JSON.stringify(mail).includes('£720.00'))).toBe(true);
  }, 20000);

  it('names the extras in the email', async () => {
    db.template = null;
    const email = await renderStage2QuoteEmail({ serviceType: 'Damp Survey', quote: { baseFee: 770, totalAmount: 770, inclusions: JSON.stringify({ includedExtras: [drone] }) } });
    expect(email.html).toContain('Drone Roof &amp; Flashing Inspection');
    expect(email.html).toContain('£770.00');
  });
});

describe('dummy phone number', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is recognised in every format while real numbers are kept', () => {
    for (const dummy of ['+44 7700 900000', '07700 900000', '00447700900000', null]) expect(realPhoneOrEmpty(dummy)).toBe('');
    for (const real of ['07700 900123', '+44 7911 123457']) expect(realPhoneOrEmpty(real)).toBe(real);
  });

  it('is never saved on a new client account', async () => {
    db.user = null;
    await ensureCustomerUser({ email: 'a@example.invalid', name: 'A', phone: '+44 7700 900000' });
    expect(db.userCreate.mock.calls[0][0].data.phone).toBeNull();
  });

  it('is replaced once a real number is known, but a real number is not overwritten', async () => {
    db.user = { id: 1, role: 'CUSTOMER', status: 'PENDING', name: 'A', phone: '07700 900000' };
    await ensureCustomerUser({ email: 'a@example.invalid', name: 'A', phone: '07911 123457' });
    expect(db.userUpdate.mock.calls[0][0].data.phone).toBe('07911 123457');
    db.user = { ...db.user, phone: '07911 123457' };
    await ensureCustomerUser({ email: 'a@example.invalid', name: 'A', phone: '07911 999999' });
    expect(db.userUpdate).toHaveBeenCalledTimes(1);
  });
});
