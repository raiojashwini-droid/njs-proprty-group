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

describe('P63 Customer Quotations Endpoint Regression', () => {
  const suffix = Date.now();
  let emptyCustomer;
  let testCustomer;
  let emptyToken;
  let testToken;
  let lead;
  let job;
  const createdQuoteIds = [];

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    emptyCustomer = await prisma.user.create({
      data: {
        name: 'P63 Empty Customer',
        email: `p63-empty-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    testCustomer = await prisma.user.create({
      data: {
        name: 'P63 Test Customer',
        email: `p63-test-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    emptyToken = signToken(emptyCustomer);
    testToken = signToken(testCustomer);

    lead = await prisma.lead.create({
      data: {
        reference: `P63-LEAD-${suffix}`,
        clientName: testCustomer.name,
        clientEmail: testCustomer.email,
        propertyAddress: '10 P63 Terrace, London',
        postcode: 'W1A 1AA',
        serviceType: 'RICS Level 2 Home Survey',
      },
    });

    job = await prisma.job.create({
      data: {
        reference: `P63-JOB-${suffix}`,
        clientId: testCustomer.id,
        leadId: lead.id,
        clientName: testCustomer.name,
        clientEmail: testCustomer.email,
        propertyAddress: '10 P63 Terrace, London',
        postcode: 'W1A 1AA',
        serviceType: 'RICS Level 2 Home Survey',
      },
    });

    const sentQuote = await prisma.quote.create({
      data: {
        reference: `P63-QUO-SENT-${suffix}`,
        jobId: job.id,
        leadId: lead.id,
        baseFee: 450,
        vatRate: 20,
        vatAmount: 90,
        totalAmount: 540,
        status: 'SENT',
        inclusions: JSON.stringify({ surveyType: 'RICS Level 2 Home Survey' }),
      },
    });
    const acceptedQuote = await prisma.quote.create({
      data: {
        reference: `P63-QUO-ACC-${suffix}`,
        jobId: job.id,
        leadId: lead.id,
        baseFee: 500,
        vatRate: 20,
        vatAmount: 100,
        totalAmount: 600,
        status: 'ACCEPTED',
        acceptedAt: new Date(),
        inclusions: JSON.stringify({ surveyType: 'RICS Level 3 Building Survey' }),
      },
    });
    const deletedQuote = await prisma.quote.create({
      data: {
        reference: `P63-QUO-DEL-${suffix}`,
        jobId: job.id,
        leadId: lead.id,
        baseFee: 300,
        vatRate: 20,
        vatAmount: 60,
        totalAmount: 360,
        status: 'SENT',
        deletedAt: new Date(),
      },
    });
    const invalidInclusionsQuote = await prisma.quote.create({
      data: {
        reference: `P63-QUO-BADJSON-${suffix}`,
        leadId: lead.id,
        jobId: null,
        baseFee: 400,
        vatRate: 20,
        vatAmount: 80,
        totalAmount: 480,
        status: 'SENT',
        inclusions: 'not-valid-json{{{plain text',
      },
    });
    createdQuoteIds.push(sentQuote.id, acceptedQuote.id, deletedQuote.id, invalidInclusionsQuote.id);
  });

  afterAll(async () => {
    if (createdQuoteIds.length > 0) {
      await prisma.quote.deleteMany({ where: { id: { in: createdQuoteIds } } });
    }
    if (job?.id) await prisma.job.deleteMany({ where: { id: job.id } });
    if (lead?.id) await prisma.lead.deleteMany({ where: { id: lead.id } });
    await prisma.user.deleteMany({ where: { id: { in: [emptyCustomer.id, testCustomer.id] } } });
  });

  it('returns 200 with empty quotes array when customer has no quotes', async () => {
    const res = await request(app)
      .get('/api/v1/customer/quotations')
      .set('Authorization', `Bearer ${emptyToken}`);
    expect(res.status).toBe(200);
    expect(res.body?.data?.quotes).toEqual([]);
    expect(res.body?.data?.total).toBe(0);
  });

  it('returns SENT, ACCEPTED, and invalid-inclusions quotes as numbers, and excludes soft-deleted quotes', async () => {
    const res = await request(app)
      .get('/api/v1/customer/quotations')
      .set('Authorization', `Bearer ${testToken}`);

    expect(res.status).toBe(200);
    const quotes = res.body?.data?.quotes || [];
    const refs = quotes.map((q) => q.reference);

    expect(refs).toContain(`P63-QUO-SENT-${suffix}`);
    expect(refs).toContain(`P63-QUO-ACC-${suffix}`);
    expect(refs).toContain(`P63-QUO-BADJSON-${suffix}`);
    expect(refs).not.toContain(`P63-QUO-DEL-${suffix}`);

    const sent = quotes.find((q) => q.reference === `P63-QUO-SENT-${suffix}`);
    expect(typeof sent.baseFee).toBe('number');
    expect(sent.baseFee).toBe(450);
    expect(sent.totalAmount).toBe(540);
    expect(sent.isAccepted).toBe(false);

    const acc = quotes.find((q) => q.reference === `P63-QUO-ACC-${suffix}`);
    expect(acc.isAccepted).toBe(true);
  });
});
