import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { issueQuote } from '../src/services/quoteService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', '.git'].includes(entry.name)) continue;
      walkFiles(full, out);
    } else if (/\.(js|jsx|ts|tsx|css|html|json|md)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('P45: Company Details Single Source of Truth, VAT Guard & Forbidden Strings', () => {
  let ownerToken;
  let staffToken;
  let testLead;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const owner = await prisma.user.upsert({
      where: { email: 'p45-owner@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P45 Owner', email: 'p45-owner@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE' },
    });
    const staff = await prisma.user.upsert({
      where: { email: 'p45-staff@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P45 Staff', email: 'p45-staff@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE' },
    });

    const [oRes, sRes] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: owner.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: staff.email, password: 'TestPass123!' }),
    ]);
    ownerToken = oRes.body.data.token;
    staffToken = sRes.body.data.token;

    testLead = await prisma.lead.create({
      data: {
        reference: `NJS-P45-${Date.now()}`,
        clientName: 'P45 Test Client',
        clientEmail: `p45-client-${Date.now()}@example.com`,
        clientPhone: '07700900450',
        propertyAddress: '45 Source St, Fareham',
        postcode: 'PO16 0EN',
        serviceType: 'RICS Level 2 Home Survey',
        source: 'MANUAL',
        status: 'NEW',
      },
    });
  });

  afterAll(async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: '' },
      create: { key: 'vat_status', value: '', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'vat_number' },
      update: { value: '' },
      create: { key: 'vat_number', value: '', category: 'FINANCIAL' },
    });
  });

  it('contains zero forbidden placeholder strings across frontend/src, backend/src, and backend/prisma', () => {
    const forbiddenPatterns = [
      new RegExp(['084', '920'].join('')),
      new RegExp(['794', '6'].join('')),
      new RegExp(['0800 ', '169'].join('')),
      new RegExp(['Berk', 'eley'].join(''), 'i'),
      new RegExp(['\\be\\.', 'surv\\b'].join(''), 'i'),
      new RegExp(['\\bes', 'urv\\b'].join(''), 'i'),
      new RegExp(['RICS', '-089421'].join('')),
      new RegExp(['RICS', '-076512'].join('')),
      new RegExp(['RICS', '-FIRM-'].join('')),
      new RegExp(['GB 984 ', '2190 44'].join('')),
      new RegExp(['GB 924 ', '8192 14'].join('')),
    ];

    const dirs = [
      path.join(REPO_ROOT, 'frontend/src'),
      path.join(REPO_ROOT, 'backend/src'),
      path.join(REPO_ROOT, 'backend/prisma'),
    ];
    const files = dirs.flatMap((d) => walkFiles(d));
    expect(files.length).toBeGreaterThan(20);

    const hits = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const rx of forbiddenPatterns) {
        if (rx.test(content)) {
          hits.push(`${path.relative(REPO_ROOT, file)} matched ${rx}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('exposes confirmed company details on GET /api/v1/public/company-settings with empty RICS/VAT by default', async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'rics_firm_number' },
      update: { value: '' },
      create: { key: 'rics_firm_number', value: '', category: 'RICS' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: '' },
      create: { key: 'vat_status', value: '', category: 'FINANCIAL' },
    });

    const res = await request(app).get('/api/v1/public/company-settings');
    expect(res.status).toBe(200);
    expect(res.body.data.companyLegalName).toBe('NJS Property Group Ltd');
    expect(res.body.data.companyNumber).toBe('14367377');
    expect(res.body.data.registeredOfficeAddress).toBe('203 West Street, Fareham, PO16 0EN (England)');
    expect(res.body.data.tradingAddress).toBe('Belmont House, Uxbridge, UB8 1QS');
    expect(res.body.data.phoneMain).toBe('0333 305 2777');
    expect(res.body.data.phoneMobile).toBe('07444 918809');
    expect(res.body.data.emailInfo).toBe('info@njspropertygroup.com');
    expect(res.body.data.openingHours).toBe('Monday-Friday 08:30-18:00, Saturday by appointment');
    expect(res.body.data.ricsFirmNumber).toBe('');
    expect(res.body.data.vatConfirmed).toBe(false);
    expect(res.body.data.vatRate).toBe(0);
  });

  it('enforces OWNER-only settings updates and blocks sending quotes when vat_status is empty', async () => {
    // STAFF cannot update settings
    const staffPatch = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ vat_status: 'NOT_REGISTERED' });
    expect(staffPatch.status).toBe(403);

    // Empty vat_status blocks issueQuote and POST /api/v1/quotes
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: '' },
      create: { key: 'vat_status', value: '', category: 'FINANCIAL' },
    });

    await expect(
      issueQuote({ leadId: testLead.id, baseFee: 500, serviceType: 'RICS Level 2 Home Survey' })
    ).rejects.toThrow(/VAT status not confirmed/i);

    const postQuoteBlocked = await request(app)
      .post('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ leadId: testLead.id, baseFee: 500 });
    expect(postQuoteBlocked.status).toBe(400);

    // Setting REGISTERED without vat_number is rejected
    const missingVatNum = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ vat_status: 'REGISTERED', vat_number: '' });
    expect(missingVatNum.status).toBe(400);

    // Setting NOT_REGISTERED -> 0% VAT
    const notRegRes = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ vat_status: 'NOT_REGISTERED', vat_number: '' });
    expect(notRegRes.status).toBe(200);

    const q0 = await issueQuote({
      leadId: testLead.id,
      baseFee: 500,
      serviceType: 'RICS Level 2 Home Survey',
    });
    expect(Number(q0.quote.vatRate)).toBe(0);
    expect(Number(q0.quote.vatAmount)).toBe(0);
    expect(Number(q0.quote.totalAmount)).toBe(500);

    // Setting REGISTERED with vat_number -> 20% VAT
    const regRes = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ vat_status: 'REGISTERED', vat_number: 'GB123456789' });
    expect(regRes.status).toBe(200);

    const q20 = await issueQuote({
      leadId: testLead.id,
      baseFee: 600,
      serviceType: 'RICS Level 2 Home Survey',
    });
    expect(Number(q20.quote.vatRate)).toBe(0.2);
    expect(Number(q20.quote.vatAmount)).toBe(120);
    expect(Number(q20.quote.totalAmount)).toBe(720);
  });
});
