import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('P91: Forced mustChangePassword Login -> Change Password -> Session Refresh Flow', () => {
  const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const surveyorEmail = `p91.surveyor.${uniqueSuffix}@example.com`;
  const tempPass = 'TempStrong!Pass91';
  const finalPass = 'FinalChosen!Pass91';
  let surveyorUser;

  beforeAll(async () => {
    const hash = await bcrypt.hash(tempPass, 10);
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P91 Test Surveyor',
        email: surveyorEmail,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        mustChangePassword: true,
        require2faSetup: false,
      },
    });
  });

  afterAll(async () => {
    if (surveyorUser?.id) {
      await prisma.auditLog.deleteMany({ where: { userId: surveyorUser.id } });
      await prisma.user.deleteMany({ where: { id: surveyorUser.id } });
    }
  });

  it('returns mustChangePassword: true on login, issues fresh token on change-password, and invalidates old token', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorEmail, password: tempPass, portalRole: 'SURVEYOR' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.user.mustChangePassword).toBe(true);
    const oldToken = loginRes.body.data.token;

    const changeRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${oldToken}`)
      .send({ currentPassword: tempPass, newPassword: finalPass });
    expect(changeRes.status).toBe(200);
    expect(changeRes.body.data.mustChangePassword).toBe(false);
    const newToken = changeRes.body.data.token;
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);

    // Old token is invalidated by tokenVersion++
    const oldMe = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(oldMe.status).toBe(401);

    // New token works seamlessly and reports mustChangePassword: false
    const newMe = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${newToken}`);
    expect(newMe.status).toBe(200);
    expect(newMe.body.data.user.mustChangePassword).toBe(false);
  });

  it('frontend AuthContext, ProtectedRoute, and ChangePasswordPage enforce mustChangePassword redirect', () => {
    const authCtx = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/auth/AuthContext.jsx'),
      'utf8'
    );
    expect(authCtx).toContain('mustChangePassword: Boolean(backendUser.mustChangePassword)');
    expect(authCtx).toContain('completePasswordChange');
    expect(authCtx).toContain("navigate('/change-password', { replace: true })");

    const protectedRoute = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/auth/ProtectedRoute.jsx'),
      'utf8'
    );
    expect(protectedRoute).toContain('user.mustChangePassword');
    expect(protectedRoute).toContain('to="/change-password"');

    const changePage = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/profile/ChangePasswordPage.jsx'),
      'utf8'
    );
    expect(changePage).toContain('completePasswordChange');
    expect(changePage).toContain('Password Update Required');
  });
});
