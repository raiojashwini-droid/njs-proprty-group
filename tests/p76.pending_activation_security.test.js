import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { ensureCustomerUser, generateActivationToken } from '../src/services/customerUserService.js';
import { resetActivationResendCooldownForTests } from '../src/controllers/authController.js';
import * as emailService from '../src/services/emailService.js';

describe('P76: PENDING Customer Activation Security & Enumeration Hardening', () => {
  const stamp = Date.now();
  const victimEmail = `victim-p76-${stamp}@example.com`;
  const activeEmail = `active-p76-${stamp}@example.com`;
  const adminEmail = `admin-p76-${stamp}@njspropertygroup.com`;
  const freshEmail = `fresh-p76-${stamp}@example.com`;
  const realPassword = 'RealOwnerPassword!2026';

  let activeUser;
  let adminUser;

  beforeAll(async () => {
    const hash = await bcrypt.hash(realPassword, 10);
    activeUser = await prisma.user.create({
      data: {
        name: 'Active Client',
        email: activeEmail,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    adminUser = await prisma.user.create({
      data: {
        name: 'Admin User',
        email: adminEmail,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
  });

  beforeEach(() => {
    resetActivationResendCooldownForTests();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('blocks the PENDING account takeover attack: register never overwrites password/name/phone, activation sets link-holder password, and token is single-use', async () => {
    // 1. Victim submits an enquiry -> ensureCustomerUser creates PENDING customer with random unusable password
    const pendingVictim = await ensureCustomerUser({
      email: victimEmail,
      name: 'Victim Real Name',
      phone: '07700900111',
    });
    expect(pendingVictim.role).toBe('CUSTOMER');
    expect(pendingVictim.status).toBe('PENDING');
    const originalHash = pendingVictim.password;

    // Pre-existing job for victimEmail must remain unlinked until email verification
    const preJob = await prisma.job.create({
      data: {
        reference: `JOB-P76-${stamp}`,
        clientName: 'Victim Real Name',
        clientEmail: victimEmail,
        propertyAddress: '10 Downing St',
        postcode: 'SW1A 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'QUOTE_ISSUED',
      },
    });
    expect(preJob.clientId).toBeNull();

    // Spy on activation email dispatch to verify per-email 10-minute cooldown
    const emailSpy = vi
      .spyOn(emailService, 'sendPortalActivationEmail')
      .mockResolvedValue({ sent: true });

    // 2. Attacker calls /register with victim's email and attacker's password, name, and phone
    const attackerPassword = 'AttackerPassword!999';
    const attackRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Attacker Name',
        email: victimEmail,
        password: attackerPassword,
        phone: '07700999999',
      });

    expect(attackRes.status).toBe(200);
    expect(attackRes.body.data?.token).toBeUndefined();
    expect(attackRes.body.message).toBe('If this email can be registered, check your inbox');
    expect(emailSpy).toHaveBeenCalledTimes(1);

    // Verify stored user fields were NEVER modified by attacker's register call
    const afterAttackUser = await prisma.user.findUnique({ where: { id: pendingVictim.id } });
    expect(afterAttackUser.password).toBe(originalHash);
    expect(afterAttackUser.name).toBe('Victim Real Name');
    expect(afterAttackUser.phone).toBe('07700900111');
    expect(afterAttackUser.status).toBe('PENDING');

    // Second register attempt within 10 minutes is rate-limited (does not resend email)
    const attackRes2 = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Attacker Name 2',
        email: victimEmail,
        password: attackerPassword,
      });
    expect(attackRes2.status).toBe(200);
    expect(attackRes2.body.message).toBe(attackRes.body.message);
    expect(emailSpy).toHaveBeenCalledTimes(1);

    // 3. Activation token cannot be used as an access token
    const activationToken = generateActivationToken(afterAttackUser);
    const meWithActivation = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${activationToken}`);
    expect(meWithActivation.status).toBe(401);

    // 4. Victim activates using the activation link and chooses their own password
    const victimChosenPassword = 'VictimChosenStrong!2026';
    const activateRes = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: activationToken, password: victimChosenPassword });

    expect(activateRes.status).toBe(200);
    expect(activateRes.body.data?.token).toBeTruthy();

    const activatedUser = await prisma.user.findUnique({ where: { id: pendingVictim.id } });
    expect(activatedUser.status).toBe('ACTIVE');
    expect(activatedUser.tokenVersion).toBe(pendingVictim.tokenVersion + 1);

    // Job is now linked after verification
    const linkedJob = await prisma.job.findUnique({ where: { id: preJob.id } });
    expect(linkedJob.clientId).toBe(pendingVictim.id);

    // 5. Attacker CANNOT log in with attackerPassword
    const attackerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: victimEmail, password: attackerPassword });
    expect(attackerLogin.status).toBe(401);

    // Victim CAN log in with victimChosenPassword
    const victimLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: victimEmail, password: victimChosenPassword });
    expect(victimLogin.status).toBe(200);
    expect(victimLogin.body.data?.token).toBeTruthy();

    // 6. Activation token CANNOT be reused
    const reuseRes = await request(app)
      .post('/api/v1/auth/activate')
      .send({ token: activationToken, password: 'AnotherPassword!2026' });
    expect(reuseRes.status).toBe(400);
  });

  it('registering with ACTIVE customer or ADMIN email changes nothing and returns identical generic response as a new email', async () => {
    vi.spyOn(emailService, 'sendPortalActivationEmail').mockResolvedValue({ sent: true });
    const probePassword = 'ProbePassword!2026';

    const activeReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Spoof', email: activeEmail, password: probePassword });

    const adminReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Spoof', email: adminEmail, password: probePassword });

    const freshReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Fresh User', email: freshEmail, password: probePassword });

    // Identical status, data, and message for existing and new emails
    expect(activeReg.status).toBe(200);
    expect(adminReg.status).toBe(200);
    expect(freshReg.status).toBe(200);
    expect(activeReg.body).toEqual(freshReg.body);
    expect(adminReg.body).toEqual(freshReg.body);

    // Existing ACTIVE customer and ADMIN passwords unchanged
    const dbActive = await prisma.user.findUnique({ where: { id: activeUser.id } });
    const dbAdmin = await prisma.user.findUnique({ where: { id: adminUser.id } });
    expect(await bcrypt.compare(realPassword, dbActive.password)).toBe(true);
    expect(await bcrypt.compare(realPassword, dbAdmin.password)).toBe(true);
    expect(await bcrypt.compare(probePassword, dbActive.password)).toBe(false);
    expect(await bcrypt.compare(probePassword, dbAdmin.password)).toBe(false);
  });
});
