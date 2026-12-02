import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { REQUIRED_CONFIRMATIONS } from '../src/services/termsContractPackService.js';

describe('P85: Single Agreement Checkbox, Combined Accept+Sign Email, Idempotency & Stage Transition', () => {
  let adminToken;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p85-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P85 Admin',
        email: 'p85-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'TestPass123!' });
    adminToken = loginRes.body.data.token;

    // Ensure combine_accept_and_sign_email defaults to 'true'
    await prisma.systemSetting.upsert({
      where: { key: 'combine_accept_and_sign_email' },
      update: { value: 'true' },
      create: { key: 'combine_accept_and_sign_email', value: 'true', category: 'EMAIL' },
    });
  });

  async function seedCustomerAndQuote(suffix) {
    const email = `p85-cust-${suffix}@example.com`;
    const pwdHash = await bcrypt.hash('CustomerPass123!', 10);
    const cust = await prisma.user.create({
      data: {
        name: 'P85 Customer',
        email,
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'CustomerPass123!' });
    const custToken = loginRes.body.data.token;

    const job = await prisma.job.create({
      data: {
        reference: `JOB-P85-${suffix}`,
        clientName: 'P85 Customer',
        clientEmail: email,
        clientId: cust.id,
        propertyAddress: '85 Confirmation Way, London',
        postcode: 'W5 8AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'QUOTE_ISSUED',
      },
    });

    const quote = await prisma.quote.create({
      data: {
        reference: `QUO-P85-${suffix}`,
        jobId: job.id,
        baseFee: 550,
        vatAmount: 110,
        totalAmount: 660,
        status: 'SENT',
      },
    });

    return { cust, custToken, job, quote, email };
  }

  it('sends ONE customer confirmation email and ONE admin notification on accept + sign, sets stage to TERMS_SIGNED, and deduplicates retries', async () => {
    const suffix = Date.now();
    const { custToken, job, quote, email } = await seedCustomerAndQuote(suffix);

    // 1. Accept quote (combine_accept_and_sign_email = true -> no standalone quote-accepted email)
    const acceptRes = await request(app)
      .post(`/api/v1/customer/quotations/${quote.id}/accept`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({});
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.emailSent).toBe(false);

    // Fetch created term
    const termsRes = await request(app)
      .get(`/api/v1/customer/terms-to-sign?quoteId=${quote.id}`)
      .set('Authorization', `Bearer ${custToken}`);
    expect(termsRes.status).toBe(200);
    const termId = termsRes.body.data.term.id;
    expect(termsRes.body.data.term.requiredConfirmations).toHaveLength(3);

    // 2. Unticked confirmations or agreedToTerms:false must block signing
    const blockedRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({
        signatureData: 'P85 Customer',
        agreedToTerms: true,
        confirmations: [REQUIRED_CONFIRMATIONS[0]], // missing 2 confirmations
      });
    expect(blockedRes.status).toBe(400);

    const blockedAgreeRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({
        signatureData: 'P85 Customer',
        agreedToTerms: false,
        confirmations: REQUIRED_CONFIRMATIONS,
      });
    expect(blockedAgreeRes.status).toBe(400);

    // 3. Valid sign with all 3 retained confirmations + optional earlyStartRequested
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({
        signatureData: 'P85 Customer',
        agreedToTerms: true,
        confirmations: REQUIRED_CONFIRMATIONS,
        earlyStartRequested: true,
      });
    expect(signRes.status).toBe(200);
    expect(signRes.body.data.deduplicated).toBe(false);

    // Job stage immediately set to TERMS_SIGNED
    const updatedJob = await prisma.job.findUnique({ where: { id: job.id } });
    expect(updatedJob.stage).toBe('TERMS_SIGNED');

    // Exactly ONE customer EmailLog entry with "Terms accepted and signed", fee, PDF link & next steps
    const dedupeKey = `TERMS_SIGNED:job:${job.id}:term:${termId}`;
    const emailLogs = await prisma.emailLog.findMany({
      where: { recipientEmail: email, templateKey: 'TERMS_SIGNED' },
    });
    expect(emailLogs).toHaveLength(1);
    expect(emailLogs[0].dedupeKey).toBe(dedupeKey);
    expect(emailLogs[0].subject).toContain('Terms accepted and signed');
    expect(emailLogs[0].htmlBody).toContain('£660.00');
    expect(emailLogs[0].htmlBody).toContain('Download Signed Terms PDF');
    expect(emailLogs[0].htmlBody).toContain('Next steps:');
    expect(emailLogs[0].htmlBody).not.toContain('[CONTRACT SIGNED]');

    // Exactly ONE allow-listed admin notification for this job's terms signed
    const adminNotifsBeforeRetry = await prisma.notification.count({
      where: { role: 'ADMIN', title: 'Terms Signed — P85 Customer', desc: { contains: job.reference } },
    });
    expect(adminNotifsBeforeRetry).toBe(1);

    // 4. Repeated submit (double-click / retry) sends NOTHING extra
    const retryRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({
        signatureData: 'P85 Customer',
        agreedToTerms: true,
        confirmations: REQUIRED_CONFIRMATIONS,
      });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.deduplicated).toBe(true);
    expect(retryRes.body.data.emailSent).toBe(false);

    const emailLogsAfterRetry = await prisma.emailLog.findMany({
      where: { recipientEmail: email, templateKey: 'TERMS_SIGNED' },
    });
    expect(emailLogsAfterRetry).toHaveLength(1);

    const adminNotifsAfterRetry = await prisma.notification.count({
      where: { role: 'ADMIN', title: 'Terms Signed — P85 Customer', desc: { contains: job.reference } },
    });
    expect(adminNotifsAfterRetry).toBe(1);
  });

  it('still sends quote-accepted email when combine_accept_and_sign_email is false', async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'combine_accept_and_sign_email' },
      update: { value: 'false' },
      create: { key: 'combine_accept_and_sign_email', value: 'false', category: 'EMAIL' },
    });

    const suffix = `${Date.now()}-sep`;
    const { custToken, quote } = await seedCustomerAndQuote(suffix);

    const acceptRes = await request(app)
      .post(`/api/v1/customer/quotations/${quote.id}/accept`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({});
    expect(acceptRes.status).toBe(200);
    // In test env without RESEND_API_KEY, emailError is 'RESEND_API_KEY missing or invalid' when sendQuoteAcceptedEmail was attempted
    expect(acceptRes.body.data.emailError).toBeTruthy();

    // Restore default
    await prisma.systemSetting.update({
      where: { key: 'combine_accept_and_sign_email' },
      data: { value: 'true' },
    });
  });
});
