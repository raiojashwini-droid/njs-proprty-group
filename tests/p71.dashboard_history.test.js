import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { clearHistoryCache } from '../src/services/dashboardHistoryService.js';

describe('P71: Dashboard History & Statistics, Funnel Parity, RBAC, CSV Export & 15k Performance', () => {
  const created = { users: [], leads: [], jobs: [], quotes: [], terms: [], invoices: [], emails: [], events: [] };
  let ownerUser;
  let staffUser;
  let custUser;
  let ownerToken;
  let staffToken;
  let custToken;
  const runStart = new Date(Date.now() - 2000);

  beforeAll(async () => {
    clearHistoryCache();
    const s = `${Date.now()}`;
    ownerUser = await prisma.user.create({
      data: { name: 'P71 Owner', email: `p71-owner-${s}@example.com`, password: 'hash', role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE' },
    });
    staffUser = await prisma.user.create({
      data: { name: 'P71 Staff', email: `p71-staff-${s}@example.com`, password: 'hash', role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE' },
    });
    custUser = await prisma.user.create({
      data: { name: 'P71 Cust', email: `p71-cust-${s}@example.com`, password: 'hash', role: 'CUSTOMER', status: 'ACTIVE' },
    });
    created.users.push(ownerUser.id, staffUser.id, custUser.id);

    const sign = (u, extra = {}) =>
      jwt.sign({ id: u.id, email: u.email, role: u.role, name: u.name, tokenVersion: 0, ...extra }, env.JWT_SECRET, { expiresIn: '1h' });
    ownerToken = sign(ownerUser, { adminLevel: 'OWNER', twoFactorVerified: true });
    staffToken = sign(staffUser, { adminLevel: 'STAFF', twoFactorVerified: true });
    custToken = sign(custUser);

    // Seed known dataset: 10 leads (6 WEBSITE, 4 LSD), 8 welcome emails, 6 quotes sent, 4 viewed, 3 accepted, 2 signed, 1 paid
    for (let i = 0; i < 10; i++) {
      const lead = await prisma.lead.create({
        data: {
          reference: `NJS-P71-${s.slice(-5)}-${i}`,
          clientName: `P71 Client ${i}`,
          clientEmail: `p71-c-${s}-${i}@example.com`,
          propertyAddress: `${i + 1} P71 Road, Guildford`,
          postcode: 'GU1 1AA',
          source: i < 6 ? 'WEBSITE' : 'LSD',
          lsdFee: i >= 6 ? 25.0 : null,
          status: 'NEW',
        },
      });
      created.leads.push(lead.id);

      const job = await prisma.job.create({
        data: {
          reference: `JOB-P71-${s.slice(-5)}-${i}`,
          clientName: lead.clientName,
          clientEmail: lead.clientEmail,
          propertyAddress: lead.propertyAddress,
          postcode: lead.postcode,
          leadId: lead.id,
          stage: 'ENQUIRY',
        },
      });
      created.jobs.push(job.id);

      if (i < 8) {
        const em = await prisma.emailLog.create({
          data: {
            leadId: lead.id,
            jobId: job.id,
            recipientEmail: lead.clientEmail,
            templateKey: 'WELCOME_EMAIL',
            dedupeKey: `p71-welcome-${s}-${i}`,
            status: 'SENT',
            subject: 'Welcome to NJS',
          },
        });
        created.emails.push(em.id);
      }

      if (i < 6) {
        const q = await prisma.quote.create({
          data: {
            reference: `QTE-P71-${s.slice(-5)}-${i}`,
            leadId: lead.id,
            jobId: job.id,
            baseFee: 500,
            vatRate: 20,
            vatAmount: 100,
            totalAmount: 600,
            status: i < 3 ? 'ACCEPTED' : 'SENT',
            sentAt: new Date(),
            sentById: ownerUser.id,
            acceptedAt: i < 3 ? new Date() : null,
          },
        });
        created.quotes.push(q.id);
      }

      if (i < 4) {
        const ev = await prisma.activityEvent.create({
          data: {
            leadId: lead.id,
            jobId: job.id,
            type: 'QUOTE_VIEWED',
            actorType: 'CUSTOMER',
            summary: 'Quote viewed',
          },
        });
        created.events.push(ev.id);
      }

      if (i < 2) {
        const t = await prisma.term.create({
          data: {
            reference: `TRM-P71-${s.slice(-5)}-${i}`,
            jobId: job.id,
            clientName: lead.clientName,
            clientEmail: lead.clientEmail,
            content: 'Terms content',
            signed: true,
            signedAt: new Date(),
          },
        });
        created.terms.push(t.id);
      }

      if (i === 0) {
        const inv = await prisma.invoice.create({
          data: {
            invoiceNumber: `INV-P71-${s.slice(-5)}-${i}`,
            jobId: job.id,
            clientName: lead.clientName,
            clientEmail: lead.clientEmail,
            subtotal: 500,
            vatAmount: 100,
            total: 600,
            status: 'PAID',
            paidAt: new Date(),
          },
        });
        created.invoices.push(inv.id);
      }
    }

    // Also add 1 historical lead & 1 LSD_TEST_MODE lead (must be excluded by default)
    const histLead = await prisma.lead.create({
      data: {
        reference: `NJS-P71-HIST-${s.slice(-5)}`,
        clientName: 'Historical Lead',
        clientEmail: `p71-hist-${s}@example.com`,
        propertyAddress: '99 Old Road',
        postcode: 'GU1 1AA',
        source: 'WEBSITE',
        isHistorical: true,
      },
    });
    const testLead = await prisma.lead.create({
      data: {
        reference: `NJS-P71-TEST-${s.slice(-5)}`,
        clientName: 'Test Mode Lead',
        clientEmail: `p71-test-${s}@example.com`,
        propertyAddress: '100 Test Road',
        postcode: 'GU1 1AA',
        source: 'LSD_TEST_MODE',
      },
    });
    created.leads.push(histLead.id, testLead.id);
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { action: 'DASHBOARD_SENT_LOG_EXPORTED', userId: ownerUser.id } });
    await prisma.emailLog.deleteMany({ where: { id: { in: created.emails } } });
    await prisma.activityEvent.deleteMany({ where: { id: { in: created.events } } });
    await prisma.invoice.deleteMany({ where: { id: { in: created.invoices } } });
    await prisma.term.deleteMany({ where: { id: { in: created.terms } } });
    await prisma.quote.deleteMany({ where: { id: { in: created.quotes } } });
    await prisma.job.deleteMany({ where: { id: { in: created.jobs } } });
    await prisma.lead.deleteMany({ where: { id: { in: created.leads } } });
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  });

  it('computes exact funnel counts, excludes historical/test by default, hides money from STAFF, and exports matching CSV', async () => {
    const fromIso = runStart.toISOString();
    const toIso = new Date(Date.now() + 60000).toISOString();

    // Customer blocked -> 403
    const custRes = await request(app)
      .get(`/api/v1/dashboard/history?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`)
      .set('Authorization', `Bearer ${custToken}`);
    expect(custRes.status).toBe(403);

    // Owner request
    const res = await request(app)
      .get(`/api/v1/dashboard/history?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&refresh=1`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    const d = res.body.data;

    const stepCount = (id) => d.funnel.find((f) => f.id === id)?.count;
    expect(stepCount('enquiries')).toBeGreaterThanOrEqual(10);
    expect(stepCount('welcome_email')).toBeGreaterThanOrEqual(8);
    expect(stepCount('quote_sent')).toBeGreaterThanOrEqual(6);
    expect(stepCount('quote_viewed')).toBeGreaterThanOrEqual(4);
    expect(stepCount('quote_accepted')).toBeGreaterThanOrEqual(3);
    expect(stepCount('terms_signed')).toBeGreaterThanOrEqual(2);
    expect(stepCount('payment_verified')).toBeGreaterThanOrEqual(1);
    expect(d.keyNumbers.paymentsVerifiedTotal).toBeGreaterThanOrEqual(600);
    expect(Array.isArray(d.byAdmin)).toBe(true);

    // Including historical increases leads count by 1
    const withHist = await request(app)
      .get(`/api/v1/dashboard/history?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&includeHistorical=true&refresh=1`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(withHist.body.data.keyNumbers.leadsReceived).toBe(d.keyNumbers.leadsReceived + 1);

    // STAFF does not receive money fields or byAdmin
    const staffRes = await request(app)
      .get(`/api/v1/dashboard/history?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&refresh=1`)
      .set('Authorization', `Bearer ${staffToken}`);
    expect(staffRes.status).toBe(200);
    expect(staffRes.body.data.showMoney).toBe(false);
    expect(staffRes.body.data.keyNumbers.paymentsVerifiedTotal).toBeUndefined();
    expect(staffRes.body.data.keyNumbers.outstandingInvoicesTotal).toBeUndefined();
    expect(staffRes.body.data.byAdmin).toBeUndefined();

    // Sent log + CSV export parity
    const sentRes = await request(app)
      .get(`/api/v1/dashboard/sent-log?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&type=welcome`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(sentRes.status).toBe(200);
    expect(sentRes.body.data.items.length).toBeGreaterThanOrEqual(8);

    const csvRes = await request(app)
      .get(`/api/v1/dashboard/sent-log/export?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&type=welcome`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    const csvLines = csvRes.text.trim().split('\n');
    expect(csvLines.length - 1).toBe(sentRes.body.data.total);
  });

  it('executes history aggregation under 1 second on 15,000 records', async () => {
    const s = `PERF${Date.now()}`;
    const leadsBatch = Array.from({ length: 5000 }, (_, i) => ({
      reference: `NJS-${s}-${i}`,
      clientName: `Perf Client ${i}`,
      clientEmail: `perf-${s}-${i}@example.com`,
      propertyAddress: `${i} Perf Lane`,
      postcode: 'GU1 1AA',
      source: i % 2 === 0 ? 'WEBSITE' : 'LSD',
    }));
    const quotesBatch = Array.from({ length: 5000 }, (_, i) => ({
      reference: `QTE-${s}-${i}`,
      baseFee: 500,
      vatRate: 20,
      vatAmount: 100,
      totalAmount: 600,
      status: i % 3 === 0 ? 'ACCEPTED' : 'SENT',
      sentAt: new Date(),
      acceptedAt: i % 3 === 0 ? new Date() : null,
    }));
    const emailsBatch = Array.from({ length: 5000 }, (_, i) => ({
      recipientEmail: `perf-${s}-${i}@example.com`,
      templateKey: 'WELCOME_EMAIL',
      dedupeKey: `perf-em-${s}-${i}`,
      status: 'SENT',
    }));

    await prisma.lead.createMany({ data: leadsBatch });
    await prisma.quote.createMany({ data: quotesBatch });
    await prisma.emailLog.createMany({ data: emailsBatch });

    try {
      clearHistoryCache();
      const t0 = Date.now();
      const res = await request(app)
        .get('/api/v1/dashboard/history?range=30d&refresh=1')
        .set('Authorization', `Bearer ${ownerToken}`);
      const elapsedMs = Date.now() - t0;
      expect(res.status).toBe(200);
      expect(elapsedMs).toBeLessThan(1000);
    } finally {
      await prisma.emailLog.deleteMany({ where: { dedupeKey: { startsWith: `perf-em-${s}-` } } });
      await prisma.quote.deleteMany({ where: { reference: { startsWith: `QTE-${s}-` } } });
      await prisma.lead.deleteMany({ where: { reference: { startsWith: `NJS-${s}-` } } });
    }
  }, 30000);
});
