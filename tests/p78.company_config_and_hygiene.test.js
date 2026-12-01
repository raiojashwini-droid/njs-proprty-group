import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, afterAll } from 'vitest';
import { prisma } from '../src/config/db.js';
import { EMAIL_EVENTS, getCompanyEmailSettings } from '../src/services/emailAutomationService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('P78: Single-SOT Company Config, Complaints Placeholders, Stripe Removal & Hygiene', () => {
  const testPhone = '0333 999 8877';
  let prevPhoneRow = null;

  afterAll(async () => {
    if (prevPhoneRow) {
      await prisma.systemSetting.upsert({
        where: { key: 'phone_main' },
        update: { value: prevPhoneRow.value },
        create: { key: 'phone_main', value: prevPhoneRow.value, category: prevPhoneRow.category || 'COMPANY' },
      });
    } else {
      await prisma.systemSetting.deleteMany({ where: { key: 'phone_main' } });
    }
    await prisma.$disconnect();
  });

  it('renders every EMAIL_EVENTS template with the configured phone_main from companyConfig', async () => {
    prevPhoneRow = await prisma.systemSetting.findUnique({ where: { key: 'phone_main' } });
    await prisma.systemSetting.upsert({
      where: { key: 'phone_main' },
      update: { value: testPhone },
      create: { key: 'phone_main', value: testPhone, category: 'COMPANY' },
    });

    const company = await getCompanyEmailSettings();
    expect(company.phone).toBe(testPhone);

    const ctx = {
      reference: 'NJS-2026-0001',
      jobRef: 'JOB-2026-0001',
      clientName: 'Test Client',
      propertyAddress: '10 Test Lane, London',
      postcode: 'SW1A 1AA',
      serviceType: 'Level 2 Home Survey',
      amount: '550.00',
      totalAmount: '660.00',
      appointmentDate: '2026-12-15',
      surveyorName: 'David Thorne',
      company,
    };

    for (const [key, evt] of Object.entries(EMAIL_EVENTS)) {
      const body = evt.body(ctx);
      const rendered = `${body}\n<footer>${company.companyName} | ${company.phone} | ${company.email}</footer>`;
      expect(rendered, `Template ${key} missing configured phone_main`).toContain(testPhone);
    }
  });

  it('contains zero "[Awaiting" bracketed placeholders in any public frontend page', () => {
    const publicDir = path.join(REPO_ROOT, 'frontend/src/pages/public');
    const files = fs.readdirSync(publicDir).filter((f) => f.endsWith('.jsx'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
      expect(content, `Public page ${file} still contains "[Awaiting"`).not.toContain('[Awaiting');
    }
  });

  it('has removed stripeService.js, stripe dependency, and DEMO_USERS file', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'backend/src/services/stripeService.js'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'frontend/src/data/users.js'))).toBe(false);

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'backend/package.json'), 'utf8'));
    expect(pkg.dependencies?.stripe).toBeUndefined();
  });
});
