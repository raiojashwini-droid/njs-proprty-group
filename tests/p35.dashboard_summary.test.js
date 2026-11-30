import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P35: Simple Dashboard 6 Counters, 5 Tiles, Raw SQL Parity & Lead Viewed Tracking', () => {
  let adminToken;
  let customerToken;
  let unviewedLeadId;
  let linkedJobId;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);

    const admin = await prisma.user.upsert({
      where: { email: 'p35-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P35 Admin',
        email: 'p35-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });

    const surveyor = await prisma.user.upsert({
      where: { email: 'p35-surveyor@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: {
        name: 'P35 Surveyor',
        email: 'p35-surveyor@test.local',
        password: pwdHash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });

    const cust = await prisma.user.create({
      data: {
        name: 'P35 Customer',
        email: `p35-cust-${Date.now()}@test.local`,
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    // 1. Unviewed lead with no quote (counts in Leads not viewed AND Quotes to submit)
    const unviewedLead = await prisma.lead.create({
      data: {
        reference: `LD-P35-1-${Date.now()}`,
        clientName: 'P35 Lead Unviewed',
        clientEmail: `p35-l1-${Date.now()}@test.local`,
        propertyAddress: '1 Dashboard Way',
        postcode: 'W5 1AA',
        status: 'NEW',
      },
    });
    unviewedLeadId = unviewedLead.id;

    // 2. Job in QUOTE_ACCEPTED with no signed terms (counts in Terms to send)
    const jobTerms = await prisma.job.create({
      data: {
        reference: `NJS-P35-T-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '2 Terms Street',
        postcode: 'W5 2BB',
        clientId: cust.id,
        clientName: cust.name,
        clientEmail: cust.email,
        leadId: unviewedLead.id,
        stage: 'QUOTE_ACCEPTED',
      },
    });
    linkedJobId = jobTerms.id;

    // 3. Job in PAID with no appointment (counts in Appointments to book)
    await prisma.job.create({
      data: {
        reference: `NJS-P35-B-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '3 Book Road',
        postcode: 'W5 3CC',
        clientId: cust.id,
        clientName: cust.name,
        clientEmail: cust.email,
        stage: 'PAID',
      },
    });

    // 4. Job with TO_CONFIRM appointment (counts in Appointments to confirm)
    const jobConfirm = await prisma.job.create({
      data: {
        reference: `NJS-P35-C-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '4 Confirm Close',
        postcode: 'W5 4DD',
        clientId: cust.id,
        clientName: cust.name,
        clientEmail: cust.email,
        surveyorId: surveyor.id,
        stage: 'BOOKED',
      },
    });
    await prisma.appointment.create({
      data: {
        jobId: jobConfirm.id,
        surveyorId: surveyor.id,
        start: new Date(Date.now() + 86400000),
        end: new Date(Date.now() + 90000000),
        status: 'TO_CONFIRM',
      },
    });

    // 5. Job in INSPECTED (counts in Reports to submit)
    await prisma.job.create({
      data: {
        reference: `NJS-P35-R-${Date.now()}`,
        serviceType: 'RICS Level 3 Building Survey',
        propertyAddress: '5 Report Lane',
        postcode: 'W5 5EE',
        clientId: cust.id,
        clientName: cust.name,
        clientEmail: cust.email,
        surveyorId: surveyor.id,
        stage: 'INSPECTED',
      },
    });

    const [aLogin, cLogin] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: admin.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: cust.email, password: 'TestPass123!' }),
    ]);
    adminToken = aLogin.body.data.token;
    customerToken = cLogin.body.data.token;
  });

  it('denies non-ADMIN access to /dashboard/summary with 403', async () => {
    const res = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(res.status).toBe(403);
  });

  it('returns 6 counters + 5 tiles matching exact filtered list counts and updates Leads not viewed on Job File open', async () => {
    const summaryRes = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(summaryRes.status).toBe(200);
    const { counters, tiles, lastUpdated } = summaryRes.body.data;
    expect(lastUpdated).toBeTruthy();
    expect(counters).toHaveLength(6);
    expect(tiles).toHaveLength(5);

    const byId = Object.fromEntries(counters.map((c) => [c.id, c.count]));
    expect(byId['not-viewed']).toBeGreaterThanOrEqual(1);
    expect(byId['quotes-to-submit']).toBeGreaterThanOrEqual(1);
    expect(byId['terms-to-send']).toBeGreaterThanOrEqual(1);
    expect(byId['appointments-to-book']).toBeGreaterThanOrEqual(1);
    expect(byId['appointments-to-confirm']).toBeGreaterThanOrEqual(1);
    expect(byId['reports-to-submit']).toBeGreaterThanOrEqual(1);

    // Every counter count MUST equal the filtered list row count
    const [l1, l2, j1, j2, j3, j4] = await Promise.all([
      request(app).get('/api/v1/crm-and-leads?dashboardFilter=not-viewed').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/crm-and-leads?dashboardFilter=quotes-to-submit').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/survey-jobs?dashboardFilter=terms-to-send').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/survey-jobs?dashboardFilter=appointments-to-book').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/survey-jobs?dashboardFilter=appointments-to-confirm').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/v1/survey-jobs?dashboardFilter=reports-to-submit').set('Authorization', `Bearer ${adminToken}`),
    ]);

    expect(l1.body.data.total).toBe(byId['not-viewed']);
    expect(l2.body.data.total).toBe(byId['quotes-to-submit']);
    expect(j1.body.data.total).toBe(byId['terms-to-send']);
    expect(j2.body.data.total).toBe(byId['appointments-to-book']);
    expect(j3.body.data.total).toBe(byId['appointments-to-confirm']);
    expect(j4.body.data.total).toBe(byId['reports-to-submit']);

    // Opening the linked Job File marks Lead.viewedAt and decrements Leads not viewed by 1
    const fileRes = await request(app)
      .get(`/api/v1/survey-jobs/${linkedJobId}/file`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fileRes.status).toBe(200);

    const updatedLead = await prisma.lead.findUnique({ where: { id: unviewedLeadId } });
    expect(updatedLead.viewedAt).toBeTruthy();

    const afterSummary = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${adminToken}`);
    const afterById = Object.fromEntries(afterSummary.body.data.counters.map((c) => [c.id, c.count]));
    expect(afterById['not-viewed']).toBe(byId['not-viewed'] - 1);
  });
});
