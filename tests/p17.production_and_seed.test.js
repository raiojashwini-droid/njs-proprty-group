import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env, validateProductionEnv } from '../src/config/env.js';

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

describe('P17 Production Validation, Surveyor Defaults & mustChangePassword', () => {
  const suffix = Date.now();
  let surveyorUser;
  let surveyorToken;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TempPass1234!', 10);
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P17 New Surveyor',
        email: `p17-surv-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        mustChangePassword: true,
        surveyorProfile: {
          create: {},
        },
      },
      include: { surveyorProfile: true },
    });
    surveyorToken = signToken(surveyorUser);
  });

  afterAll(async () => {
    if (surveyorUser?.id) {
      await prisma.auditLog.deleteMany({ where: { userId: surveyorUser.id } });
      await prisma.user.deleteMany({ where: { id: surveyorUser.id } });
    }
  });

  it('rejects insecure production env configurations and accepts valid production config', () => {
    expect(() =>
      validateProductionEnv({
        NODE_ENV: 'production',
        JWT_SECRET: 'short',
        DATABASE_URL: 'mysql://root@localhost:3306/njs_db',
        CLIENT_URL: '*',
      })
    ).toThrow(/Production configuration validation failed/);

    const valid = validateProductionEnv({
      NODE_ENV: 'production',
      JWT_SECRET: 'a_very_strong_random_production_secret_key_with_32_plus_chars',
      DATABASE_URL: 'mysql://prod:pass@db.railway.internal:3306/railway',
      CLIENT_URL: 'https://njspropertygroup.com',
      EMAIL_PROVIDER: 'smtp',
      SMTP_HOST: 'smtp.office365.com',
      SMTP_USER: 'info@njspropertygroup.com',
      SMTP_PASS: 'app-password',
    });
    expect(valid.valid).toBe(true);
  });

  it('does not pre-fill SurveyorProfile accreditation, rating, or piiValidated', () => {
    expect(surveyorUser.surveyorProfile.accreditation).toBeNull();
    expect(surveyorUser.surveyorProfile.rating).toBeNull();
    expect(surveyorUser.surveyorProfile.piiValidated).toBe(false);
  });

  it('exposes mustChangePassword on /auth/me and clears it after changePassword', async () => {
    const meBefore = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.data.user.mustChangePassword).toBe(true);

    const changeRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${surveyorToken}`)
      .send({
        currentPassword: 'TempPass1234!',
        newPassword: 'NewStrongPass1234!',
      });
    expect(changeRes.status).toBe(200);

    const updated = await prisma.user.findUnique({ where: { id: surveyorUser.id } });
    expect(updated.mustChangePassword).toBe(false);
  });
});
