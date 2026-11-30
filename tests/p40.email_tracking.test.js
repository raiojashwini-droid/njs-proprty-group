import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { maskSensitiveLinks } from '../src/services/emailProvider.js';

describe('P40: Email Tracking Webhook, Out-of-Order Safety, Token Masking & Job File Emails Tab', () => {
  let adminToken;
  let jobId;
  let otherJobId;
  const providerMsgId = `re_msg_${Date.now()}`;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p40-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P40 Admin',
        email: 'p40-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'TestPass123!' });
    adminToken = loginRes.body.data.token;

    const job = await prisma.job.create({
      data: {
        reference: `NJS-P40-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '40 Email Tracking Road',
        postcode: 'W5 4AA',
        clientName: 'P40 Client',
        clientEmail: `p40-cust-${Date.now()}@example.com`,
      },
    });
    jobId = job.id;

    const otherJob = await prisma.job.create({
      data: {
        reference: `NJS-P40-OTHER-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '99 Other Road',
        postcode: 'W5 9ZZ',
        clientName: 'Other Client',
        clientEmail: `p40-other-${Date.now()}@example.com`,
      },
    });
    otherJobId = otherJob.id;

    await prisma.emailLog.create({
      data: {
        jobId,
        recipientEmail: job.clientEmail,
        recipientRole: 'CUSTOMER',
        templateKey: 'STAGE_2_QUOTE_ISSUED',
        dedupeKey: `p40-test-${Date.now()}`,
        status: 'SENT',
        provider: 'resend',
        providerId: providerMsgId,
        subject: 'Your Survey Quotation',
        htmlBody: maskSensitiveLinks('<a href="https://njs.test/activate?token=SECRET_TOKEN_12345">Link</a>'),
      },
    });

    await prisma.emailLog.create({
      data: {
        jobId: otherJobId,
        recipientEmail: otherJob.clientEmail,
        recipientRole: 'CUSTOMER',
        templateKey: 'STAGE_2_QUOTE_ISSUED',
        dedupeKey: `p40-other-${Date.now()}`,
        status: 'SENT',
        provider: 'resend',
        providerId: `re_other_${Date.now()}`,
        subject: 'Other Job Email',
        htmlBody: '<p>Other</p>',
      },
    });
  });

  it('masks sensitive activation/reset tokens in stored HTML', () => {
    const masked = maskSensitiveLinks(
      'https://app.test/activate?token=abc123SECRET and /reset-password/LONGSECRETTOKENVALUE123'
    );
    expect(masked).not.toContain('abc123SECRET');
    expect(masked).not.toContain('LONGSECRETTOKENVALUE123');
    expect(masked).toContain('***MASKED***');
  });

  it('updates status via webhook, ignores duplicates & out-of-order downgrades, and scopes Job File Emails tab', async () => {
    process.env.RESEND_WEBHOOK_SECRET = 'p40-test-secret';

    const sendSigned = (payload) => {
      const sig = crypto
        .createHmac('sha256', 'p40-test-secret')
        .update(JSON.stringify(payload))
        .digest('hex');
      return request(app).post('/api/v1/webhooks/email').set('x-webhook-signature', sig).send(payload);
    };

    // Reject invalid signature
    const badSig = await request(app)
      .post('/api/v1/webhooks/email')
      .set('x-webhook-signature', 'bad')
      .send({ type: 'email.delivered', data: { email_id: providerMsgId } });
    expect(badSig.status).toBe(401);

    // Out-of-order: OPENED arrives first
    const openRes = await sendSigned({ type: 'email.opened', data: { email_id: providerMsgId } });
    expect(openRes.status).toBe(200);
    expect(openRes.body.data.status).toBe('OPENED');

    // Earlier DELIVERED arrives later: records deliveredAt without downgrading status from OPENED
    const delivRes = await sendSigned({ type: 'email.delivered', data: { email_id: providerMsgId } });
    expect(delivRes.status).toBe(200);

    // Duplicate OPENED is idempotently ignored
    const dupRes = await sendSigned({ type: 'email.opened', data: { email_id: providerMsgId } });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.data.idempotent).toBe(true);

    const log = await prisma.emailLog.findFirst({ where: { providerId: providerMsgId } });
    expect(log.status).toBe('OPENED');
    expect(log.deliveredAt).toBeTruthy();
    expect(log.openedAt).toBeTruthy();

    // Job File Emails tab shows ONLY emails for that job
    const fileRes = await request(app)
      .get(`/api/v1/survey-jobs/${jobId}/file`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fileRes.status).toBe(200);
    const jobEmails = fileRes.body.data.emails;
    expect(jobEmails.some((e) => e.providerId === providerMsgId && e.status === 'OPENED')).toBe(true);
    expect(jobEmails.every((e) => e.jobId === jobId)).toBe(true);

    delete process.env.RESEND_WEBHOOK_SECRET;
  });
});
