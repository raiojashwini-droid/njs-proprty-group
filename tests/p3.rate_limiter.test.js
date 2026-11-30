import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P3 Auth Rate Limiters (Per-User+IP Isolation, Retry-After, Admin Unlock)', () => {
  const TEST_PASSWORD = 'P3StrongPassword!2026';
  let adminToken;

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
    const hashedPassword = await bcrypt.hash(TEST_PASSWORD, 10);

    await prisma.user.create({
      data: {
        name: 'P3 Admin',
        email: 'p3-admin@njspropertygroup.com',
        password: hashedPassword,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    await prisma.user.create({
      data: {
        name: 'P3 User One',
        email: 'p3-user1@example.com',
        password: hashedPassword,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    await prisma.user.create({
      data: {
        name: 'P3 User Two',
        email: 'p3-user2@example.com',
        password: hashedPassword,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'p3-admin@njspropertygroup.com', password: TEST_PASSWORD });
    adminToken = adminLogin.body.data?.token;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('allows 30 consecutive successful logins without rate limiting', async () => {
    for (let i = 0; i < 30; i += 1) {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .set('x-enable-rate-limit', 'true')
        .set('x-forwarded-for', '203.0.113.10')
        .send({ email: 'p3-user1@example.com', password: TEST_PASSWORD });
      expect(res.status).toBe(200);
    }
  });

  it('10 wrong passwords lock only that email+IP (with Retry-After), leaving other users on same IP unaffected, and admin unlock clears it', async () => {
    const sharedIp = '203.0.113.55';

    for (let i = 0; i < 10; i += 1) {
      const badRes = await request(app)
        .post('/api/v1/auth/login')
        .set('x-enable-rate-limit', 'true')
        .set('x-forwarded-for', sharedIp)
        .send({ email: 'p3-user1@example.com', password: 'WrongPassword!123' });
      expect(badRes.status).toBe(401);
    }

    // 11th attempt for user1 on sharedIp is locked out with 429 & Retry-After
    const lockedRes = await request(app)
      .post('/api/v1/auth/login')
      .set('x-enable-rate-limit', 'true')
      .set('x-forwarded-for', sharedIp)
      .send({ email: 'p3-user1@example.com', password: TEST_PASSWORD });
    expect(lockedRes.status).toBe(429);
    expect(lockedRes.headers['retry-after']).toBeTruthy();

    // User2 on the exact same shared IP is completely unaffected
    const user2Res = await request(app)
      .post('/api/v1/auth/login')
      .set('x-enable-rate-limit', 'true')
      .set('x-forwarded-for', sharedIp)
      .send({ email: 'p3-user2@example.com', password: TEST_PASSWORD });
    expect(user2Res.status).toBe(200);

    // Admin emergency unlock clears lockout for user1
    const unlockRes = await request(app)
      .post('/api/v1/auth/unlock-account')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'p3-user1@example.com' });
    expect(unlockRes.status).toBe(200);

    // User1 can now log in again from sharedIp
    const unlockedLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('x-enable-rate-limit', 'true')
      .set('x-forwarded-for', sharedIp)
      .send({ email: 'p3-user1@example.com', password: TEST_PASSWORD });
    expect(unlockedLoginRes.status).toBe(200);
  });
});
