import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P41: Instant Terms Signed Tracker, Payment Claimed -> Verified Idempotency & Reminder Cap', () => {
  let adminToken;
  let customerToken;
  let jobId;
  let termId;
  let invoiceId;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p41-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P41 Admin',
        email: 'p41-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });

    const custEmail = `p41-cust-${Date.now()}@test.local`;
    const customer = await prisma.user.create({
      data: {
        name: 'P41 Customer',
        email: custEmail,
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    const job = await prisma.job.create({
      data: {
        reference: `NJS-P41-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '41 Tracker Road, London',
        postcode: 'W5 4PP',
        clientId: customer.id,
        clientName: customer.name,
        clientEmail: customer.email,
        stage: 'QUOTE_ACCEPTED',
      },
    });
    jobId = job.id;

    const term = await prisma.term.create({
      data: {
        reference: `TRM-P41-${Date.now()}`,
        jobId: job.id,
        clientName: customer.name,
        clientEmail: customer.email,
        content: '<p>Standard Terms</p>',
        signed: false,
      },
    });
    termId = term.id;

    const invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `INV-P41-${Date.now()}`,
        jobId: job.id,
        clientName: customer.name,
        clientEmail: customer.email,
        subtotal: 500,
        vatAmount: 100,
        total: 600,
        status: 'PENDING',
        bacsReference: job.reference,
      },
    });
    invoiceId = invoice.id;

    const [aLogin, cLogin] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: admin.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: custEmail, password: 'TestPass123!' }),
    ]);
    adminToken = aLogin.body.data.token;
    customerToken = cLogin.body.data.token;
  });

  it('updates tracker immediately on Terms sign, enforces reminder cap (max 3), and settles BACS idempotently', async () => {
    // 1. Customer signs terms -> Job.stage immediately becomes TERMS_SIGNED
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ signatureData: 'P41 Customer' });
    expect(signRes.status).toBe(200);

    const trackAfterSign = await request(app)
      .get(`/api/v1/customer/track-survey/${jobId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(trackAfterSign.status).toBe(200);
    expect(trackAfterSign.body.data.currentStage).toBe('TERMS_SIGNED');
    expect(trackAfterSign.body.data.termsStatus).toBe('Signed');

    // 2. Payment reminders capped at 3
    for (let i = 1; i <= 3; i += 1) {
      const r = await request(app)
        .post(`/api/v1/survey-jobs/${jobId}/payments/reminder`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(r.status).toBe(200);
    }
    const fourthReminder = await request(app)
      .post(`/api/v1/survey-jobs/${jobId}/payments/reminder`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fourthReminder.status).toBe(400);

    // 3. Customer claims bank transfer -> CLAIMED + AuditLog
    const claimRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoiceId}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'BACS', bacsReference: 'BACS-P41' });
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.data.invoice.status).toBe('CLAIMED');

    // 4. Admin verifies & marks paid -> PAID + idempotent on second call
    const settle1 = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoiceId}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountPaid: 600, receivedDate: '2026-11-27', bacsReference: 'BACS-P41' });
    expect(settle1.status).toBe(200);
    expect(settle1.body.data.invoice.status).toBe('PAID');

    const settle2 = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoiceId}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountPaid: 600 });
    expect(settle2.status).toBe(200);
    expect(settle2.body.data.alreadyPaid).toBe(true);
    expect(settle2.body.data.emailSent).toBe(false);

    const trackAfterPaid = await request(app)
      .get(`/api/v1/customer/track-survey/${jobId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(trackAfterPaid.body.data.currentStage).toBe('PAID');
    expect(trackAfterPaid.body.data.paymentStatus).toBe('Paid');
  });
});
