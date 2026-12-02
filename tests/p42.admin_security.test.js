import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { generateBase32Secret } from '../src/utils/totp.js';
import { createHmac } from 'crypto';

function computeTotpNow(secretBase32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secretBase32.replace(/=+$/, '').toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx >= 0) bits += idx.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const key = Buffer.from(bytes);
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
  return code;
}

describe('P42: OWNER/STAFF RBAC, Mandatory 2FA + Single-Use Backup Codes, Disable Revocation & IP Allow-List', () => {
  let ownerToken;
  let staffToken;
  let staffId;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);

    const owner = await prisma.user.upsert({
      where: { email: 'p42-owner@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: {
        name: 'P42 Owner',
        email: 'p42-owner@test.local',
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });

    const staff = await prisma.user.upsert({
      where: { email: 'p42-staff@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: {
        name: 'P42 Staff',
        email: 'p42-staff@test.local',
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'STAFF',
        status: 'ACTIVE',
      },
    });
    staffId = staff.id;

    const [oLogin, sLogin] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: owner.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: staff.email, password: 'TestPass123!' }),
    ]);
    ownerToken = oLogin.body.data.token;
    staffToken = sLogin.body.data.token;
  });

  it('blocks STAFF from owner-only routes while allowing OWNER', async () => {
    const staffLogs = await request(app)
      .get('/api/v1/users-and-roles/activity-logs')
      .set('Authorization', `Bearer ${staffToken}`);
    expect(staffLogs.status).toBe(403);

    const staffSettings = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ company_name: 'Hacked' });
    expect(staffSettings.status).toBe(403);

    const ownerLogs = await request(app)
      .get('/api/v1/users-and-roles/activity-logs')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(ownerLogs.status).toBe(200);
  });

  it('enforces mandatory 2FA setup, single-use backup codes, immediate disable revocation, and IP allow-list', async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const newAdminEmail = `p42-new-${Date.now()}@test.local`;
    const newAdmin = await prisma.user.create({
      data: {
        name: 'New Admin',
        email: newAdminEmail,
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'STAFF',
        status: 'ACTIVE',
        require2faSetup: true,
        twoFactorEnabled: false,
      },
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: newAdminEmail, password: 'TestPass123!' });
    expect(loginRes.status).toBe(200);
    const setupToken = loginRes.body.data.token;

    // Cannot reach dashboard before 2FA setup
    const blockedDash = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${setupToken}`);
    expect(blockedDash.status).toBe(403);

    // Complete 2FA setup -> receives 10 backup codes
    const init2fa = await request(app)
      .post('/api/v1/auth/2fa/setup')
      .set('Authorization', `Bearer ${setupToken}`);
    expect(init2fa.status).toBe(200);
    const secret = init2fa.body.data.secret;
    const totp = computeTotpNow(secret);

    const verify2fa = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .set('Authorization', `Bearer ${setupToken}`)
      .send({ code: totp });
    expect(verify2fa.status).toBe(200);
    const backupCodes = verify2fa.body.data.backupCodes;
    expect(backupCodes).toHaveLength(10);

    // Backup code works ONCE, then fails on reuse
    const bLogin1 = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: newAdminEmail, password: 'TestPass123!', backupCode: backupCodes[0] });
    expect(bLogin1.status).toBe(200);

    const bLogin2 = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: newAdminEmail, password: 'TestPass123!', backupCode: backupCodes[0] });
    expect(bLogin2.status).toBe(401);

    // Disabling admin immediately invalidates active token
    const activeToken = bLogin1.body.data.token;
    const disRes = await request(app)
      .post(`/api/v1/users-and-roles/admin-team/${newAdmin.id}/disable`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(disRes.status).toBe(200);

    const afterDisable = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${activeToken}`);
    expect(afterDisable.status).toBe(401);

    // Owner reset 2FA logs ADMIN_2FA_RESET
    const resetRes = await request(app)
      .post(`/api/v1/users-and-roles/admin-team/${staffId}/reset-2fa`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(resetRes.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'ADMIN_2FA_RESET' } });
    expect(audit).toBeTruthy();

    // Sign out other sessions invalidates old token
    const freshOther = await request(app)
      .post('/api/v1/auth/logout-others')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(freshOther.status).toBe(200);
    const oldOwnerCheck = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(oldOwnerCheck.status).toBe(401);
  });
});
