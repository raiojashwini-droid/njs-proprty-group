import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P0 Regression Smoke Tests (Happy Path Across All 9 Flows)', () => {
  const TEST_PASSWORD = 'SmokeTestPassword123!';
  let adminToken;
  let customerToken;
  let surveyorToken;
  let surveyorUser;
  let createdLeadId;
  let createdQuoteId;
  let createdJobId;
  let createdTermId;
  let createdInvoiceId;

  async function resetTestDb() {
    await prisma.auditLog.deleteMany({});
    await prisma.notification.deleteMany({});
    await prisma.message.deleteMany({});
    await prisma.supportTicket.deleteMany({});
    await prisma.customerReview.deleteMany({});
    await prisma.callLog.deleteMany({});
    await prisma.complaintLog.deleteMany({});
    await prisma.invoice.deleteMany({});
    await prisma.term.deleteMany({});
    await prisma.quote.deleteMany({});
    await prisma.job.deleteMany({});
    await prisma.lead.deleteMany({});
    await prisma.surveyorProfile.deleteMany({});
    await prisma.user.deleteMany({});
  }

  beforeAll(async () => {
    await resetTestDb();
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: 'REGISTERED' },
      create: { key: 'vat_status', value: 'REGISTERED', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'vat_number' },
      update: { value: 'GB000000000' },
      create: { key: 'vat_number', value: 'GB000000000', category: 'FINANCIAL' },
    });
    const hashedPassword = await bcrypt.hash(TEST_PASSWORD, 10);

    await prisma.user.create({
      data: {
        name: 'Smoke Admin',
        email: 'smoke-admin@njspropertygroup.com',
        password: hashedPassword,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });

    surveyorUser = await prisma.user.create({
      data: {
        name: 'Smoke Surveyor',
        email: 'smoke-surveyor@njspropertygroup.com',
        password: hashedPassword,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });

    await prisma.user.create({
      data: {
        name: 'Smoke Customer',
        email: 'smoke-customer@example.com',
        password: hashedPassword,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('Flow 1: Public quote form creates a CRM lead', async () => {
    const res = await request(app)
      .post('/api/v1/public/enquiries')
      .send({
        customerName: 'Smoke Customer',
        customerEmail: 'smoke-customer@example.com',
        customerPhone: '07000000001',
        propertyAddress: '10 Smoke Test Road',
        propertyPostcode: 'SW1A 1AA',
        serviceName: 'RICS Level 2 Home Survey',
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data?.referenceId).toBeTruthy();
  });

  it('Flow 2: Login works for ADMIN, SURVEYOR, and CUSTOMER roles', async () => {
    const adminRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'smoke-admin@njspropertygroup.com', password: TEST_PASSWORD });
    expect(adminRes.status).toBe(200);
    adminToken = adminRes.body.data?.token;
    expect(adminToken).toBeTruthy();

    const srvRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'smoke-surveyor@njspropertygroup.com', password: TEST_PASSWORD });
    expect(srvRes.status).toBe(200);
    surveyorToken = srvRes.body.data?.token;
    expect(surveyorToken).toBeTruthy();

    const custRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'smoke-customer@example.com', password: TEST_PASSWORD });
    expect(custRes.status).toBe(200);
    customerToken = custRes.body.data?.token;
    expect(customerToken).toBeTruthy();
  });

  it('Flow 3: Admin lists leads and issues a quotation', async () => {
    const leadsRes = await request(app)
      .get('/api/v1/crm-and-leads')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(leadsRes.status).toBe(200);

    const leads = leadsRes.body.data?.leads || [];
    expect(leads.length).toBeGreaterThan(0);
    createdLeadId = leads[0].id;

    const quoteRes = await request(app)
      .post('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        leadId: createdLeadId,
        baseFee: 500,
        surveyType: 'RICS Level 2 Home Survey',
      });

    expect(quoteRes.status).toBe(201);
    createdQuoteId = quoteRes.body.data?.quote?.id;
    expect(createdQuoteId).toBeTruthy();
  });

  it('Flow 4: Customer views and accepts quotation (creates job, term, invoice)', async () => {
    const listRes = await request(app)
      .get('/api/v1/customer/quotations')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(listRes.status).toBe(200);

    const acceptRes = await request(app)
      .post(`/api/v1/customer/quotations/${createdQuoteId}/accept`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({});
    expect(acceptRes.status).toBe(200);

    createdJobId = acceptRes.body.data?.jobId;
    expect(createdJobId).toBeTruthy();
  });

  it('Flow 5: Customer fetches and signs Terms of Engagement', async () => {
    const termRes = await request(app)
      .get(`/api/v1/customer/terms-to-sign?quoteId=${createdQuoteId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(termRes.status).toBe(200);
    createdTermId = termRes.body.data?.term?.id;
    expect(createdTermId).toBeTruthy();

    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${createdTermId}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        signatureData: 'Smoke Customer',
        clientName: 'Smoke Customer',
      });
    expect(signRes.status).toBe(200);
    expect(signRes.body.data?.term?.signed).toBe(true);
  });

  it('Flow 6: Customer claims BACS, Admin settles BACS, Admin assigns surveyor', async () => {
    const invListRes = await request(app)
      .get('/api/v1/customer/invoices-and-payments')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(invListRes.status).toBe(200);
    const invoices = invListRes.body.data?.invoices || [];
    expect(invoices.length).toBeGreaterThan(0);
    createdInvoiceId = invoices[0].id;

    const claimRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${createdInvoiceId}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'BACS_TRANSFER', bacsRef: 'SMOKE-BACS-001' });
    expect(claimRes.status).toBe(200);

    const settleRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${createdInvoiceId}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bacsRef: 'SMOKE-BACS-001' });
    expect(settleRes.status).toBe(200);

    const futureDate = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const assignRes = await request(app)
      .patch(`/api/v1/survey-jobs/${createdJobId}/assign-surveyor`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        surveyorId: surveyorUser.id,
        inspectionDate: futureDate,
        inspectionTime: '10:00 - 13:00',
      });
    expect(assignRes.status).toBe(200);
  });

  it('Flow 7 & 8: Surveyor completes visit & uploads report, Admin QA approves, Customer sees report', async () => {
    const completeVisitRes = await request(app)
      .post(`/api/v1/surveyor/site-visits/${createdJobId}/complete`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .send({});
    expect(completeVisitRes.status).toBe(200);

    const minimalPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
      'utf8'
    );

    const uploadRes = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${createdJobId}`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .attach('reportFile', minimalPdf, {
        filename: 'smoke-test-report.pdf',
        contentType: 'application/pdf',
      })
      .field('conditionSummary', 'Smoke test inspection completed.');
    expect(uploadRes.status).toBe(200);

    const qaRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/${createdJobId}/qa-approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ releaseNow: true });
    expect(qaRes.status).toBe(200);

    const custReportsRes = await request(app)
      .get('/api/v1/customer/reports')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custReportsRes.status).toBe(200);
    const reports = custReportsRes.body.data?.reports || [];
    expect(reports.length).toBeGreaterThan(0);
  });

  it('Flow 9: Customer and Admin exchange messages', async () => {
    const contactsRes = await request(app)
      .get('/api/v1/customer/messages/contacts')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(contactsRes.status).toBe(200);
    const convId = contactsRes.body.data?.contacts?.[0]?.id;
    expect(convId).toBeTruthy();

    const custSendRes = await request(app)
      .post('/api/v1/customer/messages')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ conversationId: convId, content: 'Hello from smoke test customer' });
    expect(custSendRes.status).toBe(201);

    const adminSendRes = await request(app)
      .post('/api/v1/messages')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ conversationId: convId, content: 'Hello from smoke test admin' });
    expect(adminSendRes.status).toBe(201);
  });
});
