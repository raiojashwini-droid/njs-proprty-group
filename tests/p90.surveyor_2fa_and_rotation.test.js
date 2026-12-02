import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { generateTotpCode } from '../src/utils/totp.js';
import { rotateStaffCredentials } from '../src/services/staffCredentialRotationService.js';

describe('P90: Surveyor 2FA Enforcement & Staff Credential Rotation', () => {
  const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const adminEmail = `p90.admin.${uniqueSuffix}@example.com`;
  const surveyorEmail = `p90.surveyor.${uniqueSuffix}@example.com`;
  const customerEmail = `p90.customer.${uniqueSuffix}@example.com`;
  const initialPassword = 'InitialStrong!Pass90';

  let adminUser;
  let surveyorUser;
  let customerUser;

  beforeAll(async () => {
    const hash = await bcrypt.hash(initialPassword, 10);
    adminUser = await prisma.user.create({
      data: {
        name: 'P90 Test Admin',
        email: adminEmail,
        password: hash,
        role: 'ADMIN',
        adminLevel: 'STAFF',
        status: 'ACTIVE',
        require2faSetup: true,
      },
    });
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P90 Test Surveyor',
        email: surveyorEmail,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        require2faSetup: true,
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P90 Test Customer',
        email: customerEmail,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
  });

  afterAll(async () => {
    const ids = [adminUser?.id, surveyorUser?.id, customerUser?.id].filter(Boolean);
    if (ids.length > 0) {
      await prisma.passwordResetToken.deleteMany({ where: { userId: { in: ids } } });
      await prisma.auditLog.deleteMany({ where: { userId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('enforces 2FA setup and session verification for SURVEYOR accounts while keeping CUSTOMER blocked from 2FA endpoints', async () => {
    // 1. Customer cannot call 2FA endpoints
    const custLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: customerEmail, password: initialPassword, portalRole: 'CUSTOMER' });
    expect(custLogin.status).toBe(200);
    const custToken = custLogin.body.data.token;
    const cust2fa = await request(app)
      .get('/api/v1/auth/2fa/status')
      .set('Authorization', `Bearer ${custToken}`);
    expect(cust2fa.status).toBe(403);

    // 2. Surveyor login returns require2faSetup: true and blocks protected routes before 2FA setup
    const survLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorEmail, password: initialPassword, portalRole: 'SURVEYOR' });
    expect(survLogin.status).toBe(200);
    expect(survLogin.body.data.user.require2faSetup).toBe(true);
    const preSetupToken = survLogin.body.data.token;

    const blockedBeforeSetup = await request(app)
      .post('/api/v1/auth/logout-others')
      .set('Authorization', `Bearer ${preSetupToken}`);
    expect(blockedBeforeSetup.status).toBe(403);
    expect(blockedBeforeSetup.body.code).toBe('TWO_FACTOR_SETUP_REQUIRED');

    // 3. Surveyor sets up and verifies 2FA
    const setupRes = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .set('Authorization', `Bearer ${preSetupToken}`);
    expect(setupRes.status).toBe(200);
    const { secret, otpauthUrl } = setupRes.body.data;
    expect(secret).toBeTruthy();
    expect(otpauthUrl).toContain('otpauth://totp/');

    const code1 = generateTotpCode(secret);
    const verifyRes = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .set('Authorization', `Bearer ${preSetupToken}`)
      .send({ code: code1 });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.twoFactorEnabled).toBe(true);
    expect(verifyRes.body.data.twoFactorVerified).toBe(true);
    expect(Array.isArray(verifyRes.body.data.backupCodes)).toBe(true);
    expect(verifyRes.body.data.backupCodes.length).toBe(10);

    // 4. Subsequent surveyor login without TOTP code challenges with pendingToken (403 TWO_FACTOR_VERIFICATION_REQUIRED)
    const challengeLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorEmail, password: initialPassword, portalRole: 'SURVEYOR' });
    expect(challengeLogin.status).toBe(403);
    expect(challengeLogin.body.code).toBe('TWO_FACTOR_VERIFICATION_REQUIRED');
    expect(challengeLogin.body.requiresTwoFactor).toBe(true);
    const pendingToken = challengeLogin.body.pendingToken;
    expect(pendingToken).toBeTruthy();

    // 5. Pending token is blocked from normal endpoints until verify-session succeeds
    const blockedPreVerify = await request(app)
      .post('/api/v1/auth/logout-others')
      .set('Authorization', `Bearer ${pendingToken}`);
    expect(blockedPreVerify.status).toBe(403);
    expect(blockedPreVerify.body.code).toBe('TWO_FACTOR_VERIFICATION_REQUIRED');

    const code2 = generateTotpCode(secret);
    const verifySessionRes = await request(app)
      .post('/api/v1/auth/2fa/verify-session')
      .set('Authorization', `Bearer ${pendingToken}`)
      .send({ code: code2 });
    expect(verifySessionRes.status).toBe(200);
    expect(verifySessionRes.body.data.user.twoFactorVerified).toBe(true);
    const verifiedToken = verifySessionRes.body.data.token;

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${verifiedToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.twoFactorVerified).toBe(true);
  });

  it('rotates Admin & Surveyor passwords, revokes old sessions, enforces 2FA re-setup, and leaves Customers untouched', async () => {
    // Capture customer password hash before rotation
    const custBefore = await prisma.user.findUnique({ where: { id: customerUser.id } });

    // 1. Dry-run makes no DB changes
    const dryRun = await rotateStaffCredentials(prisma, {
      apply: false,
      emails: [adminEmail, surveyorEmail],
    });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.totalMatched).toBe(2);

    // 2. Apply rotation to our test Admin & Surveyor
    const applied = await rotateStaffCredentials(prisma, {
      apply: true,
      emails: [adminEmail, surveyorEmail],
      sendEmails: false,
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.totalRotated).toBe(2);

    const rotatedAdmin = applied.users.find((u) => u.email === adminEmail);
    const rotatedSurveyor = applied.users.find((u) => u.email === surveyorEmail);
    expect(rotatedAdmin?.temporaryPassword).toBeTruthy();
    expect(rotatedSurveyor?.temporaryPassword).toBeTruthy();
    expect(rotatedAdmin.temporaryPassword).not.toBe(rotatedSurveyor.temporaryPassword);

    // 3. Old password no longer works
    const oldPassLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorEmail, password: initialPassword, portalRole: 'SURVEYOR' });
    expect(oldPassLogin.status).toBe(401);

    // 4. New temporary password works and enforces 2FA setup again
    const newPassLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorEmail, password: rotatedSurveyor.temporaryPassword, portalRole: 'SURVEYOR' });
    expect(newPassLogin.status).toBe(200);
    expect(newPassLogin.body.data.user.require2faSetup).toBe(true);
    expect(newPassLogin.body.data.user.twoFactorEnabled).toBe(false);

    // 5. Reset link token works on /api/v1/auth/reset-password
    const resetToken = new URL(rotatedAdmin.resetUrl).searchParams.get('token');
    const customNewPass = 'ClientChosen!Pass99';
    const resetRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: resetToken, password: customNewPass });
    expect(resetRes.status).toBe(200);

    const adminNewLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: adminEmail, password: customNewPass, portalRole: 'ADMIN' });
    expect(adminNewLogin.status).toBe(200);
    expect(adminNewLogin.body.data.user.require2faSetup).toBe(true);

    // 6. Customer account was completely untouched
    const custAfter = await prisma.user.findUnique({ where: { id: customerUser.id } });
    expect(custAfter.password).toBe(custBefore.password);
    expect(custAfter.tokenVersion).toBe(custBefore.tokenVersion);
  });
});
