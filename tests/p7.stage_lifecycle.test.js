import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

const signToken = (user) =>
  jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('P7 Canonical 10-Stage Lifecycle & Tracker Sync', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let adminToken;
  let customerToken;
  let lead;
  let quote;
  let job;
  let term;
  let invoice;

  beforeAll(async () => {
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
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P7 Admin',
        email: `p7-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P7 Customer',
        email: `p7-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);

    lead = await prisma.lead.create({
      data: {
        reference: `P7-LEAD-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        propertyAddress: '77 Canonical Stage Road, London',
        postcode: 'SW1A 1AA',
        serviceType: 'RICS Level 2 Home Survey',
        status: 'NEW',
      },
    });
  });

  afterAll(async () => {
    if (job) {
      await prisma.auditLog.deleteMany({ where: { jobId: job.id } });
      await prisma.invoice.deleteMany({ where: { jobId: job.id } });
      await prisma.term.deleteMany({ where: { jobId: job.id } });
      await prisma.quote.deleteMany({ where: { jobId: job.id } });
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    if (lead) {
      await prisma.quote.deleteMany({ where: { leadId: lead.id } });
      await prisma.lead.deleteMany({ where: { id: lead.id } });
    }
    await prisma.notification.deleteMany({
      where: {
        OR: [
          { userId: customerUser?.id },
          { desc: { contains: `P7-` } },
        ],
      },
    });
    const ids = [adminUser?.id, customerUser?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('exposes canonical 10-stage model via /api/v1/survey-jobs/stage-model', async () => {
    const res = await request(app)
      .get('/api/v1/survey-jobs/stage-model')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.stages).toHaveLength(10);
    expect(res.body.data.labels.TERMS_SIGNED).toBe('Terms Signed');
    expect(res.body.data.surveyBookerBuckets).toBeTruthy();
  });

  it('runs quote issued -> accept -> sign terms -> claim BACS -> admin settle BACS with exact stages, audit logs, and tracker sync', async () => {
    // 1. Admin issues quote
    const issueRes = await request(app)
      .post('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        leadId: lead.id,
        baseFee: 500,
        vatRate: 20,
      });
    expect(issueRes.status).toBe(201);
    quote = issueRes.body.data.quote;

    // 2. Customer accepts quote -> job created at QUOTE_ACCEPTED
    const acceptRes = await request(app)
      .post(`/api/v1/customer/quotations/${quote.id}/accept`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({});
    expect(acceptRes.status).toBe(200);

    job = await prisma.job.findFirst({ where: { leadId: lead.id } });
    expect(job).toBeTruthy();
    expect(job.stage).toBe('QUOTE_ACCEPTED');

    term = await prisma.term.findFirst({ where: { jobId: job.id } });
    invoice = await prisma.invoice.findFirst({ where: { jobId: job.id } });
    expect(term).toBeTruthy();
    expect(invoice).toBeTruthy();

    // 3. Customer signs terms -> job advances to TERMS_SIGNED + audit log + admin notification
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${term.id}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ signatureData: 'P7 Customer' });
    expect(signRes.status).toBe(200);

    job = await prisma.job.findUnique({ where: { id: job.id } });
    expect(job.stage).toBe('TERMS_SIGNED');

    const signAudit = await prisma.auditLog.findFirst({
      where: { jobId: job.id, action: 'STAGE_CHANGED_QUOTE_ACCEPTED_TO_TERMS_SIGNED' },
    });
    expect(signAudit).toBeTruthy();

    const adminTermsNotif = await prisma.notification.findFirst({
      where: { role: 'ADMIN', type: 'terms', desc: { contains: job.reference } },
    });
    expect(adminTermsNotif).toBeTruthy();

    // Customer tracker immediately shows TERMS_SIGNED (step 4) with real timestamp
    const trackAfterSign = await request(app)
      .get(`/api/v1/customer/track-survey/${job.id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(trackAfterSign.status).toBe(200);
    expect(trackAfterSign.body.data.currentStage).toBe('TERMS_SIGNED');
    expect(trackAfterSign.body.data.currentStep).toBe(4);
    expect(trackAfterSign.body.data.termsStatus).toBe('Signed');
    expect(trackAfterSign.body.data.latestUpdate?.stage).toBe('TERMS_SIGNED');

    // 4. Customer claims BACS transfer -> stage stays TERMS_SIGNED, admin notified
    const bacsClaimRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoice.id}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'BACS' });
    expect(bacsClaimRes.status).toBe(200);

    const adminBacsNotif = await prisma.notification.findFirst({
      where: { role: 'ADMIN', type: 'PAYMENT', desc: { contains: invoice.invoiceNumber } },
    });
    expect(adminBacsNotif).toBeTruthy();

    // 5. Admin settles BACS payment -> job advances to PAID + audit log + tracker updates to step 5
    const settleRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoice.id}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bacsReference: `P7-BACS-${suffix}` });
    expect(settleRes.status).toBe(200);

    job = await prisma.job.findUnique({ where: { id: job.id } });
    expect(job.stage).toBe('PAID');

    const paidAudit = await prisma.auditLog.findFirst({
      where: { jobId: job.id, action: 'STAGE_CHANGED_TERMS_SIGNED_TO_PAID' },
    });
    expect(paidAudit).toBeTruthy();

    const trackAfterPay = await request(app)
      .get(`/api/v1/customer/track-survey/${job.id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(trackAfterPay.status).toBe(200);
    expect(trackAfterPay.body.data.currentStage).toBe('PAID');
    expect(trackAfterPay.body.data.currentStep).toBe(5);
    expect(trackAfterPay.body.data.paymentStatus).toBe('Paid');
  });
});
