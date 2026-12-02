import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import {
  TERMS_TEMPLATE_CATALOG,
  renderTermsFromTemplate,
} from '../src/services/termsTemplateService.js';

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

describe('P8 Real Client Terms Templates & Signed PDF Generation', () => {
  const suffix = Date.now();
  let adminUser;
  let customerA;
  let customerB;
  let adminToken;
  let customerAToken;
  let customerBToken;
  let job;
  let term;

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
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P8 Admin',
        email: `p8-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerA = await prisma.user.create({
      data: {
        name: 'P8 Customer A',
        email: `p8-cust-a-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    customerB = await prisma.user.create({
      data: {
        name: 'P8 Customer B',
        email: `p8-cust-b-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    customerAToken = signToken(customerA);
    customerBToken = signToken(customerB);

    job = await prisma.job.create({
      data: {
        reference: `P8-JOB-${suffix}`,
        propertyAddress: '88 Legal Terms Street, London',
        postcode: 'SW1A 1AA',
        serviceType: 'RICS Level 2 Home Survey with Valuation',
        clientName: customerA.name,
        clientEmail: customerA.email,
        clientId: customerA.id,
        stage: 'QUOTE_ACCEPTED',
      },
    });

    await prisma.quote.create({
      data: {
        reference: `P8-QUO-${suffix}`,
        jobId: job.id,
        baseFee: 600,
        vatRate: 20,
        vatAmount: 120,
        totalAmount: 720,
        status: 'ACCEPTED',
      },
    });
  });

  afterAll(async () => {
    if (job) {
      await prisma.document.deleteMany({ where: { jobId: job.id } });
      await prisma.auditLog.deleteMany({ where: { jobId: job.id } });
      await prisma.term.deleteMany({ where: { jobId: job.id } });
      await prisma.quote.deleteMany({ where: { jobId: job.id } });
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    await prisma.notification.deleteMany({
      where: {
        OR: [
          { userId: customerA?.id },
          { desc: { contains: `P8-JOB-${suffix}` } },
        ],
      },
    });
    const ids = [adminUser?.id, customerA?.id, customerB?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('renders all 8 verbatim client templates with zero unresolved {{...}} placeholders', async () => {
    expect(TERMS_TEMPLATE_CATALOG.length).toBeGreaterThanOrEqual(8);

    for (const tmpl of TERMS_TEMPLATE_CATALOG) {
      const rendered = await renderTermsFromTemplate({
        templateId: tmpl.templateId,
        job,
      });
      expect(rendered.templateId).toBe(tmpl.templateId);
      expect(rendered.renderedContent.length).toBeGreaterThan(500);
      expect(rendered.renderedContent).not.toMatch(/\{\{[^}]+\}\}/);
      expect(rendered.renderedContent).toContain(job.reference);
      expect(rendered.renderedContent).toContain(customerA.name);
    }
  });

  it('previews, issues, signs, generates SIGNED_TERMS PDF Document, and enforces download ownership', async () => {
    // 1. Admin previews rendered terms
    const previewRes = await request(app)
      .post('/api/v1/terms-and-documents/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jobId: job.id });
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.templateId).toBe('level_2_with_valuation');
    expect(previewRes.body.data.renderedContent).toContain('NJS Property Group Ltd');
    expect(previewRes.body.data.renderedContent).not.toMatch(/\{\{[^}]+\}\}/);

    // 2. Complete valuation schedule & assign verified valuer before issuing level_2_with_valuation
    const valuer = await prisma.user.create({
      data: {
        name: 'P8 Verified Valuer',
        email: `p8-valuer-${Date.now()}@test.local`,
        password: await bcrypt.hash('TestPass123!', 10),
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            accreditation: 'MRICS',
            ricsNumber: '654321',
            isVerifiedValuer: true,
            valuerRegistrationNumber: 'VRS-112233',
          },
        },
      },
    });
    await request(app)
      .patch(`/api/v1/terms-and-documents/jobs/${job.id}/valuation-schedule`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        valuationSchedule: {
          jobReference: job.reference,
          propertyExtent: 'Main dwelling and garden',
          intendedUsers: customerA.name,
          purpose: 'Private purchase Market Valuation',
          basisCurrency: 'Market Value in GBP',
          tenure: 'Freehold',
          leaseTerms: 'N/A (Freehold)',
          specialAssumptions: 'None',
          restrictions: 'Standard visual inspection limitations',
          conflictsAndReferrals: 'None',
        },
        valuerId: valuer.id,
      });

    await prisma.termsTemplateVersion.updateMany({
      where: { templateId: 'level_2_with_valuation' },
      data: { status: 'APPROVED' },
    });

    // Admin issues terms -> stored in DB with templateId, templateVersion, rendered content
    const issueRes = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jobId: job.id });
    expect(issueRes.status).toBe(201);
    term = issueRes.body.data.term;
    expect(term.templateId).toBe('level_2_with_valuation');
    expect(term.content.length).toBeGreaterThan(1000);

    // 3. Customer A signs terms -> signature stored, SIGNED_TERMS PDF generated, stage -> TERMS_SIGNED
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${term.id}/sign`)
      .set('Authorization', `Bearer ${customerAToken}`)
      .send({ signatureData: 'P8 Customer A' });
    expect(signRes.status).toBe(200);
    expect(signRes.body.data.signedPdfUrl).toMatch(/^\/api\/v1\/documents\/\d+\/download$/);

    const updatedJob = await prisma.job.findUnique({ where: { id: job.id } });
    expect(updatedJob.stage).toBe('TERMS_SIGNED');

    const signedPdfUrl = signRes.body.data.signedPdfUrl;

    // 4. Customer A and Admin can download signed PDF; Customer B gets 404
    const custADownload = await request(app)
      .get(signedPdfUrl)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(custADownload.status).toBe(200);
    expect(custADownload.headers['content-type']).toContain('application/pdf');

    const adminDownload = await request(app)
      .get(signedPdfUrl)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminDownload.status).toBe(200);

    const custBDownload = await request(app)
      .get(signedPdfUrl)
      .set('Authorization', `Bearer ${customerBToken}`);
    expect(custBDownload.status).toBe(404);
  });
});
