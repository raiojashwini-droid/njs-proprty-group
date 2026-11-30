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

describe('P11 Quote Soft Delete, 409 Guards, Restore & Role Permissions', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let surveyorUser;
  let adminToken;
  let customerToken;
  let surveyorToken;
  let lead;
  let deletableQuote;
  let acceptedQuote;
  let jobWithInvoice;
  let quoteWithInvoice;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P11 Admin',
        email: `p11-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P11 Customer',
        email: `p11-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P11 Surveyor',
        email: `p11-surv-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);
    surveyorToken = signToken(surveyorUser);

    lead = await prisma.lead.create({
      data: {
        reference: `P11-LEAD-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        propertyAddress: '11 Soft Delete Close, London',
        postcode: 'SW1A 1AA',
        status: 'QUOTE_SENT',
      },
    });

    deletableQuote = await prisma.quote.create({
      data: {
        reference: `P11-DEL-${suffix}`,
        leadId: lead.id,
        baseFee: 400,
        vatRate: 20,
        vatAmount: 80,
        totalAmount: 480,
        status: 'SENT',
      },
    });

    acceptedQuote = await prisma.quote.create({
      data: {
        reference: `P11-ACC-${suffix}`,
        baseFee: 500,
        vatRate: 20,
        vatAmount: 100,
        totalAmount: 600,
        status: 'ACCEPTED',
      },
    });

    jobWithInvoice = await prisma.job.create({
      data: {
        reference: `P11-JOB-${suffix}`,
        propertyAddress: '12 Linked Invoice St, London',
        postcode: 'SW1A 1AA',
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        stage: 'TERMS_SIGNED',
      },
    });

    quoteWithInvoice = await prisma.quote.create({
      data: {
        reference: `P11-QINV-${suffix}`,
        jobId: jobWithInvoice.id,
        baseFee: 300,
        vatRate: 20,
        vatAmount: 60,
        totalAmount: 360,
        status: 'SENT',
      },
    });

    await prisma.invoice.create({
      data: {
        invoiceNumber: `P11-INV-${suffix}`,
        jobId: jobWithInvoice.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        subtotal: 300,
        vatAmount: 60,
        total: 360,
        status: 'PENDING',
      },
    });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({
      where: {
        OR: [
          { details: { contains: `P11-` } },
          { jobId: jobWithInvoice?.id },
        ],
      },
    });
    if (jobWithInvoice) {
      await prisma.invoice.deleteMany({ where: { jobId: jobWithInvoice.id } });
      await prisma.quote.deleteMany({ where: { jobId: jobWithInvoice.id } });
      await prisma.job.deleteMany({ where: { id: jobWithInvoice.id } });
    }
    const qIds = [deletableQuote?.id, acceptedQuote?.id, quoteWithInvoice?.id].filter(Boolean);
    if (qIds.length) {
      await prisma.quote.deleteMany({ where: { id: { in: qIds } } });
    }
    if (lead) {
      await prisma.lead.deleteMany({ where: { id: lead.id } });
    }
    const uIds = [adminUser?.id, customerUser?.id, surveyorUser?.id].filter(Boolean);
    if (uIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: uIds } } });
    }
  });

  it('denies non-admin roles (customer and surveyor get 403)', async () => {
    const custRes = await request(app)
      .delete(`/api/v1/quotations-and-payments/quotes/${deletableQuote.id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custRes.status).toBe(403);

    const survRes = await request(app)
      .delete(`/api/v1/quotations-and-payments/quotes/${deletableQuote.id}`)
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(survRes.status).toBe(403);
  });

  it('blocks deletion (409) when quote is ACCEPTED or has a linked invoice', async () => {
    const accRes = await request(app)
      .delete(`/api/v1/quotations-and-payments/quotes/${acceptedQuote.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(accRes.status).toBe(409);

    const invRes = await request(app)
      .delete(`/api/v1/quotations-and-payments/quotes/${quoteWithInvoice.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(invRes.status).toBe(409);
  });

  it('soft-deletes SENT quote, updates lead to CONTACTED, excludes from lists, and supports restore', async () => {
    const delRes = await request(app)
      .delete(`/api/v1/quotations-and-payments/quotes/${deletableQuote.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);

    // Still in DB with deletedAt set
    const dbRow = await prisma.quote.findUnique({ where: { id: deletableQuote.id } });
    expect(dbRow.deletedAt).toBeTruthy();
    expect(dbRow.deletedById).toBe(adminUser.id);

    // Lead remains intact and status updated to CONTACTED
    const updatedLead = await prisma.lead.findUnique({ where: { id: lead.id } });
    expect(updatedLead).toBeTruthy();
    expect(updatedLead.status).toBe('CONTACTED');

    // Excluded from admin list and customer list
    const adminList = await request(app)
      .get('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.data.quotes.some((q) => q.id === deletableQuote.id)).toBe(false);

    const custList = await request(app)
      .get('/api/v1/customer/quotations')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custList.status).toBe(200);
    expect(custList.body.data.quotes.some((q) => q.numericId === deletableQuote.id)).toBe(false);

    // Restore endpoint brings it back
    const restoreRes = await request(app)
      .post(`/api/v1/quotations-and-payments/quotes/${deletableQuote.id}/restore`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(restoreRes.status).toBe(200);

    const adminListAfter = await request(app)
      .get('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminListAfter.body.data.quotes.some((q) => q.id === deletableQuote.id)).toBe(true);
  });
});
