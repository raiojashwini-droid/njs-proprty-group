import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

describe('P82: Surveyor Booked Job Visibility (surveyorId in Surveyor DTO)', () => {
  const suffix = Date.now();
  let surveyorUser;
  let surveyorToken;
  let job;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass123!', 10);
    surveyorUser = await prisma.user.create({
      data: {
        name: `P82 Surveyor ${suffix}`,
        email: `p82-surv-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    surveyorToken = jwt.sign(
      { id: surveyorUser.id, email: surveyorUser.email, role: 'SURVEYOR', tokenVersion: 0 },
      env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    job = await prisma.job.create({
      data: {
        reference: `JOB-P82-${suffix}`,
        clientName: 'P82 Client',
        clientEmail: `p82-cust-${suffix}@test.local`,
        propertyAddress: '82 Test Road, London',
        postcode: 'W5 1AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'BOOKED',
        surveyorId: surveyorUser.id,
        inspectionDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
        inspectionTime: '10:00 - 12:00',
      },
    });
  });

  afterAll(async () => {
    if (job?.id) await prisma.job.deleteMany({ where: { id: job.id } });
    if (surveyorUser?.id) await prisma.user.deleteMany({ where: { id: surveyorUser.id } });
  });

  it('includes surveyorId in both /survey-jobs and /surveyor/my-jobs for BOOKED jobs', async () => {
    const res1 = await request(app)
      .get('/api/v1/survey-jobs')
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(res1.status).toBe(200);
    const found1 = (res1.body.data?.jobs || []).find((j) => j.id === job.id);
    expect(found1).toBeTruthy();
    expect(found1.stage).toBe('BOOKED');
    expect(found1.surveyorId).toBe(surveyorUser.id);

    const res2 = await request(app)
      .get('/api/v1/surveyor/my-jobs')
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(res2.status).toBe(200);
    const found2 = (res2.body.data?.jobs || []).find((j) => j.id === job.id);
    expect(found2).toBeTruthy();
    expect(found2.stage).toBe('BOOKED');
    expect(found2.surveyorId).toBe(surveyorUser.id);
  });
});
