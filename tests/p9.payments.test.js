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

const MINIMAL_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

describe('P9 Bank-Transfer-Only Flow, CLAIMED Status, Payment Table & Decimal Precision', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let adminToken;
  let customerToken;
  let job;
  let invoice;
  let partialInvoice;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P9 Admin',
        email: `p9-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P9 Customer',
        email: `p9-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);

    job = await prisma.job.create({
      data: {
        reference: `P9-JOB-${suffix}`,
        propertyAddress: '10 Bank Transfer Way, London',
        postcode: 'SW1A 1AA',
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        stage: 'TERMS_SIGNED',
      },
    });

    await prisma.term.create({
      data: {
        reference: `P9-TRM-${suffix}`,
        jobId: job.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        content: 'RICS Terms',
        signed: true,
        signedAt: new Date(),
      },
    });

    invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `P9-INV-${suffix}`,
        jobId: job.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        subtotal: 500.0,
        vatAmount: 100.0,
        total: 600.0,
        status: 'PENDING',
      },
    });

    partialInvoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `P9-PINV-${suffix}`,
        jobId: job.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        subtotal: 400.0,
        vatAmount: 80.0,
        total: 480.0,
        status: 'PENDING',
      },
    });
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({
      where: {
        OR: [
          { invoiceId: invoice?.id },
          { invoiceId: partialInvoice?.id },
          { reference: `UNMATCHED-${suffix}` },
        ],
      },
    });
    if (job) {
      await prisma.document.deleteMany({ where: { jobId: job.id } });
      await prisma.auditLog.deleteMany({ where: { jobId: job.id } });
      await prisma.invoice.deleteMany({ where: { jobId: job.id } });
      await prisma.term.deleteMany({ where: { jobId: job.id } });
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    await prisma.auditLog.deleteMany({
      where: { details: { contains: `UNMATCHED-${suffix}` } },
    });
    await prisma.notification.deleteMany({
      where: {
        OR: [
          { userId: customerUser?.id },
          { desc: { contains: `P9-` } },
        ],
      },
    });
    const ids = [adminUser?.id, customerUser?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('disables Stripe routes, rejects card payment attempts, and exposes unique payment reference + bankDetails', async () => {
    const stripeRouteRes = await request(app).post('/api/v1/payments/create-checkout-session').send({});
    expect(stripeRouteRes.status).toBe(404);

    const listRes = await request(app)
      .get('/api/v1/customer/invoices-and-payments')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.bankDetails).toBeTruthy();
    const invRow = listRes.body.data.invoices.find((i) => i.id === invoice.id);
    expect(invRow.status).toBe('PENDING');
    expect(invRow.paymentReference).toMatch(/^NJS-/);

    const cardRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoice.id}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'card' });
    expect(cardRes.status).toBe(400);
  });

  it('handles pending -> claimed (with PAYMENT_PROOF) -> verified-paid -> double-verify idempotency', async () => {
    // 1. Customer uploads PAYMENT_PROOF document
    const proofRes = await request(app)
      .post('/api/v1/uploads/document')
      .set('Authorization', `Bearer ${customerToken}`)
      .field('jobId', String(job.id))
      .field('type', 'PAYMENT_PROOF')
      .attach('file', MINIMAL_PDF_BUFFER, {
        filename: 'bank-transfer-receipt.pdf',
        contentType: 'application/pdf',
      });
    expect(proofRes.status).toBe(201);
    const proofDocId = proofRes.body.data.documentId;

    // 2. Customer clicks "I have made a bank transfer" -> CLAIMED (never PAID!)
    const claimRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoice.id}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'BACS', proofDocumentId: proofDocId });
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.data.invoice.status).toBe('CLAIMED');
    expect(claimRes.body.data.payment.status).toBe('CLAIMED');
    expect(claimRes.body.data.payment.proofDocumentId).toBe(proofDocId);

    const jobAfterClaim = await prisma.job.findUnique({ where: { id: job.id } });
    expect(jobAfterClaim.stage).toBe('TERMS_SIGNED'); // NEVER advanced to PAID by customer claim!

    // 3. Admin verifies funds -> PAID + Payment VERIFIED + Job stage PAID
    const settleRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoice.id}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 600,
        bacsReference: `VERIFIED-${suffix}`,
        notes: 'Cleared in full on bank statement',
      });
    expect(settleRes.status).toBe(200);
    expect(settleRes.body.data.invoice.status).toBe('PAID');
    expect(settleRes.body.data.payment.status).toBe('VERIFIED');

    const jobAfterVerify = await prisma.job.findUnique({ where: { id: job.id } });
    expect(jobAfterVerify.stage).toBe('PAID');

    const paymentCountBefore = await prisma.payment.count({ where: { invoiceId: invoice.id } });

    // 4. Double-verify idempotency
    const secondSettle = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoice.id}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 600, bacsReference: `VERIFIED-${suffix}` });
    expect(secondSettle.status).toBe(200);
    expect(secondSettle.body.data.alreadyPaid).toBe(true);

    const paymentCountAfter = await prisma.payment.count({ where: { invoiceId: invoice.id } });
    expect(paymentCountAfter).toBe(paymentCountBefore);
  });

  it('supports unmatched payments, partial payment notes, and outstanding reminders with max limit', async () => {
    const unmatchedRes = await request(app)
      .post('/api/v1/quotations-and-payments/payments/unmatched')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 250.5,
        reference: `UNMATCHED-${suffix}`,
        notes: 'Received without job reference',
      });
    expect(unmatchedRes.status).toBe(201);
    expect(unmatchedRes.body.data.payment.status).toBe('UNMATCHED');
    expect(unmatchedRes.body.data.payment.invoiceId).toBeNull();

    // Partial payment leaves invoice PENDING/unpaid
    const partialRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${partialInvoice.id}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 200, bacsReference: `PARTIAL-${suffix}` });
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.data.partialPayment).toBe(true);
    expect(partialRes.body.data.payment.status).toBe('PARTIAL');

    const checkPartial = await prisma.invoice.findUnique({ where: { id: partialInvoice.id } });
    expect(checkPartial.status).toBe('PENDING');

    // Outstanding list + reminder tracking
    const outRes = await request(app)
      .get('/api/v1/quotations-and-payments/invoices/outstanding')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(outRes.status).toBe(200);
    expect(outRes.body.data.invoices.some((i) => i.id === partialInvoice.id)).toBe(true);

    const remRes = await request(app)
      .post('/api/v1/quotations-and-payments/invoices/send-reminders')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ maxReminders: 2 });
    expect(remRes.status).toBe(200);
    expect(remRes.body.data.sentCount).toBeGreaterThanOrEqual(1);
  });
});
