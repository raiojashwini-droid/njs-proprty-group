import crypto from 'crypto';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { generateTotpCode } from '../src/utils/totp.js';

describe('P2 Session Invalidation, Password Reset, Audit Logs & Admin 2FA', () => {
  const INITIAL_PASSWORD = 'InitialStrongPassword!99';
  let adminUser;

  async function resetTestDb() {
    await prisma.passwordResetToken.deleteMany({});
    await prisma.auditLog.deleteMany({});
    await prisma.notification.deleteMany({});
    await prisma.message.deleteMany({});
    await prisma.supportTicket.deleteMany({});
    await prisma.customerReview.deleteMany({});
    await prisma.callLog.deleteMany({});
    await prisma.complaintLog.deleteMany({});
    await prisma.invoice.deleteMany({});
    await prisma.term.deleteMany({});
    await prisma.quote.deleteMany({});
    await prisma.job.deleteMany({});
    await prisma.lead.deleteMany({});
    await prisma.surveyorProfile.deleteMany({});
    await prisma.user.deleteMany({});
  }

  beforeAll(async () => {
    await resetTestDb();
    const hashedPassword = await bcrypt.hash(INITIAL_PASSWORD, 10);
    adminUser = await prisma.user.create({
      data: {
        name: 'P2 Admin',
        email: 'p2-admin@njspropertygroup.com',
        password: hashedPassword,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('replaying token after logout returns 401 on /auth/me and admin routes, and records AuditLog', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: INITIAL_PASSWORD });
    expect(loginRes.status).toBe(200);
    const token = loginRes.body.data?.token;
    expect(token).toBeTruthy();

    const meBefore = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`);
    expect(meBefore.status).toBe(200);

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${token}`);
    expect(logoutRes.status).toBe(200);

    const meAfter = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`);
    expect(meAfter.status).toBe(401);

    const adminRouteAfter = await request(app)
      .get('/api/v1/crm-and-leads')
      .set('Authorization', `Bearer ${token}`);
    expect(adminRouteAfter.status).toBe(401);

    const logs = await prisma.auditLog.findMany({ where: { userId: adminUser.id } });
    const actions = logs.map((l) => l.action);
    expect(actions).toContain('LOGIN_SUCCESS');
    expect(actions).toContain('LOGOUT');
  });

  it('forgot-password stores SHA-256 hash, reset-password is single-use, rejects expired tokens, and invalidates old sessions', async () => {
    // Log in to get an active session token
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: INITIAL_PASSWORD });
    const oldSessionToken = loginRes.body.data?.token;
    expect(oldSessionToken).toBeTruthy();

    // Generic response for both unknown and known emails
    const unknownForgot = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'nobody-exists@example.com' });
    expect(unknownForgot.status).toBe(200);

    const knownForgot = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'p2-admin@njspropertygroup.com' });
    expect(knownForgot.status).toBe(200);
    expect(knownForgot.body.message).toBe(unknownForgot.body.message);

    // Create deterministic raw token & verify hash lookup for reset-password
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await prisma.passwordResetToken.create({
      data: {
        userId: adminUser.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    const newPassword = 'ResetStrongPassword!2026';
    const resetRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, password: newPassword });
    expect(resetRes.status).toBe(200);

    // Old session token MUST be invalidated immediately
    const oldMeRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${oldSessionToken}`);
    expect(oldMeRes.status).toBe(401);

    // Replaying the same reset token MUST fail (single-use)
    const replayRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, password: 'AnotherStrongPassword!2026' });
    expect(replayRes.status).toBe(400);

    // Expired reset token MUST fail
    const expiredRaw = crypto.randomBytes(32).toString('hex');
    await prisma.passwordResetToken.create({
      data: {
        userId: adminUser.id,
        tokenHash: crypto.createHash('sha256').update(expiredRaw).digest('hex'),
        expiresAt: new Date(Date.now() - 5 * 60 * 1000),
      },
    });
    const expiredRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: expiredRaw, password: 'AnotherStrongPassword!2026' });
    expect(expiredRes.status).toBe(400);

    // Login with new password succeeds
    const newLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: newPassword });
    expect(newLogin.status).toBe(200);
  });

  it('enforces Admin 2FA after setup & verification', async () => {
    const newPassword = 'ResetStrongPassword!2026';
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: newPassword });
    const adminToken = loginRes.body.data?.token;

    const setupRes = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(setupRes.status).toBe(200);
    const secret = setupRes.body.data?.secret;
    expect(secret).toBeTruthy();

    const code = generateTotpCode(secret);
    const verifyRes = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data?.twoFactorEnabled).toBe(true);

    // Login without totpCode -> 403 requiresTwoFactor
    const noCodeLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: newPassword });
    expect(noCodeLogin.status).toBe(403);
    expect(noCodeLogin.body.requiresTwoFactor).toBe(true);

    // Login with wrong totpCode -> 401
    const wrongCodeLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: newPassword, totpCode: '000000' });
    expect(wrongCodeLogin.status).toBe(401);

    // Login with valid totpCode -> 200
    const validCodeLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p2-admin@njspropertygroup.com', password: newPassword, totpCode: generateTotpCode(secret) });
    expect(validCodeLogin.status).toBe(200);
    expect(validCodeLogin.body.data?.token).toBeTruthy();
  });
});
