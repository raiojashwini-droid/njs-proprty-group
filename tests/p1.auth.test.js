import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { generateActivationToken } from '../src/services/customerUserService.js';

describe('P1 Auth Hardening & Account Takeover Prevention', () => {
  const ADMIN_REAL_PASSWORD = 'RealAdminSecurePassword!99';
  let adminUser;

  async function resetTestDb() {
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
    const hashedPassword = await bcrypt.hash(ADMIN_REAL_PASSWORD, 10);
    adminUser = await prisma.user.create({
      data: {
        name: 'Existing Admin',
        email: 'admin-p1@njspropertygroup.com',
        password: hashedPassword,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('register over existing admin email does NOT overwrite password, returns generic message, and returns NO token', async () => {
    const attackerPassword = 'AttackerOverridePass!123';
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Attacker',
        email: 'admin-p1@njspropertygroup.com',
        password: attackerPassword,
        role: 'ADMIN',
      });

    expect(regRes.status).toBe(200);
    expect(regRes.body.data?.token).toBeUndefined();
    expect(regRes.body.message).toMatch(/If this email can be registered/i);

    // Admin MUST NOT be able to log in with attacker's password
    const badLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin-p1@njspropertygroup.com', password: attackerPassword });
    expect(badLoginRes.status).toBe(401);

    // Admin MUST still be able to log in with their original password
    const goodLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin-p1@njspropertygroup.com', password: ADMIN_REAL_PASSWORD });
    expect(goodLoginRes.status).toBe(200);
    expect(goodLoginRes.body.data?.token).toBeTruthy();
  });

  it('new customer registers as PENDING CUSTOMER (ignores role=ADMIN), cannot login until email verified, and links jobs only after verification', async () => {
    const email = 'new-client-p1@example.com';
    const strongPass = 'ClientStrongPass!2026';

    // Pre-existing job by clientEmail before verification
    const preJob = await prisma.job.create({
      data: {
        reference: 'JOB-2026-9901',
        clientName: 'New Client',
        clientEmail: email,
        propertyAddress: '1 Test St',
        postcode: 'SW1A 1AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'QUOTE_ISSUED',
      },
    });

    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'New Client',
        email,
        password: strongPass,
        role: 'ADMIN',
      });

    expect(regRes.status).toBe(200);
    expect(regRes.body.data?.token).toBeUndefined();

    const dbUser = await prisma.user.findUnique({ where: { email } });
    expect(dbUser.role).toBe('CUSTOMER');
    expect(dbUser.status).toBe('PENDING');

    // Job must NOT be linked while user is still PENDING
    const jobBeforeVerify = await prisma.job.findUnique({ where: { id: preJob.id } });
    expect(jobBeforeVerify.clientId).toBeNull();

    // Login must be rejected while PENDING
    const pendingLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: strongPass });
    expect(pendingLoginRes.status).toBe(403);

    // Verify email via activation token
    const activationToken = generateActivationToken(dbUser);
    const activateRes = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: activationToken, password: strongPass });
    expect(activateRes.status).toBe(200);
    expect(activateRes.body.data?.token).toBeTruthy();

    // Job is now linked after verification
    const jobAfterVerify = await prisma.job.findUnique({ where: { id: preJob.id } });
    expect(jobAfterVerify.clientId).toBe(dbUser.id);

    // Now login succeeds
    const activeLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: strongPass });
    expect(activeLoginRes.status).toBe(200);
    expect(activeLoginRes.body.data?.token).toBeTruthy();
  });

  it('activation token (purpose claim) cannot be used as an access token on protected endpoints', async () => {
    const activationToken = generateActivationToken(adminUser);
    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${activationToken}`);
    expect(meRes.status).toBe(401);
  });

  it('rejects demo auto-provisioning, demo passwords, and weak/common passwords', async () => {
    // Demo auto-provisioning & hardcoded demo passwords must fail
    const demoAdminRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@demo.com', password: 'admin123' });
    expect([401, 404]).toContain(demoAdminRes.status);

    // Short password (<10 chars) rejected
    const shortPassRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Short', email: 'short-p1@example.com', password: 'Short123' });
    expect(shortPassRes.status).toBe(400);

    // Common password rejected
    const commonPassRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Common', email: 'common-p1@example.com', password: 'password123' });
    expect(commonPassRes.status).toBe(400);
  });
});
