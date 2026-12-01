import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function walkFiles(dir, exts) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (!exts || exts.some((e) => entry.name.endsWith(e))) {
      results.push(full);
    }
  }
  return results;
}

describe('P79: Admin 2FA Removed & Email+Password Security Preserved', () => {
  const stamp = Date.now();
  const password = 'StrongPassword!2026';
  const adminEmail = `p79-admin-${stamp}@njspropertygroup.com`;
  const surveyorEmail = `p79-surv-${stamp}@njspropertygroup.com`;
  const customerEmail = `p79-cust-${stamp}@example.com`;

  let adminUser;

  beforeAll(async () => {
    const hash = await bcrypt.hash(password, 10);
    adminUser = await prisma.user.create({
      data: {
        name: 'P79 Admin',
        email: adminEmail,
        password: hash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });
    await prisma.user.create({
      data: {
        name: 'P79 Surveyor',
        email: surveyorEmail,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    await prisma.user.create({
      data: {
        name: 'P79 Customer',
        email: customerEmail,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('allows admin without any 2FA data to log in with email + password and access /settings and /users-and-roles', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: adminEmail, password, portalRole: 'ADMIN' });

    expect(loginRes.status).toBe(200);
    const token = loginRes.body?.data?.token;
    expect(token).toBeTruthy();

    const settingsRes = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${token}`);
    expect(settingsRes.status).toBe(200);

    const usersRes = await request(app)
      .get('/api/v1/users-and-roles')
      .set('Authorization', `Bearer ${token}`);
    expect(usersRes.status).toBe(200);
  });

  it('keeps surveyor and customer email + password login working and ignores legacy claims on old tokens', async () => {
    const survRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorEmail, password, portalRole: 'SURVEYOR' });
    expect(survRes.status).toBe(200);
    expect(survRes.body?.data?.token).toBeTruthy();

    const custRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: customerEmail, password, portalRole: 'CUSTOMER' });
    expect(custRes.status).toBe(200);
    expect(custRes.body?.data?.token).toBeTruthy();

    // Token carrying a legacy claim still authenticates normally
    const legacyToken = jwt.sign(
      {
        id: adminUser.id,
        email: adminUser.email,
        role: 'ADMIN',
        tokenVersion: adminUser.tokenVersion,
        twoFactorVerified: false,
      },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${legacyToken}`);
    expect(meRes.status).toBe(200);
  });

  it('contains no 2FA/TOTP/otplib references in backend/src, frontend/src, or .env.example', () => {
    const forbiddenRx = /(two-factor|2fa|totp|otplib|TWO_FACTOR|ADMIN_2FA)/i;
    const files = [
      ...walkFiles(path.join(REPO_ROOT, 'backend/src'), ['.js']),
      ...walkFiles(path.join(REPO_ROOT, 'frontend/src'), ['.js', '.jsx']).filter(
        (f) => !f.endsWith('njsLogoBase64.js')
      ),
      path.join(REPO_ROOT, 'backend/.env.example'),
      path.join(REPO_ROOT, 'frontend/.env.example'),
    ];

    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Forbidden 2FA reference found in ${file}`).not.toMatch(forbiddenRx);
    }
  });
});
