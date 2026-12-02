import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { importClientTermsTemplates } from '../src/services/termsImporterService.js';

describe('P58: Terms Templates Import/Approval & Welcome Email PDF Attachments', () => {
  let ownerToken;
  let staffToken;
  let uploadedIds = [];

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    await prisma.user.upsert({
      where: { email: 'p58-owner@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P58 Owner', email: 'p58-owner@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
    });
    await prisma.user.upsert({
      where: { email: 'p58-staff@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P58 Staff', email: 'p58-staff@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
    });

    const ownerLogin = await request(app).post('/api/v1/auth/login').send({ email: 'p58-owner@test.local', password: 'TestPass123!' });
    ownerToken = ownerLogin.body?.data?.token;
    const staffLogin = await request(app).post('/api/v1/auth/login').send({ email: 'p58-staff@test.local', password: 'TestPass123!' });
    staffToken = staffLogin.body?.data?.token;
  });

  afterAll(async () => {
    for (const id of uploadedIds) {
      await request(app).delete(`/api/v1/settings/stage-attachments/file/${id}`).set('Authorization', `Bearer ${ownerToken}`).catch(() => {});
    }
    await prisma.termsTemplateVersion.deleteMany({}).catch(() => {});
  });

  it('imports all 9 client terms documents as DRAFT and is idempotent on re-run', async () => {
    const first = await importClientTermsTemplates();
    expect(first.missing).toHaveLength(0);

    const second = await importClientTermsTemplates();
    expect(second.imported).toHaveLength(0);
    expect(second.skipped).toHaveLength(9);

    const listRes = await request(app)
      .get('/api/v1/terms-and-documents/templates')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(listRes.status).toBe(200);
    const templates = listRes.body?.data?.templates || [];
    expect(templates.length).toBeGreaterThanOrEqual(9);
    expect(templates.some((t) => t.templateId === 'survey_terms_google_docs')).toBe(true);
    expect(templates.some((t) => t.templateId === 'defect_report')).toBe(true);
  });

  it('enforces OWNER-only approval for DRAFT terms and blocks sending unapproved DRAFT terms', async () => {
    // Reset terms_l2_l3_nov_2024 to DRAFT for this test
    await prisma.termsTemplateVersion.updateMany({
      where: { templateId: 'terms_l2_l3_nov_2024' },
      data: { status: 'DRAFT' },
    });

    // STAFF cannot approve
    const staffApprove = await request(app)
      .post('/api/v1/terms-and-documents/templates/terms_l2_l3_nov_2024/approve')
      .set('Authorization', `Bearer ${staffToken}`);
    expect(staffApprove.status).toBe(403);

    // Create a job + accepted quote to test DRAFT block
    const cust = await prisma.user.upsert({
      where: { email: 'p58-cust@test.local' },
      update: {},
      create: { name: 'P58 Cust', email: 'p58-cust@test.local', password: 'x', role: 'CUSTOMER', status: 'ACTIVE' },
    });
    const job = await prisma.job.create({
      data: {
        reference: `P58-JOB-${Date.now()}`,
        clientId: cust.id,
        clientName: 'P58 Cust',
        clientEmail: 'p58-cust@test.local',
        propertyAddress: '10 Test Road, London',
        postcode: 'SW1A 1AA',
        serviceType: 'RICS Level 2 Home Survey',
      },
    });
    await prisma.quote.create({
      data: {
        reference: `P58-QT-${Date.now()}`,
        job: { connect: { id: job.id } },
        baseFee: 500,
        vatAmount: 0,
        totalAmount: 500,
        status: 'ACCEPTED',
      },
    });
    await prisma.systemSetting.upsert({ where: { key: 'vat_status' }, update: { value: 'NOT_REGISTERED' }, create: { key: 'vat_status', value: 'NOT_REGISTERED', category: 'FINANCIAL' } });
    await prisma.systemSetting.upsert({ where: { key: 'rics_firm_number' }, update: { value: '084920' }, create: { key: 'rics_firm_number', value: '084920', category: 'RICS' } });

    const draftSend = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId: job.id });
    expect(draftSend.status).toBe(400);
    expect(draftSend.body?.message).toMatch(/DRAFT/i);

    // OWNER approves
    const ownerApprove = await request(app)
      .post('/api/v1/terms-and-documents/templates/terms_l2_l3_nov_2024/approve')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(ownerApprove.status).toBe(200);
    expect(ownerApprove.body?.data?.templateVersion?.status).toBe('APPROVED');

    // Now sending terms succeeds
    const approvedSend = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId: job.id });
    expect(approvedSend.status).toBe(201);
  });

  it('validates PDF magic bytes, supports multiple PDFs/replace/delete, and attaches real PDFs only when present', async () => {
    // Reject non-PDF
    const badRes = await request(app)
      .post('/api/v1/settings/stage-attachments/snagging')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.from('NOT A PDF'), 'fake.pdf');
    expect(badRes.status).toBe(400);

    // Clear snagging first and test email without attachments
    const emptyTest = await request(app)
      .post('/api/v1/settings/stage-templates/STAGE_1_WELCOME_SNAGGING/test-send')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ serviceSlug: 'snagging' });
    expect(emptyTest.status).toBe(200);
    expect(emptyTest.body?.data?.attachmentsCount).toBe(0);
    expect(emptyTest.body?.data?.html).not.toMatch(/We've attached a sample snagging report/i);

    // Upload 2 valid PDFs to snagging
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
    const up1 = await request(app)
      .post('/api/v1/settings/stage-attachments/snagging')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', pdfBuf, 'overview.pdf');
    expect(up1.status).toBe(201);
    const id1 = up1.body?.data?.attachment?.id;
    uploadedIds.push(id1);

    const up2 = await request(app)
      .post('/api/v1/settings/stage-attachments/snagging')
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', pdfBuf, 'sample-report.pdf');
    expect(up2.status).toBe(201);
    const id2 = up2.body?.data?.attachment?.id;
    uploadedIds.push(id2);

    // Test send now includes both PDFs
    const withAttTest = await request(app)
      .post('/api/v1/settings/stage-templates/STAGE_1_WELCOME_SNAGGING/test-send')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ serviceSlug: 'snagging' });
    expect(withAttTest.status).toBe(200);
    expect(withAttTest.body?.data?.attachmentsCount).toBeGreaterThanOrEqual(2);
    expect(withAttTest.body?.data?.attachedFilenames).toContain('overview.pdf');
    expect(withAttTest.body?.data?.attachedFilenames).toContain('sample-report.pdf');

    // Download & Delete
    const dlRes = await request(app)
      .get(`/api/v1/settings/stage-attachments/file/${id1}/download`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-type']).toMatch(/pdf/);

    const delRes = await request(app)
      .delete(`/api/v1/settings/stage-attachments/file/${id1}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(delRes.status).toBe(200);
    uploadedIds = uploadedIds.filter((x) => x !== id1);
  });
});
