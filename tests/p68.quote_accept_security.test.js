import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

describe('P68: Server-Authoritative Customer Quote Acceptance, Strict ID/Ownership & Admin Status State Machine', () => {
  const createdIds = { users: [], leads: [], jobs: [], quotes: [] };
  let cust1;
  let cust2;
  let adminUser;
  let cust1Token;
  let cust2Token;
  let adminToken;
  let quote1;

  beforeAll(async () => {
    const suffix = `${Date.now()}`;
    cust1 = await prisma.user.create({
      data: {
        name: 'P68 Customer One',
        email: `p68-c1-${suffix}@example.com`,
        password: 'hash',
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    cust2 = await prisma.user.create({
      data: {
        name: 'P68 Customer Two',
        email: `p68-c2-${suffix}@example.com`,
        password: 'hash',
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    adminUser = await prisma.user.create({
      data: {
        name: 'P68 Admin',
        email: `p68-admin-${suffix}@example.com`,
        password: 'hash',
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });
    createdIds.users.push(cust1.id, cust2.id, adminUser.id);

    const sign = (u, extra = {}) =>
      jwt.sign({ id: u.id, email: u.email, role: u.role, name: u.name, tokenVersion: u.tokenVersion ?? 0, ...extra }, env.JWT_SECRET, {
        expiresIn: '1h',
      });
    cust1Token = sign(cust1);
    cust2Token = sign(cust2);
    adminToken = sign(adminUser, { adminLevel: 'OWNER', twoFactorVerified: true });

    const lead1 = await prisma.lead.create({
      data: {
        reference: `NJS-P68-${suffix.slice(-6)}`,
        clientName: cust1.name,
        clientEmail: cust1.email,
        propertyAddress: '22 Queen Street, Guildford',
        postcode: 'GU1 4AA',
        serviceType: 'RICS Level 2 Home Survey (Homebuyer)',
        status: 'QUOTE_SENT',
      },
    });
    createdIds.leads.push(lead1.id);

    const job1 = await prisma.job.create({
      data: {
        reference: `JOB-P68-${suffix.slice(-6)}`,
        clientName: cust1.name,
        clientEmail: cust1.email,
        clientId: cust1.id,
        propertyAddress: '22 Queen Street, Guildford',
        postcode: 'GU1 4AA',
        serviceType: 'RICS Level 2 Home Survey (Homebuyer)',
        stage: 'QUOTE_ISSUED',
        leadId: lead1.id,
      },
    });
    createdIds.jobs.push(job1.id);

    quote1 = await prisma.quote.create({
      data: {
        reference: `QTE-P68-${suffix.slice(-6)}`,
        leadId: lead1.id,
        jobId: job1.id,
        baseFee: 550.0,
        vatRate: 20.0,
        vatAmount: 110.0,
        totalAmount: 660.0,
        status: 'SENT',
      },
    });
    createdIds.quotes.push(quote1.id);
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { jobId: { in: createdIds.jobs }, action: 'QUOTE_STATUS_UPDATED' } });
    await prisma.invoice.deleteMany({ where: { jobId: { in: createdIds.jobs } } });
    await prisma.term.deleteMany({ where: { jobId: { in: createdIds.jobs } } });
    await prisma.quote.deleteMany({ where: { id: { in: createdIds.quotes } } });
    await prisma.job.deleteMany({ where: { id: { in: createdIds.jobs } } });
    await prisma.lead.deleteMany({ where: { id: { in: createdIds.leads } } });
    await prisma.user.deleteMany({ where: { id: { in: createdIds.users } } });
  });

  it('returns id and reference in GET /customer/quotations, blocks cross-customer and unknown accept with 404, and accepts idempotently', async () => {
    const listRes = await request(app)
      .get('/api/v1/customer/quotations')
      .set('Authorization', `Bearer ${cust1Token}`);
    expect(listRes.status).toBe(200);
    const listed = listRes.body.data.quotes.find((q) => q.id === quote1.id);
    expect(listed).toBeTruthy();
    expect(listed.id).toBe(quote1.id);
    expect(listed.reference).toBe(quote1.reference);

    // Another customer's quote -> 404 (same message as nonexistent)
    const otherRes = await request(app)
      .post(`/api/v1/customer/quotations/${quote1.id}/accept`)
      .set('Authorization', `Bearer ${cust2Token}`);
    expect(otherRes.status).toBe(404);

    // Nonexistent id -> 404 with identical message
    const unknownRes = await request(app)
      .post('/api/v1/customer/quotations/99999999/accept')
      .set('Authorization', `Bearer ${cust1Token}`);
    expect(unknownRes.status).toBe(404);
    expect(otherRes.body.message).toBe(unknownRes.body.message);

    // Fuzzy prefix-stripped ref must NOT match -> 404
    const fuzzyRef = quote1.reference.replace(/^QTE-/i, 'QUO-');
    const fuzzyRes = await request(app)
      .post(`/api/v1/customer/quotations/${fuzzyRef}/accept`)
      .set('Authorization', `Bearer ${cust1Token}`);
    expect(fuzzyRes.status).toBe(404);

    // Happy path accept using database id
    const accept1 = await request(app)
      .post(`/api/v1/customer/quotations/${quote1.id}/accept`)
      .set('Authorization', `Bearer ${cust1Token}`);
    expect(accept1.status).toBe(200);
    expect(accept1.body.data.status).toBe('ACCEPTED');
    expect(accept1.body.data.id).toBe(quote1.id);

    const termsAfter1 = await prisma.term.findMany({ where: { jobId: quote1.jobId } });
    const invoicesAfter1 = await prisma.invoice.findMany({ where: { jobId: quote1.jobId } });
    expect(termsAfter1.length).toBe(1);
    expect(invoicesAfter1.length).toBe(1);

    // Accept twice -> idempotent, no duplicate term/invoice
    const accept2 = await request(app)
      .post(`/api/v1/customer/quotations/${quote1.id}/accept`)
      .set('Authorization', `Bearer ${cust1Token}`);
    expect(accept2.status).toBe(200);
    expect(accept2.body.data.alreadyAccepted).toBe(true);

    const termsAfter2 = await prisma.term.findMany({ where: { jobId: quote1.jobId } });
    const invoicesAfter2 = await prisma.invoice.findMany({ where: { jobId: quote1.jobId } });
    expect(termsAfter2.length).toBe(1);
    expect(invoicesAfter2.length).toBe(1);
  });

  it('blocks CUSTOMER from PATCH /quotations-and-payments/quotes/:id/status (403) and enforces enum + transition validation (400) + audit log', async () => {
    const custPatch = await request(app)
      .patch(`/api/v1/quotations-and-payments/quotes/${quote1.id}/status`)
      .set('Authorization', `Bearer ${cust1Token}`)
      .send({ status: 'ACCEPTED' });
    expect(custPatch.status).toBe(403);

    // Invalid enum value -> 400 (not 500)
    const badEnum = await request(app)
      .patch(`/api/v1/quotations-and-payments/quotes/${quote1.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'NOT_A_REAL_STATUS' });
    expect(badEnum.status).toBe(400);

    // Disallowed transition ACCEPTED -> DRAFT -> 400
    const badTransition = await request(app)
      .patch(`/api/v1/quotations-and-payments/quotes/${quote1.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'DRAFT' });
    expect(badTransition.status).toBe(400);

    // Valid transition ACCEPTED -> SUPERSEDED -> 200 + AuditLog
    const okTransition = await request(app)
      .patch(`/api/v1/quotations-and-payments/quotes/${quote1.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'SUPERSEDED' });
    expect(okTransition.status).toBe(200);
    expect(okTransition.body.data.quote.status).toBe('SUPERSEDED');

    const audit = await prisma.auditLog.findFirst({
      where: { jobId: quote1.jobId, action: 'QUOTE_STATUS_UPDATED' },
    });
    expect(audit).toBeTruthy();
  });
});
