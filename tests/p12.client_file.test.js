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

describe('P12 Client File Aggregation & ComplaintLog.category', () => {
  const suffix = Date.now();
  const clientEmail = `p12-client-${suffix}@test.local`;
  let adminUser;
  let customerUser;
  let surveyorUser;
  let adminToken;
  let customerToken;
  let surveyorToken;
  let lead;
  let job;
  let activeQuote;
  let deletedQuote;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P12 Admin',
        email: `p12-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P12 Customer',
        email: clientEmail,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P12 Surveyor',
        email: `p12-surv-${suffix}@test.local`,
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
        reference: `LD-P12-${suffix}`,
        clientName: 'P12 Client',
        clientEmail,
        clientPhone: '07700900123',
        propertyAddress: '12 Downing Test St',
        postcode: 'SW1A 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        source: 'Website',
        status: 'QUOTE_SENT',
      },
    });

    job = await prisma.job.create({
      data: {
        reference: `NJS-P12-${suffix}`,
        clientId: customerUser.id,
        clientEmail,
        clientName: 'P12 Client',
        propertyAddress: '12 Downing Test St',
        postcode: 'SW1A 2AA',
        stage: 'QUOTE_ISSUED',
      },
    });

    activeQuote = await prisma.quote.create({
      data: {
        reference: `QT-P12-A-${suffix}`,
        leadId: lead.id,
        jobId: job.id,
        baseFee: 500,
        vatRate: 20,
        vatAmount: 100,
        totalAmount: 600,
        status: 'SENT',
      },
    });

    deletedQuote = await prisma.quote.create({
      data: {
        reference: `QT-P12-DEL-${suffix}`,
        leadId: lead.id,
        baseFee: 400,
        vatRate: 20,
        vatAmount: 80,
        totalAmount: 480,
        status: 'EXPIRED',
        deletedAt: new Date(),
        deletedById: adminUser.id,
      },
    });
  });

  afterAll(async () => {
    if (lead?.id) {
      await prisma.complaintLog.deleteMany({ where: { leadId: lead.id } });
      await prisma.callLog.deleteMany({ where: { leadId: lead.id } });
    }
    const quoteIds = [activeQuote?.id, deletedQuote?.id].filter(Boolean);
    if (quoteIds.length) {
      await prisma.quote.deleteMany({ where: { id: { in: quoteIds } } });
    }
    if (job?.id) {
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    if (lead?.id) {
      await prisma.lead.deleteMany({ where: { id: lead.id } });
    }
    const userIds = [adminUser?.id, customerUser?.id, surveyorUser?.id].filter(Boolean);
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it('rejects non-admin users with 403 on GET /client-file', async () => {
    const custRes = await request(app)
      .get(`/api/v1/crm-and-leads/client-file?email=${encodeURIComponent(clientEmail)}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custRes.status).toBe(403);

    const survRes = await request(app)
      .get(`/api/v1/crm-and-leads/client-file?email=${encodeURIComponent(clientEmail)}`)
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(survRes.status).toBe(403);
  });

  it('returns 400 when no leadId, jobId, or email is provided', async () => {
    const res = await request(app)
      .get('/api/v1/crm-and-leads/client-file')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(400);
  });

  it('persists ComplaintLog.category and CallLog and aggregates them in GET /client-file', async () => {
    const complaintRes = await request(app)
      .post('/api/v1/crm-and-leads/complaints')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        leadId: lead.id,
        jobId: job.id,
        title: 'Report Delay',
        category: 'Report Delivery Delay',
        severity: 'HIGH',
        description: 'Client asked for ETA on final report',
      });
    expect(complaintRes.status).toBe(201);
    expect(complaintRes.body.data.complaint.category).toBe('REPORT DELIVERY DELAY');

    const callRes = await request(app)
      .post('/api/v1/crm-and-leads/call-logs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        leadId: lead.id,
        jobId: job.id,
        callerName: 'P12 Client',
        summary: 'Discussed access and survey date',
        durationMinutes: 6,
      });
    expect(callRes.status).toBe(201);

    const fileRes = await request(app)
      .get(`/api/v1/crm-and-leads/client-file?email=${encodeURIComponent(clientEmail)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fileRes.status).toBe(200);

    const data = fileRes.body.data;
    expect(data.client.email).toBe(clientEmail);
    expect(data.leads.some((l) => l.id === lead.id)).toBe(true);
    expect(data.jobs.some((j) => j.id === job.id)).toBe(true);
    expect(data.quotes.some((q) => q.id === activeQuote.id)).toBe(true);
    expect(data.quotes.some((q) => q.id === deletedQuote.id)).toBe(false);
    expect(data.complaints.some((c) => c.category === 'REPORT DELIVERY DELAY')).toBe(true);
    expect(data.callLogs.some((c) => c.summary === 'Discussed access and survey date')).toBe(true);
  });
});
