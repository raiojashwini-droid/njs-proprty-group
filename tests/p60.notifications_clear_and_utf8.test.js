import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { repairMojibakeString } from '../scripts/repair_mojibake.mjs';

const signToken = (user) =>
  jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('P60 Notifications Clear All + Undo, and UTF-8 Mojibake Fix', () => {
  const suffix = Date.now();
  let customerA;
  let customerB;
  let adminUser;
  let tokenA;
  let tokenB;
  let adminToken;
  let auditLogId;
  const createdNotifIds = [];

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    customerA = await prisma.user.create({
      data: {
        name: 'P60 Customer A',
        email: `p60-a-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    customerB = await prisma.user.create({
      data: {
        name: 'P60 Customer B',
        email: `p60-b-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    adminUser = await prisma.user.create({
      data: {
        name: 'P60 Admin',
        email: `p60-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });

    tokenA = signToken(customerA);
    tokenB = signToken(customerB);
    adminToken = signToken(adminUser);

    const n1 = await prisma.notification.create({
      data: {
        userId: customerA.id,
        role: 'CUSTOMER',
        type: 'booking',
        title: `P60 Survey Booking ${suffix}`,
        desc: 'Surveyor assigned for inspection.',
      },
    });
    const n2 = await prisma.notification.create({
      data: {
        userId: customerA.id,
        role: 'CUSTOMER',
        type: 'quote',
        title: `P60 Quote Issued ${suffix}`,
        desc: 'Your quote is ready.',
      },
    });
    const n3 = await prisma.notification.create({
      data: {
        userId: customerB.id,
        role: 'CUSTOMER',
        type: 'booking',
        title: `P60 Customer B Booking ${suffix}`,
        desc: 'Must remain untouched.',
      },
    });
    createdNotifIds.push(n1.id, n2.id, n3.id);

    const audit = await prisma.auditLog.create({
      data: {
        user: { connect: { id: customerA.id } },
        action: 'P60_TEST_AUDIT',
        details: `Must never be deleted by clear ${suffix}`,
      },
    });
    auditLogId = audit.id;
  });

  afterAll(async () => {
    if (createdNotifIds.length > 0) {
      await prisma.notification.deleteMany({ where: { id: { in: createdNotifIds } } });
    }
    await prisma.userPreference.deleteMany({
      where: { userId: { in: [customerA.id, customerB.id, adminUser.id] } },
    });
    if (auditLogId) {
      await prisma.auditLog.deleteMany({ where: { id: auditLogId } });
    }
    await prisma.user.deleteMany({
      where: { id: { in: [customerA.id, customerB.id, adminUser.id] } },
    });
  });

  it('category-scoped clear soft-dismisses only matching notifications of current user, leaves AuditLog & other users intact, and supports Undo restore', async () => {
    // 1. Clear only 'surveys' for customerA
    const clearSurveysRes = await request(app)
      .patch('/api/v1/notifications/clear')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ category: 'surveys' });

    expect(clearSurveysRes.status).toBe(200);
    expect(clearSurveysRes.body?.data?.clearedCount).toBeGreaterThanOrEqual(1);

    // 2. Reload customerA notifications: booking gone, quote still present
    const getARes = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${tokenA}`);

    expect(getARes.status).toBe(200);
    const titlesA = (getARes.body?.data?.notifications || []).map((n) => n.title);
    expect(titlesA).not.toContain(`P60 Survey Booking ${suffix}`);
    expect(titlesA).toContain(`P60 Quote Issued ${suffix}`);

    // 3. CustomerB still sees their booking notification
    const getBRes = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(getBRes.status).toBe(200);
    const titlesB = (getBRes.body?.data?.notifications || []).map((n) => n.title);
    expect(titlesB).toContain(`P60 Customer B Booking ${suffix}`);

    // 4. Undo restore brings back the cleared survey notification
    const restoreRes = await request(app)
      .post('/api/v1/notifications/restore')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        category: 'surveys',
        clearedIds: clearSurveysRes.body?.data?.clearedIds || [],
        previousClearedBefore: clearSurveysRes.body?.data?.previousClearedBefore || null,
      });

    expect(restoreRes.status).toBe(200);

    const getARestoredRes = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${tokenA}`);
    const titlesARestored = (getARestoredRes.body?.data?.notifications || []).map((n) => n.title);
    expect(titlesARestored).toContain(`P60 Survey Booking ${suffix}`);

    // 5. Clear 'all' for customerA
    const clearAllRes = await request(app)
      .patch('/api/v1/notifications/clear')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ category: 'all' });
    expect(clearAllRes.status).toBe(200);

    const getAAfterAll = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${tokenA}`);
    expect((getAAfterAll.body?.data?.notifications || []).length).toBe(0);

    // 6. AuditLog is untouched
    const auditRow = await prisma.auditLog.findUnique({ where: { id: auditLogId } });
    expect(auditRow).not.toBeNull();
  });

  it('stores and reads back UTF-8 em dash, pound sign, and apostrophes unchanged with utf-8 Content-Type', async () => {
    const title = `Site Inspection Concluded — £595 • John’s Survey ${suffix}`;
    const desc = `Report ready — fee £595.00, client's copy & surveyor’s notes.`;

    const createRes = await request(app)
      .post('/api/v1/notifications')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        userId: customerB.id,
        role: 'CUSTOMER',
        type: 'report',
        title,
        desc,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.headers['content-type']).toMatch(/charset=utf-8/i);
    const created = createRes.body?.data?.notification;
    expect(created?.id).toBeTruthy();
    createdNotifIds.push(created.id);

    const listRes = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${tokenB}`);

    expect(listRes.status).toBe(200);
    expect(listRes.headers['content-type']).toMatch(/charset=utf-8/i);
    const match = (listRes.body?.data?.notifications || []).find((n) => n.id === created.id);
    expect(match).toBeTruthy();
    expect(match.title).toBe(title);
    expect(match.desc).toBe(desc);
  });

  it('repairs mojibake strings accurately', () => {
    const garbled = 'Site Inspection Concluded â€” Â£595 â€¢ Johnâ€™s Survey';
    expect(repairMojibakeString(garbled)).toBe('Site Inspection Concluded — £595 • John’s Survey');
  });
});
