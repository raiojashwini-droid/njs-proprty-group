import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

describe('P53: Settings Page Real Data & Env-Only Secrets', () => {
  let ownerToken;
  let originalResendKey;
  let originalEmailProvider;

  beforeAll(async () => {
    originalResendKey = process.env.RESEND_API_KEY;
    originalEmailProvider = process.env.EMAIL_PROVIDER;

    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    await prisma.user.upsert({
      where: { email: 'p53-owner@test.local' },
      update: {
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
        require2faSetup: false,
        twoFactorEnabled: false,
      },
      create: {
        name: 'P53 Owner',
        email: 'p53-owner@test.local',
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
        require2faSetup: false,
        twoFactorEnabled: false,
      },
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p53-owner@test.local', password: 'TestPass123!' });
    ownerToken = loginRes.body?.data?.token || loginRes.body?.token;
    expect(ownerToken).toBeTruthy();
  });

  afterAll(async () => {
    if (originalResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalResendKey;

    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
  });

  it('has no hardcoded percentages, fake Active & Ready status, or editable API key input in AdminSettingsPage.jsx', () => {
    const src = fs.readFileSync(
      path.join(ROOT_DIR, 'frontend', 'src', 'pages', 'admin', 'AdminSettingsPage.jsx'),
      'utf8'
    );
    const withoutVatLabels = src.replace(/20% UK VAT|0% VAT/g, '');
    expect(withoutVatLabels).not.toMatch(/\d+(\.\d+)?%/);
    expect(src).not.toContain('99.9%');
    expect(src).not.toContain('Active & Ready');
    expect(src).not.toContain('Primary Inbox Rate');
    expect(src).not.toContain('Resend Secret API Key');
    expect(src).not.toContain('resend_api_key');
    expect(src).not.toContain('smtp_password');
    expect(src).toContain('No emails sent yet');
    expect(src).toContain('API key configured:');
  });

  it('rejects storing Resend/SMTP secrets in system_settings via PATCH /api/v1/settings and never returns them in GET', async () => {
    const patchRes = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ resend_api_key: 're_fake_secret_key_12345' });

    expect(patchRes.status).toBe(400);
    expect(patchRes.body?.message).toMatch(/environment variables/i);

    const getRes = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(getRes.status).toBe(200);
    const settings = getRes.body?.data?.settings || {};
    expect(settings.resend_api_key).toBeUndefined();
    expect(settings.smtp_password).toBeUndefined();
  });

  it('returns real EmailLog stats and env config boolean from GET /api/v1/settings/email-status', async () => {
    delete process.env.RESEND_API_KEY;
    process.env.EMAIL_PROVIDER = 'resend';

    const res = await request(app)
      .get('/api/v1/settings/email-status')
      .set('Authorization', `Bearer ${ownerToken}`);

    expect(res.status).toBe(200);
    const data = res.body?.data;
    expect(data).toBeDefined();
    expect(data.isConfigured).toBe(false);
    expect(data.provider).toBe('not_configured');
    expect(typeof data.emailFrom).toBe('string');
    expect(typeof data.sentLast7Days).toBe('number');
    expect(typeof data.failedLast7Days).toBe('number');
    expect(typeof data.totalEmails).toBe('number');
    expect(data).not.toHaveProperty('apiKey');
    expect(data).not.toHaveProperty('resend_api_key');
  });

  it('returns real provider error from POST /api/v1/settings/test-email when RESEND_API_KEY is missing', async () => {
    delete process.env.RESEND_API_KEY;
    process.env.EMAIL_PROVIDER = 'resend';

    const res = await request(app)
      .post('/api/v1/settings/test-email')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ to: 'p53-owner@test.local' });

    expect(res.status).toBe(400);
    expect(res.body?.success).toBe(false);
    expect(res.body?.message).toContain('RESEND_API_KEY missing or invalid');
  });
});
