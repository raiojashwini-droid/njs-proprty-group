import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { validateProductionEnv } from '../src/config/env.js';
import { generateTotpCode } from '../src/utils/totp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

describe('P55: Admin 2FA Enforcement, Setup/Verify Flow & Production Guard', () => {
  const email = 'p55-2fa-admin@test.local';
  const password = 'StrongPassword!2026';

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash(password, 10);
    await prisma.user.upsert({
      where: { email },
      update: {
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
        require2faSetup: true,
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorBackupCodes: null,
      },
      create: {
        name: 'P55 2FA Admin',
        email,
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
        require2faSetup: true,
        twoFactorEnabled: false,
      },
    });
  });

  it('blocks /settings with TWO_FACTOR_SETUP_REQUIRED while allowing /auth/me and /auth/2fa/*, then unlocks after setup and enforces per-session verification', async () => {
    // 1. Login before 2FA setup
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password });
    expect(loginRes.status).toBe(200);
    const setupToken = loginRes.body?.data?.token;
    expect(setupToken).toBeTruthy();
    expect(loginRes.body?.data?.user?.require2faSetup).toBe(true);

    // 2. Protected admin route /settings returns 403 { code: 'TWO_FACTOR_SETUP_REQUIRED' }
    const blockedSettings = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${setupToken}`);
    expect(blockedSettings.status).toBe(403);
    expect(blockedSettings.body?.code).toBe('TWO_FACTOR_SETUP_REQUIRED');

    // 3. /auth/me and /auth/2fa/status and /auth/2fa/setup remain reachable
    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${setupToken}`);
    expect(meRes.status).toBe(200);

    const statusRes = await request(app)
      .get('/api/v1/auth/2fa/status')
      .set('Authorization', `Bearer ${setupToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body?.data?.require2faSetup).toBe(true);

    const setupRes = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .set('Authorization', `Bearer ${setupToken}`);
    expect(setupRes.status).toBe(200);
    const secret = setupRes.body?.data?.secret;
    expect(secret).toBeTruthy();

    // 4. Confirm 6-digit TOTP -> enables 2FA, returns 10 backup codes + verified token
    const verifyRes = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .set('Authorization', `Bearer ${setupToken}`)
      .send({ code: generateTotpCode(secret) });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body?.data?.twoFactorEnabled).toBe(true);
    expect(verifyRes.body?.data?.twoFactorVerified).toBe(true);
    expect(Array.isArray(verifyRes.body?.data?.backupCodes)).toBe(true);
    expect(verifyRes.body?.data?.backupCodes).toHaveLength(10);
    const verifiedToken = verifyRes.body?.data?.token;
    expect(verifiedToken).toBeTruthy();

    // 5. With verified token, /settings now succeeds
    const allowedSettings = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${verifiedToken}`);
    expect(allowedSettings.status).toBe(200);

    // 6. New login without TOTP returns 403 TWO_FACTOR_VERIFICATION_REQUIRED with pendingToken
    const pendingLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password });
    expect(pendingLogin.status).toBe(403);
    expect(pendingLogin.body?.code).toBe('TWO_FACTOR_VERIFICATION_REQUIRED');
    expect(pendingLogin.body?.requiresTwoFactor).toBe(true);
    const pendingToken = pendingLogin.body?.pendingToken;
    expect(pendingToken).toBeTruthy();

    // 7. pendingToken cannot access /settings (returns TWO_FACTOR_VERIFICATION_REQUIRED)
    const blockedPending = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${pendingToken}`);
    expect(blockedPending.status).toBe(403);
    expect(blockedPending.body?.code).toBe('TWO_FACTOR_VERIFICATION_REQUIRED');

    // 8. Verify session with backup code -> unlocks /settings
    const backupCode = verifyRes.body.data.backupCodes[0];
    const sessionVerify = await request(app)
      .post('/api/v1/auth/2fa/verify-session')
      .set('Authorization', `Bearer ${pendingToken}`)
      .send({ backupCode });
    expect(sessionVerify.status).toBe(200);
    const finalToken = sessionVerify.body?.data?.token;
    expect(finalToken).toBeTruthy();

    const finalSettings = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${finalToken}`);
    expect(finalSettings.status).toBe(200);
  });

  it('fails loudly in production if ADMIN_2FA_ENFORCED=false', () => {
    expect(() =>
      validateProductionEnv({
        NODE_ENV: 'production',
        JWT_SECRET: 'a_very_long_production_secret_over_32_characters_12345',
        DATABASE_URL: 'mysql://user:pass@prod-db.internal:3306/njs',
        CLIENT_URL: 'https://njspropertygroup.com',
        RESEND_API_KEY: 're_prod_key_123456',
        ADMIN_2FA_ENFORCED: 'false',
      })
    ).toThrow(/ADMIN_2FA_ENFORCED/i);
  });

  it('redirects 2FA 403s in frontend apiClient without throwing into ErrorBoundary and mounts setup/verify pages', () => {
    const apiClientSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend', 'src', 'api', 'apiClient.js'), 'utf8');
    expect(apiClientSrc).toContain('TWO_FACTOR_SETUP_REQUIRED');
    expect(apiClientSrc).toContain('TWO_FACTOR_VERIFICATION_REQUIRED');
    expect(apiClientSrc).toContain('njs_admin_2fa_required');
    expect(apiClientSrc).toContain('return { twoFactorRequired: true, code: data.code }');

    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend', 'src', 'App.jsx'), 'utf8');
    expect(appSrc).toContain('/admin/2fa-setup');
    expect(appSrc).toContain('/admin/2fa-verify');

    const setupSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'frontend', 'src', 'pages', 'admin', 'Admin2faSetupPage.jsx'),
      'utf8'
    );
    expect(setupSrc).toContain('QRCode.toDataURL');
    expect(setupSrc).toContain('savedConfirmed');
    expect(setupSrc).toContain('Download .txt');

    const verifySrc = fs.readFileSync(
      path.join(ROOT_DIR, 'frontend', 'src', 'pages', 'admin', 'Admin2faVerifyPage.jsx'),
      'utf8'
    );
    expect(verifySrc).toContain('verify2faSession');
    expect(verifySrc).toContain('Backup Code');
  });
});
