import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { encryptSecret, generateBase32Secret, generateTotpCode } from '../src/utils/totp.js';
import { getEffectiveAdmin2faPolicy } from '../src/services/admin2faPolicyService.js';

describe('P57: Configurable Admin 2FA Policy (OFF | OPTIONAL | REQUIRED)', () => {
  const password = 'StrongPassword!2026';
  const ownerEmail = 'p57-owner@test.local';
  const staffEmail = 'p57-staff@test.local';
  const no2faAdminEmail = 'p57-no2fa@test.local';
  const enabled2faAdminEmail = 'p57-enabled2fa@test.local';
  const customerEmail = 'p57-customer@test.local';
  const surveyorEmail = 'p57-surveyor@test.local';

  let totpSecret;
  let originalNodeEnv;
  let originalEnvPolicy;

  beforeAll(async () => {
    originalNodeEnv = process.env.NODE_ENV;
    originalEnvPolicy = process.env.ADMIN_2FA_POLICY;

    const pwdHash = await bcrypt.hash(password, 10);
    totpSecret = generateBase32Secret();
    const encryptedSecret = encryptSecret(totpSecret);

    const upsertUser = (email, data) =>
      prisma.user.upsert({
        where: { email },
        update: { password: pwdHash, status: 'ACTIVE', ...data },
        create: { name: email.split('@')[0], email, password: pwdHash, status: 'ACTIVE', ...data },
      });

    await upsertUser(ownerEmail, {
      role: 'ADMIN',
      adminLevel: 'OWNER',
      require2faSetup: false,
      twoFactorEnabled: false,
    });
    await upsertUser(staffEmail, {
      role: 'ADMIN',
      adminLevel: 'STAFF',
      require2faSetup: false,
      twoFactorEnabled: false,
    });
    await upsertUser(no2faAdminEmail, {
      role: 'ADMIN',
      adminLevel: 'OWNER',
      require2faSetup: true,
      twoFactorEnabled: false,
    });
    await upsertUser(enabled2faAdminEmail, {
      role: 'ADMIN',
      adminLevel: 'OWNER',
      require2faSetup: false,
      twoFactorEnabled: true,
      twoFactorSecret: encryptedSecret,
    });
    await upsertUser(customerEmail, {
      role: 'CUSTOMER',
      require2faSetup: false,
      twoFactorEnabled: false,
    });
    await upsertUser(surveyorEmail, {
      role: 'SURVEYOR',
      require2faSetup: false,
      twoFactorEnabled: false,
    });
  });

  afterAll(async () => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalEnvPolicy === undefined) delete process.env.ADMIN_2FA_POLICY;
    else process.env.ADMIN_2FA_POLICY = originalEnvPolicy;

    await prisma.systemSetting.deleteMany({ where: { key: 'admin_2fa_policy' } });
  });

  it('resolves environment defaults: development -> OFF (unless ADMIN_2FA_POLICY overrides), production -> REQUIRED (ignores env override)', async () => {
    await prisma.systemSetting.deleteMany({ where: { key: 'admin_2fa_policy' } });

    process.env.NODE_ENV = 'development';
    delete process.env.ADMIN_2FA_POLICY;
    expect((await getEffectiveAdmin2faPolicy()).policy).toBe('OFF');

    process.env.ADMIN_2FA_POLICY = 'REQUIRED';
    expect((await getEffectiveAdmin2faPolicy()).policy).toBe('REQUIRED');

    process.env.NODE_ENV = 'production';
    process.env.ADMIN_2FA_POLICY = 'OFF';
    const prodInfo = await getEffectiveAdmin2faPolicy();
    expect(prodInfo.policy).toBe('REQUIRED');
    expect(prodInfo.isProduction).toBe(true);

    process.env.NODE_ENV = originalNodeEnv;
    if (originalEnvPolicy === undefined) delete process.env.ADMIN_2FA_POLICY;
    else process.env.ADMIN_2FA_POLICY = originalEnvPolicy;
  });

  it('requires OWNER password and logs audit entry when changing admin_2fa_policy, and preserves existing 2FA secrets', async () => {
    const ownerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: ownerEmail, password });
    expect(ownerLogin.status).toBe(200);
    const ownerToken = ownerLogin.body?.data?.token;

    const staffLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: staffEmail, password });
    const staffToken = staffLogin.body?.data?.token;

    // STAFF cannot change policy
    const staffRes = await request(app)
      .put('/api/v1/users-and-roles/2fa-policy')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ policy: 'OFF', password });
    expect(staffRes.status).toBe(403);

    // Wrong owner password rejected
    const badPwdRes = await request(app)
      .put('/api/v1/users-and-roles/2fa-policy')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ policy: 'OFF', password: 'WrongPassword!' });
    expect(badPwdRes.status).toBe(401);

    // Valid owner password updates policy to OFF and writes audit log
    const okRes = await request(app)
      .put('/api/v1/users-and-roles/2fa-policy')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ policy: 'OFF', password });
    expect(okRes.status).toBe(200);
    expect(okRes.body?.data?.policy).toBe('OFF');

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'ADMIN_2FA_POLICY_CHANGED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).toBeTruthy();
    expect(audit.details).toContain('OFF');

    // Existing admin's 2FA secret is preserved (not deleted)
    const preserved = await prisma.user.findUnique({
      where: { email: enabled2faAdminEmail },
      select: { twoFactorEnabled: true, twoFactorSecret: true },
    });
    expect(preserved.twoFactorEnabled).toBe(true);
    expect(preserved.twoFactorSecret).toBeTruthy();
  });

  it('under OFF, both unconfigured and 2FA-enabled admins log in with password only and access Jobs & Settings', async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'admin_2fa_policy' },
      update: { value: 'OFF' },
      create: { key: 'admin_2fa_policy', value: 'OFF', category: 'SECURITY' },
    });

    for (const targetEmail of [no2faAdminEmail, enabled2faAdminEmail]) {
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: targetEmail, password });
      expect(loginRes.status).toBe(200);
      expect(loginRes.body?.data?.user?.admin2faPolicy).toBe('OFF');
      const token = loginRes.body?.data?.token;

      const jobsRes = await request(app)
        .get('/api/v1/survey-jobs')
        .set('Authorization', `Bearer ${token}`);
      expect(jobsRes.status).toBe(200);

      const settingsRes = await request(app)
        .get('/api/v1/settings')
        .set('Authorization', `Bearer ${token}`);
      expect(settingsRes.status).toBe(200);
    }
  });

  it('under OPTIONAL, admin without 2FA logs in normally while admin with 2FA enabled is prompted for TOTP', async () => {
    await prisma.systemSetting.upsert({
      where: { key: 'admin_2fa_policy' },
      update: { value: 'OPTIONAL' },
      create: { key: 'admin_2fa_policy', value: 'OPTIONAL', category: 'SECURITY' },
    });

    const no2faLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: no2faAdminEmail, password });
    expect(no2faLogin.status).toBe(200);
    expect(no2faLogin.body?.data?.user?.require2faSetup).toBe(false);

    const settingsRes = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${no2faLogin.body?.data?.token}`);
    expect(settingsRes.status).toBe(200);

    // Admin with 2FA enabled is still prompted for code
    const enabledNoCode = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: enabled2faAdminEmail, password });
    expect(enabledNoCode.status).toBe(403);
    expect(enabledNoCode.body?.code).toBe('TWO_FACTOR_VERIFICATION_REQUIRED');

    const enabledWithCode = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: enabled2faAdminEmail, password, totpCode: generateTotpCode(totpSecret) });
    expect(enabledWithCode.status).toBe(200);
  });

  it('under REQUIRED, admin without 2FA is blocked with TWO_FACTOR_SETUP_REQUIRED while CUSTOMER and SURVEYOR logins remain unchanged in all 3 modes', async () => {
    for (const pol of ['OFF', 'OPTIONAL', 'REQUIRED']) {
      await prisma.systemSetting.upsert({
        where: { key: 'admin_2fa_policy' },
        update: { value: pol },
        create: { key: 'admin_2fa_policy', value: pol, category: 'SECURITY' },
      });

      const custRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: customerEmail, password });
      expect(custRes.status).toBe(200);

      const survRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: surveyorEmail, password });
      expect(survRes.status).toBe(200);
    }

    // Under REQUIRED, admin without 2FA gets TWO_FACTOR_SETUP_REQUIRED
    const reqLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: no2faAdminEmail, password });
    expect(reqLogin.status).toBe(200);
    expect(reqLogin.body?.data?.user?.require2faSetup).toBe(true);

    const blocked = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${reqLogin.body?.data?.token}`);
    expect(blocked.status).toBe(403);
    expect(blocked.body?.code).toBe('TWO_FACTOR_SETUP_REQUIRED');
  });
});
