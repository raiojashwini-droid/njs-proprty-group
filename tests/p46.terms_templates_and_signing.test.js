import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { renderTermsFromTemplate } from '../src/services/termsTemplateService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('P46: Client Terms Templates, Blocking Rules, Versioning & Signed PDFs', () => {
  let ownerToken;
  let customerToken;
  let otherCustomerToken;
  let customerUser;
  let jobId;
  let quoteId;
  let termId;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const owner = await prisma.user.upsert({
      where: { email: 'p46-owner@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P46 Owner', email: 'p46-owner@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE' },
    });
    customerUser = await prisma.user.upsert({
      where: { email: `p46-cust-${Date.now()}@test.local` },
      update: { password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
      create: { name: 'P46 Customer', email: `p46-cust-${Date.now()}@test.local`, password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    const otherCust = await prisma.user.upsert({
      where: { email: `p46-other-${Date.now()}@test.local` },
      update: { password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
      create: { name: 'P46 Other', email: `p46-other-${Date.now()}@test.local`, password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    const [oRes, cRes, ocRes] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: owner.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: customerUser.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: otherCust.email, password: 'TestPass123!' }),
    ]);
    ownerToken = oRes.body.data.token;
    customerToken = cRes.body.data.token;
    otherCustomerToken = ocRes.body.data.token;

    const job = await prisma.job.create({
      data: {
        reference: `NJS-P46-${Date.now()}`,
        clientId: customerUser.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        propertyAddress: '46 Terms Way, Fareham',
        postcode: 'PO16 0EN',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'QUOTE_ACCEPTED',
        keyholderName: 'Agent Keyholder',
        accessArrangement: 'Collect keys',
      },
    });
    jobId = job.id;

    const quote = await prisma.quote.create({
      data: {
        reference: `QUO-P46-${Date.now()}`,
        jobId: job.id,
        baseFee: 600,
        vatRate: 0,
        vatAmount: 0,
        totalAmount: 600,
        status: 'ACCEPTED',
        acceptedAt: new Date(),
      },
    });
    quoteId = quote.id;
  });

  afterAll(async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: '' },
      create: { key: 'vat_status', value: '', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'rics_firm_number' },
      update: { value: '' },
      create: { key: 'rics_firm_number', value: '', category: 'RICS' },
    });
  });

  it('blocks rendering/sending when vat_status or required rics_firm_number is empty, and renders all 5+ service groups cleanly when filled', async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: '' },
      create: { key: 'vat_status', value: '', category: 'FINANCIAL' },
    });

    const blockedRes = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId });
    expect(blockedRes.status).toBe(400);
    expect(blockedRes.body.message).toMatch(/vat_status/i);

    // Confirm NOT_REGISTERED -> VAT wording says "VAT: not registered"
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: 'NOT_REGISTERED' },
      create: { key: 'vat_status', value: 'NOT_REGISTERED', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'rics_firm_number' },
      update: { value: '' },
      create: { key: 'rics_firm_number', value: '', category: 'RICS' },
    });

    // 07_Level_2_and_Valuation requires RICS firm number -> blocked when empty
    await expect(
      renderTermsFromTemplate({
        serviceType: 'RICS Level 2 Home Survey',
        templateId: 'level_2_and_valuation_07',
        job: { reference: 'NJS-1', clientName: 'Test', propertyAddress: '1 High St' },
        strict: true,
      })
    ).rejects.toThrow(/rics_firm_number/i);

    // Fill RICS firm number
    await prisma.systemSetting.upsert({
      where: { key: 'rics_firm_number' },
      update: { value: '123456' },
      create: { key: 'rics_firm_number', value: '123456', category: 'RICS' },
    });

    const serviceTypes = [
      'RICS Level 2 Home Survey',
      'RICS Level 2 Home Survey with Valuation',
      'RICS Level 3 Building Survey with Valuation',
      'RICS Standard Red Book Valuation',
      'Damp and Timber Survey',
      'CPR Part 35 Expert Witness',
    ];

    for (const svc of serviceTypes) {
      const rendered = await renderTermsFromTemplate({
        serviceType: svc,
        job: {
          reference: 'NJS-P46-SVC',
          clientName: 'Jane Client',
          clientEmail: 'jane@example.com',
          clientPhone: '07700900111',
          propertyAddress: '10 Test Road, London',
          postcode: 'SW1A 1AA',
          keyholderName: 'Estate Agent',
          accessArrangement: 'Keys at office',
        },
        quote: { totalAmount: 650 },
        strict: true,
      });
      expect(rendered.canSend).toBe(true);
      expect(rendered.missingFields).toEqual([]);
      expect(rendered.vatText).toBe('VAT: not registered');
      expect(rendered.renderedContent).not.toMatch(/\[\[t\|/);
      expect(rendered.renderedContent).not.toMatch(/\[Confirm firm RICS/i);
      expect(rendered.renderedContent).not.toMatch(/\[VAT number/i);
    }
  });

  it('sends terms, records customer phone at signing, generates signed PDF with customer isolation, and preserves signed version on template bump', async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: 'REGISTERED' },
      create: { key: 'vat_status', value: 'REGISTERED', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'vat_number' },
      update: { value: 'GB123456789' },
      create: { key: 'vat_number', value: 'GB123456789', category: 'FINANCIAL' },
    });

    await prisma.termsTemplateVersion.updateMany({
      where: { templateId: 'terms_l2_l3_nov_2024' },
      data: { status: 'APPROVED' },
    });

    const issueRes = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId });
    expect(issueRes.status).toBe(201);
    termId = issueRes.body.data.term.id;
    const originalVersion = issueRes.body.data.term.templateVersion;
    expect(issueRes.body.data.term.content).toContain('VAT at 20% included');

    // Customer signs with phone supplied on signing page
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        signatureData: 'P46 Customer',
        customerPhone: '07700900888',
      });
    expect(signRes.status).toBe(200);
    expect(signRes.body.data.signedPdfUrl).toBeTruthy();

    const updatedTerm = await prisma.term.findUnique({ where: { id: termId } });
    expect(updatedTerm.content).toContain('07700900888');

    const signedDocId = signRes.body.data.signedDocumentId;
    const ownPdf = await request(app)
      .get(`/api/v1/documents/${signedDocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(ownPdf.status).toBe(200);
    expect(ownPdf.headers['content-type']).toMatch(/pdf/);

    // Other customer cannot download signed PDF
    const otherPdf = await request(app)
      .get(`/api/v1/documents/${signedDocId}/download`)
      .set('Authorization', `Bearer ${otherCustomerToken}`);
    expect([403, 404]).toContain(otherPdf.status);

    // Bump template version in Admin Settings > Terms
    const cfgRes = await request(app)
      .patch('/api/v1/terms-and-documents/config')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        templateVersions: {
          terms_l2_l3_nov_2024: { templateVersion: '2026-12', effectiveFrom: '2026-12-01' },
        },
      });
    expect(cfgRes.status).toBe(200);

    // Previously signed term keeps its original version & content unchanged
    const afterBumpTerm = await prisma.term.findUnique({ where: { id: termId } });
    expect(afterBumpTerm.templateVersion).toBe(originalVersion);
    expect(afterBumpTerm.content).toBe(updatedTerm.content);
  });

  it('removed old mock terms clauses from frontend', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'frontend/src/mock/terms.js'))).toBe(false);
    const dataTerms = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/data/terms.js'), 'utf8');
    expect(dataTerms).not.toContain('GBP 250,000');
    expect(dataTerms).not.toContain('clauses: [\n      {');
  });
});
