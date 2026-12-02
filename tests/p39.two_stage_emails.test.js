import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import {
  sendStage1WelcomeEmail,
  renderTemplateStrict,
} from '../src/services/twoStageEmailService.js';
import { issueQuote } from '../src/services/quoteService.js';

describe('P39: Two-Stage Enquiry Welcome & Quote Issued Emails, Templates, Attachments & Idempotency', () => {
  let adminToken;

  beforeAll(async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: 'REGISTERED' },
      create: { key: 'vat_status', value: 'REGISTERED', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'vat_number' },
      update: { value: 'GB000000000' },
      create: { key: 'vat_number', value: 'GB000000000', category: 'FINANCIAL' },
    });
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p39-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P39 Admin',
        email: 'p39-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'TestPass123!' });
    adminToken = loginRes.body.data.token;
  });

  it('sends Stage 1 welcome email for approved service (no price, customer only, idempotent)', async () => {
    const email = `p39-cust-${Date.now()}@example.com`;
    const res = await request(app).post('/api/v1/public/enquiries').send({
      customerName: 'Alice Buyer',
      customerEmail: email,
      customerPhone: '07700900390',
      propertyAddress: '39 Welcome Lane, London',
      propertyPostcode: 'W5 3AA',
      serviceName: 'RICS Red Book Valuation',
    });
    expect(res.status).toBe(201);

    const lead = await prisma.lead.findFirst({ where: { clientEmail: email } });
    expect(lead).toBeTruthy();

    const stage1Logs = await prisma.emailLog.findMany({
      where: { templateKey: 'STAGE_1_WELCOME_VALUATION', recipientEmail: email },
    });
    expect(stage1Logs).toHaveLength(1);
    const log = stage1Logs[0];
    expect(log.recipientRole).toBe('CUSTOMER');
    expect(log.htmlBody).toContain('About NJS Property Group');
    expect(log.htmlBody).not.toContain('£');
    expect(log.htmlBody).toContain('Activate Customer Account');
    expect(log.htmlBody).toContain('Login to Book');

    // No admin email created for Stage 1
    const adminLogs = await prisma.emailLog.findMany({
      where: { templateKey: 'STAGE_1_WELCOME_VALUATION', recipientEmail: 'info@njspropertygroup.com' },
    });
    expect(adminLogs).toHaveLength(0);

    // Second call for same lead is deduplicated
    const dup = await sendStage1WelcomeEmail({ lead });
    expect(dup.deduplicated).toBe(true);
  });

  it('sends Stage 2 quote email with stored fee and portal link, blocks unresolved vars, and suppresses historical Stage 1', async () => {
    const email = `p39-q-${Date.now()}@example.com`;
    const lead = await prisma.lead.create({
      data: {
        reference: `LD-P39-${Date.now()}`,
        clientName: 'Bob Client',
        clientEmail: email,
        propertyAddress: '40 Quote Road',
        postcode: 'W5 4BB',
        serviceType: 'RICS Level 3 Building Survey',
        status: 'NEW',
      },
    });

    const issued = await issueQuote({
      leadId: lead.id,
      baseFee: 550,
      serviceType: 'RICS Level 3 Building Survey',
      issuedBy: null,
    });

    const stage2Logs = await prisma.emailLog.findMany({
      where: { templateKey: 'STAGE_2_QUOTE_ISSUED', recipientEmail: email },
    });
    expect(stage2Logs).toHaveLength(1);
    expect(stage2Logs[0].recipientRole).toBe('CUSTOMER');
    expect(stage2Logs[0].htmlBody).toContain('£660.00');
    expect(stage2Logs[0].htmlBody).toContain('/customer/my-quotations');
    expect(issued.quote.id).toBeTruthy();

    // Unresolved variables must block sending
    expect(() => renderTemplateStrict('Hello {{missingVar}}', { customerName: 'Test' })).toThrow(
      /Unresolved template variable/
    );

    // Historical leads must never trigger Stage 1
    const histLead = await prisma.lead.create({
      data: {
        reference: `LD-P39-HIST-${Date.now()}`,
        clientName: 'Historical Client',
        clientEmail: `p39-hist-${Date.now()}@example.com`,
        propertyAddress: '1 Old St',
        postcode: 'W5 1AA',
        isHistorical: true,
      },
    });
    const histRes = await sendStage1WelcomeEmail({ lead: histLead });
    expect(histRes.skipped).toBe(true);

    // Admin stage-templates API works
    const tplRes = await request(app)
      .get('/api/v1/settings/stage-templates')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(tplRes.status).toBe(200);
    expect(tplRes.body.data.templates.length).toBeGreaterThanOrEqual(3);
  });
});
