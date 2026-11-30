import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { scheduleReviewInvitation, runReviewInvitationScan } from '../src/services/trustpilotService.js';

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

describe('P24 Trustpilot Integration, URL Validation, Single Invitation, Reminder Cap & Complaint Suppression', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let adminToken;
  let jobOk;
  let jobComplaint;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP24Pass!99', 10);
    adminUser = await prisma.user.create({
      data: { name: 'P24 Admin', email: `p24-admin-${suffix}@test.local`, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P24 Customer', email: `p24-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    adminToken = signToken(adminUser);

    jobOk = await prisma.job.create({
      data: {
        reference: `P24-OK-${suffix}`,
        clientName: 'P24 Customer',
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        propertyAddress: '24 Trustpilot Road, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'COMPLETE',
      },
    });

    jobComplaint = await prisma.job.create({
      data: {
        reference: `P24-COMP-${suffix}`,
        clientName: 'P24 Complaint Client',
        clientEmail: `p24-comp-${suffix}@test.local`,
        propertyAddress: '25 Complaint Road, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'COMPLETE',
        complaints: {
          create: {
            title: 'Open complaint',
            description: 'Customer has an open complaint',
            status: 'OPEN',
            category: 'SERVICE',
          },
        },
      },
    });
  });

  afterAll(async () => {
    await prisma.systemSetting.deleteMany({ where: { key: 'trustpilot_review_url' } });
    await prisma.reviewInvitation.deleteMany({ where: { jobId: { in: [jobOk.id, jobComplaint.id] } } });
    await prisma.complaintLog.deleteMany({ where: { jobId: jobComplaint.id } });
    await prisma.job.deleteMany({ where: { id: { in: [jobOk.id, jobComplaint.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [adminUser.id, customerUser.id] } } });
  });

  it('rejects non-NJS Trustpilot URLs (e.g. e.surv) and accepts valid NJS Trustpilot URL', async () => {
    const bad1 = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ trustpilot_review_url: 'https://www.trustpilot.com/review/esurv.co.uk' });
    expect(bad1.status).toBe(400);

    const bad2 = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ trustpilot_review_url: 'https://evil.example.com/njspropertygroup.com' });
    expect(bad2.status).toBe(400);

    const ok = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ trustpilot_review_url: 'https://www.trustpilot.com/review/njspropertygroup.com' });
    expect(ok.status).toBe(200);

    const pub = await request(app).get('/api/v1/public/trustpilot');
    expect(pub.status).toBe(200);
    expect(pub.body.data.url).toBe('https://www.trustpilot.com/review/njspropertygroup.com');
    expect(pub.body.data.rating).toBeNull();
  });

  it('schedules at most 1 invitation per job, caps reminders at 1, suppresses open complaints, and tracks /r/:token clicks', async () => {
    // Calling schedule twice creates only 1 invitation
    const inv1 = await scheduleReviewInvitation(jobOk);
    const inv2 = await scheduleReviewInvitation(jobOk);
    expect(inv1.id).toBe(inv2.id);

    // Schedule for job with OPEN complaint
    const invComp = await scheduleReviewInvitation(jobComplaint);
    expect(invComp.status).toBe('SCHEDULED');

    // First scan (forceNow): sends inv1, suppresses invComp
    const scan1 = await runReviewInvitationScan({ forceNow: true });
    expect(scan1.sent).toBeGreaterThanOrEqual(1);
    expect(scan1.suppressed).toBeGreaterThanOrEqual(1);

    const afterComp = await prisma.reviewInvitation.findUnique({ where: { id: invComp.id } });
    expect(afterComp.status).toBe('SUPPRESSED');

    // Second scan (forceNow): sends 1 reminder
    const scan2 = await runReviewInvitationScan({ forceNow: true });
    expect(scan2.reminders).toBeGreaterThanOrEqual(1);

    // Third scan (forceNow): reminderCount is capped at 1 -> 0 more reminders
    const scan3 = await runReviewInvitationScan({ forceNow: true });
    expect(scan3.reminders).toBe(0);

    // Clicking /r/:token records clickedAt and redirects to NJS Trustpilot URL
    const redir = await request(app).get(`/r/${inv1.token}`);
    expect(redir.status).toBe(302);
    expect(redir.headers.location).toBe('https://www.trustpilot.com/review/njspropertygroup.com');

    const afterClick = await prisma.reviewInvitation.findUnique({ where: { id: inv1.id } });
    expect(afterClick.clickedAt).toBeTruthy();
    expect(afterClick.status).toBe('CLICKED');
  });
});
