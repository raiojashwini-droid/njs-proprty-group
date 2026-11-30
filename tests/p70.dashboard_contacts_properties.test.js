import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

describe('P70: Dashboard Contacts & Properties tile counts match Contact & Property tables', () => {
  let adminUser;
  let adminToken;

  beforeAll(async () => {
    adminUser = await prisma.user.create({
      data: {
        name: 'P70 Admin',
        email: `p70-admin-${Date.now()}@example.com`,
        password: 'hash',
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });
    adminToken = jwt.sign(
      { id: adminUser.id, email: adminUser.email, role: 'ADMIN', adminLevel: 'OWNER', name: adminUser.name, tokenVersion: 0, twoFactorVerified: true },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: adminUser.id } });
  });

  it('returns exact prisma.contact.count() and prisma.property.count() in /dashboard/summary tiles', async () => {
    const [expectedContacts, expectedProperties] = await Promise.all([
      prisma.contact.count(),
      prisma.property.count(),
    ]);

    const res = await request(app)
      .get('/api/v1/dashboard/summary')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const tiles = res.body.data.tiles;
    const contactsTile = tiles.find((t) => t.id === 'contacts');
    const propertiesTile = tiles.find((t) => t.id === 'properties');
    expect(contactsTile.count).toBe(expectedContacts);
    expect(propertiesTile.count).toBe(expectedProperties);
  });
});
