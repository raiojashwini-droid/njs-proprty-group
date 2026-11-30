import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { logActivity, recordQuoteView } from '../src/services/activityService.js';
import { backfillActivityEvents } from '../scripts/backfill_activity_events.js';

describe('P50: Unified Activity Timeline, Dedupe, Role Isolation & Quotes List Chips', () => {
  let adminToken;
  let surveyorToken;
  let customerToken;
  let job;
  let quote;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p50-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P50 Admin', email: 'p50-admin@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE' },
    });
    const surveyor = await prisma.user.upsert({
      where: { email: 'p50-surveyor@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: { name: 'P50 Surveyor', email: 'p50-surveyor@test.local', password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
    });
    const customer = await prisma.user.upsert({
      where: { email: `p50-cust-${Date.now()}@test.local` },
      update: { password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
      create: { name: 'P50 Customer', email: `p50-cust-${Date.now()}@test.local`, password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    const [aRes, sRes, cRes] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: admin.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: surveyor.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: customer.email, password: 'TestPass123!' }),
    ]);
    adminToken = aRes.body.data.token;
    surveyorToken = sRes.body.data.token;
    customerToken = cRes.body.data.token;

    job = await prisma.job.create({
      data: {
        reference: `NJS-P50-${Date.now()}`,
        clientId: customer.id,
        clientName: customer.name,
        clientEmail: customer.email,
        surveyorId: surveyor.id,
        propertyAddress: '50 Timeline Close, London',
        postcode: 'W5 5AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'QUOTE_ISSUED',
      },
    });

    quote = await prisma.quote.create({
      data: {
        reference: `QUO-P50-${Date.now()}`,
        jobId: job.id,
        baseFee: 600,
        vatRate: 0,
        vatAmount: 0,
        totalAmount: 600,
        status: 'SENT',
      },
    });
  });

  it('logs activity once on retry, strips secrets from metadata, and updates quote first/last view without duplicate rows', async () => {
    const ev1 = await logActivity({
      jobId: job.id,
      type: 'NOTE_ADDED',
      actorType: 'ADMIN',
      summary: 'Added test note',
      dedupeKey: `p50-dedupe-${job.id}`,
      metadata: { noteId: 1, password: 'should-be-stripped', resetToken: 'secret-tok' },
    });
    const ev2 = await logActivity({
      jobId: job.id,
      type: 'NOTE_ADDED',
      actorType: 'ADMIN',
      summary: 'Added test note',
      dedupeKey: `p50-dedupe-${job.id}`,
    });
    expect(ev2.id).toBe(ev1.id);
    expect(ev1.metadata.password).toBeUndefined();
    expect(ev1.metadata.resetToken).toBeUndefined();

    // Two quote views -> single QUOTE_VIEWED row with viewCount = 2
    await recordQuoteView({ quoteId: quote.id, jobId: job.id, source: 'PORTAL' });
    await recordQuoteView({ quoteId: quote.id, jobId: job.id, source: 'EMAIL_LINK' });
    const viewRows = await prisma.activityEvent.findMany({
      where: { jobId: job.id, type: 'QUOTE_VIEWED' },
    });
    expect(viewRows.length).toBe(1);
    expect(viewRows[0].metadata.viewCount).toBe(2);
    expect(viewRows[0].metadata.firstViewedAt).toBeTruthy();
    expect(viewRows[0].metadata.lastViewedAt).toBeTruthy();
  });

  it('exposes timeline to ADMIN only (never CUSTOMER or SURVEYOR) and adds quoteViewedAt/termsSignedAt chips to Quotes list', async () => {
    await logActivity({
      jobId: job.id,
      type: 'TERMS_SIGNED',
      actorType: 'CUSTOMER',
      summary: 'Terms signed by customer',
      dedupeKey: `p50-terms-${job.id}`,
      metadata: { signedAt: new Date().toISOString() },
    });

    // Admin sees activityTimeline on Job File and /activity
    const adminFile = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/file`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminFile.status).toBe(200);
    expect(Array.isArray(adminFile.body.data.activityTimeline)).toBe(true);
    expect(adminFile.body.data.activityTimeline.length).toBeGreaterThan(0);
    expect(adminFile.body.data.activityTimeline[0].createdAtUk).toBeTruthy();

    const adminAct = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/activity`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminAct.status).toBe(200);

    // Surveyor cannot see activityTimeline on /file and gets 403 on /activity
    const srvFile = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/file`)
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(srvFile.status).toBe(200);
    expect(srvFile.body.data.activityTimeline).toBeUndefined();

    const srvAct = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/activity`)
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(srvAct.status).toBe(403);

    // Customer gets 403 on both
    const custFile = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/file`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custFile.status).toBe(403);

    const custAct = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/activity`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custAct.status).toBe(403);

    // Quotes list includes quoteViewedAt & termsSignedAt chips
    const quotesRes = await request(app)
      .get(`/api/v1/quotations-and-payments/quotes?ref=${encodeURIComponent(quote.reference)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(quotesRes.status).toBe(200);
    const matched = quotesRes.body.data.quotes.find((q) => q.id === quote.id);
    expect(matched).toBeTruthy();
    expect(matched.quoteViewedAt).toBeTruthy();
    expect(matched.termsSignedAt).toBeTruthy();
  });

  it('backfillActivityEvents marks backfilled rows as reconstructed', async () => {
    await prisma.auditLog.create({
      data: { jobId: job.id, action: 'LEGACY_STAGE', details: 'Legacy audit entry' },
    });
    const res = await backfillActivityEvents();
    expect(res.inserted).toBeGreaterThanOrEqual(1);
    const reconstructed = await prisma.activityEvent.findFirst({
      where: { jobId: job.id, type: 'LEGACY_STAGE' },
    });
    expect(reconstructed).toBeTruthy();
    expect(reconstructed.metadata.reconstructed).toBe(true);
  });
});
