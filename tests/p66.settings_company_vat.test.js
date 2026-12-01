import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

const signToken = (user) =>
  jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      adminLevel: user.adminLevel || undefined,
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
      twoFactorVerified: true,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('P66 Settings: Company, RICS & VAT Validation, Concurrency, Audit & RBAC', () => {
  const suffix = Date.now();
  let ownerUser;
  let staffUser;
  let ownerToken;
  let staffToken;
  let savedBackup = {};

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);
    ownerUser = await prisma.user.create({
      data: {
        name: 'P66 Owner',
        email: `p66-owner-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });
    staffUser = await prisma.user.create({
      data: {
        name: 'P66 Staff',
        email: `p66-staff-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        adminLevel: 'STAFF',
        status: 'ACTIVE',
      },
    });
    ownerToken = signToken(ownerUser);
    staffToken = signToken(staffUser);

    const existing = await prisma.systemSetting.findMany({
      where: { key: { in: ['rics_firm_number', 'vat_status', 'vat_number'] } },
    });
    savedBackup = Object.fromEntries(existing.map((r) => [r.key, r.value]));
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedBackup)) {
      await prisma.systemSetting.upsert({
        where: { key },
        update: { value },
        create: { key, value, category: 'COMPANY' },
      });
    }
    await prisma.auditLog.deleteMany({ where: { userId: { in: [ownerUser.id, staffUser.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerUser.id, staffUser.id] } } });
  });

  it('rejects unknown keys, invalid formats, and STAFF edits, while normalizing & auditing valid OWNER saves with optimistic concurrency', async () => {
    // 1. STAFF blocked
    const staffRes = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ rics_firm_number: '084920' });
    expect(staffRes.status).toBe(403);

    // 2. Unknown key rejected
    const unknownRes = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ totally_unknown_key: 'abc' });
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body?.message).toMatch(/Unknown setting key/i);

    // 3. Invalid RICS & VAT rejected
    const badRics = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ rics_firm_number: 'AB12' });
    expect(badRics.status).toBe(400);

    const badVat = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ vat_status: 'REGISTERED', vat_number: '12345' });
    expect(badVat.status).toBe(400);

    // 4. Fetch current updatedAt & save valid values (spaces in VAT normalized)
    await prisma.systemSetting.deleteMany({
      where: { key: { in: ['rics_firm_number', 'vat_number'] } },
    });

    const get1 = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(get1.status).toBe(200);
    const updatedAt1 = get1.body?.data?.updatedAt;
    expect(updatedAt1).toBeTruthy();

    const save1 = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        rics_firm_number: '084920',
        vat_status: 'REGISTERED',
        vat_number: 'gb 123 4567 89',
        expectedUpdatedAt: updatedAt1,
      });
    expect(save1.status).toBe(200);
    expect(save1.body?.data?.settings?.rics_firm_number).toBe('084920');
    expect(save1.body?.data?.settings?.vat_number).toBe('GB123456789');

    // 5. Stale expectedUpdatedAt triggers 409 Conflict
    const staleRes = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        rics_firm_number: '123456',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      });
    expect(staleRes.status).toBe(409);

    // 6. AuditLog contains old/new values
    const audit = await prisma.auditLog.findFirst({
      where: { userId: ownerUser.id, action: 'COMPANY_SETTINGS_UPDATED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).toBeTruthy();
    expect(audit.details).toContain('084920');
    expect(audit.details).toContain('GB123456789');

    // 7. Public endpoint reflects vatConfirmed: true immediately
    const pubRes = await request(app).get('/api/v1/public/company-settings');
    expect(pubRes.status).toBe(200);
    expect(pubRes.body?.data?.vatConfirmed).toBe(true);
    expect(pubRes.body?.data?.ricsFirmNumber).toBe('084920');
  });
});
