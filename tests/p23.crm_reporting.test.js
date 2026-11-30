import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { sendDailyFollowUpDigest } from '../src/services/followUpService.js';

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

describe('P23 Admin CRM Reporting, Single Query Layer, Follow-Ups, Property History & CSV Export', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let adminToken;
  let customerToken;
  let lead;
  let job;
  let oldQuote;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP23Pass!99', 10);
    adminUser = await prisma.user.create({
      data: { name: 'P23 Admin', email: `p23-admin-${suffix}@test.local`, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P23 Customer', email: `p23-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);

    lead = await prisma.lead.create({
      data: {
        reference: `P23-LEAD-${suffix}`,
        clientName: 'P23 Client',
        clientEmail: customerUser.email,
        propertyAddress: '23 Analytics Way, Ealing',
        postcode: 'W5 9ZZ',
        serviceType: 'RICS Level 2 Home Survey',
        source: 'WEBSITE',
        status: 'QUOTE_SENT',
      },
    });

    job = await prisma.job.create({
      data: {
        reference: `P23-JOB-${suffix}`,
        leadId: lead.id,
        clientId: customerUser.id,
        clientName: 'P23 Client',
        clientEmail: customerUser.email,
        propertyAddress: '23 Analytics Way, Ealing',
        postcode: 'W5 9ZZ',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'COMPLETE',
        invoices: {
          create: {
            invoiceNumber: `P23-INV-${suffix}`,
            clientName: 'P23 Client',
            clientEmail: customerUser.email,
            subtotal: 500,
            vatAmount: 100,
            total: 600,
            status: 'PAID',
            paidAt: new Date(),
          },
        },
      },
    });

    // Old SENT quote (> 5 days ago) to trigger auto follow-up
    oldQuote = await prisma.quote.create({
      data: {
        reference: `P23-QUO-${suffix}`,
        leadId: lead.id,
        jobId: job.id,
        baseFee: 400,
        vatRate: 20,
        vatAmount: 80,
        totalAmount: 480,
        status: 'SENT',
        createdAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      },
    });
  });

  afterAll(async () => {
    await prisma.followUp.deleteMany({ where: { OR: [{ leadId: lead.id }, { jobId: job.id }] } });
    await prisma.quote.deleteMany({ where: { id: oldQuote.id } });
    await prisma.invoice.deleteMany({ where: { jobId: job.id } });
    await prisma.job.deleteMany({ where: { id: job.id } });
    await prisma.lead.deleteMany({ where: { id: lead.id } });
    await prisma.user.deleteMany({ where: { id: { in: [adminUser.id, customerUser.id] } } });
  });

  it('enforces ADMIN-only access and matches Dashboard KPIs identically to Reports & raw DB aggregates', async () => {
    expect(
      (await request(app).get('/api/v1/reports-and-analytics/crm-summary').set('Authorization', `Bearer ${customerToken}`)).status
    ).toBe(403);

    const [dashRes, metricsRes, summaryRes, rawPaidAgg] = await Promise.all([
      request(app).get('/api/v1/dashboard/stats').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/reports-and-analytics/metrics').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/reports-and-analytics/crm-summary').set('Authorization', `Bearer ${adminToken}`),
      prisma.invoice.aggregate({ where: { status: 'PAID' }, _sum: { total: true } }),
    ]);

    expect(dashRes.status).toBe(200);
    expect(metricsRes.status).toBe(200);
    expect(summaryRes.status).toBe(200);

    const expectedPaid = Number(new Prisma.Decimal(rawPaidAgg._sum.total || 0).toFixed(2));
    expect(dashRes.body.data.totalRevenue).toBe(expectedPaid);
    expect(metricsRes.body.data.totalRevenue).toBe(expectedPaid);
    expect(summaryRes.body.data.totalRevenue).toBe(expectedPaid);
    expect(dashRes.body.data.conversionRate).toBe(summaryRes.body.data.conversionFunnel.conversionRate);
    expect(dashRes.body.data.completedReports).toBe(summaryRes.body.data.completedReports);
  });

  it('exports CSV reports, returns property history, and creates & completes overdue quote follow-ups', async () => {
    // 1. Digest scan auto-creates FollowUp for old SENT quote
    const digestRes = await sendDailyFollowUpDigest();
    expect(digestRes.dueCount).toBeGreaterThanOrEqual(1);

    const fuList = await request(app)
      .get('/api/v1/reports-and-analytics/follow-ups')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fuList.status).toBe(200);
    const matchingFu = fuList.body.data.followUps.find((f) => f.leadId === lead.id);
    expect(matchingFu).toBeTruthy();

    const doneRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/follow-ups/${matchingFu.id}/done`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(doneRes.status).toBe(200);
    expect(doneRes.body.data.followUp.doneAt).toBeTruthy();

    // 2. CSV exports
    for (const type of ['revenue', 'funnel', 'sources', 'surveyors', 'complaints']) {
      const csvRes = await request(app)
        .get(`/api/v1/reports-and-analytics/export?type=${type}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers['content-type']).toContain('text/csv');
    }

    // 3. Property history by postcode
    const propRes = await request(app)
      .get('/api/v1/reports-and-analytics/property-history?postcode=W5%209ZZ')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(propRes.status).toBe(200);
    expect(propRes.body.data.jobs.some((j) => j.id === job.id)).toBe(true);
  });
});
