import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P42: OWNER/STAFF RBAC, Disable Revocation & Session Logout-Others', () => {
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

  it('immediately revokes tokens on admin disable and supports logout-others', async () => {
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
      },
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: newAdminEmail, password: 'TestPass123!' });
    expect(loginRes.status).toBe(200);
    const activeToken = loginRes.body.data.token;

    // Disabling admin immediately invalidates active token
    const disRes = await request(app)
      .post(`/api/v1/users-and-roles/admin-team/${newAdmin.id}/disable`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(disRes.status).toBe(200);

    const afterDisable = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${activeToken}`);
    expect(afterDisable.status).toBe(401);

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
