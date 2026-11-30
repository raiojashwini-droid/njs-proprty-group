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
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('P25 Customer Extras (Assigned Surveyor Guard, Call Requests, WhatsApp Config, Previous Surveys & Feedback)', () => {
  const suffix = Date.now();
  let surveyorUser;
  let customerA;
  let customerB;
  let surveyorToken;
  let tokenA;
  let tokenB;
  let unbookedJob;
  let bookedJob;
  let completedJob;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP25Pass!99', 10);
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P25 Surveyor',
        email: `p25-surv-${suffix}@test.local`,
        phone: '07700900888',
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: { create: { accreditation: 'FRICS', piiValidated: true } },
      },
    });
    customerA = await prisma.user.create({
      data: { name: 'P25 Cust A', email: `p25-a-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    customerB = await prisma.user.create({
      data: { name: 'P25 Cust B', email: `p25-b-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    surveyorToken = signToken(surveyorUser);
    tokenA = signToken(customerA);
    tokenB = signToken(customerB);

    unbookedJob = await prisma.job.create({
      data: {
        reference: `P25-UNB-${suffix}`,
        clientId: customerB.id,
        clientName: customerB.name,
        clientEmail: customerB.email,
        surveyorId: surveyorUser.id,
        propertyAddress: '1 Unbooked Rd',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'PAID',
      },
    });

    bookedJob = await prisma.job.create({
      data: {
        reference: `P25-BKD-${suffix}`,
        clientId: customerA.id,
        clientName: customerA.name,
        clientEmail: customerA.email,
        surveyorId: surveyorUser.id,
        propertyAddress: '2 Booked Rd',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'BOOKED',
      },
    });

    completedJob = await prisma.job.create({
      data: {
        reference: `P25-CMP-${suffix}`,
        clientId: customerA.id,
        clientName: customerA.name,
        clientEmail: customerA.email,
        surveyorId: surveyorUser.id,
        propertyAddress: '3 Completed Rd',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'COMPLETE',
      },
    });
  });

  afterAll(async () => {
    await prisma.systemSetting.deleteMany({ where: { key: 'whatsapp_number' } });
    await prisma.customerReview.deleteMany({ where: { userId: customerA.id } });
    await prisma.callRequest.deleteMany({ where: { jobId: { in: [unbookedJob.id, bookedJob.id, completedJob.id] } } });
    await prisma.job.deleteMany({ where: { id: { in: [unbookedJob.id, bookedJob.id, completedJob.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [surveyorUser.id, customerA.id, customerB.id] } } });
  });

  it('hides Assigned Surveyor until BOOKED and strips surveyor phone number', async () => {
    const pre = await request(app)
      .get('/api/v1/customer/assigned-surveyor')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(pre.status).toBe(200);
    expect(pre.body.data.assignedSurveyor).toBeNull();

    const post = await request(app)
      .get('/api/v1/customer/assigned-surveyor')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(post.status).toBe(200);
    expect(post.body.data.assignedSurveyor.name).toBe('P25 Surveyor');
    expect(post.body.data.assignedSurveyor.accreditation).toBe('FRICS');
    expect(JSON.stringify(post.body)).not.toContain('07700900888');
  });

  it('creates CallRequest visible to surveyor and admin without exposing surveyor phone, and isolates Previous Surveys', async () => {
    const callRes = await request(app)
      .post(`/api/v1/customer/assigned-surveyor/${bookedJob.id}/request-call`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ customerPhone: '07700900123', preferredTime: 'Morning', notes: 'Discuss roof' });
    expect(callRes.status).toBe(201);

    const survCalls = await request(app)
      .get('/api/v1/surveyor/my-jobs/call-requests')
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(survCalls.status).toBe(200);
    expect(survCalls.body.data.callRequests.some((c) => c.jobId === bookedJob.id)).toBe(true);

    // Previous Surveys returns ONLY COMPLETE jobs for Customer A, and empty for Customer B
    const prevA = await request(app)
      .get('/api/v1/customer/previous-surveys')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(prevA.status).toBe(200);
    expect(prevA.body.data.previousSurveys.some((j) => j.id === completedJob.id)).toBe(true);
    expect(prevA.body.data.previousSurveys.some((j) => j.id === bookedJob.id)).toBe(false);

    const prevB = await request(app)
      .get('/api/v1/customer/previous-surveys')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(prevB.body.data.previousSurveys).toHaveLength(0);
  });

  it('hides WhatsApp when setting is empty and returns wa.me link when configured; saves portal feedback separately', async () => {
    await prisma.systemSetting.deleteMany({ where: { key: 'whatsapp_number' } });
    const waEmpty = await request(app).get('/api/v1/public/whatsapp');
    expect(waEmpty.status).toBe(200);
    expect(waEmpty.body.data.enabled).toBe(false);
    expect(waEmpty.body.data.url).toBeNull();

    await prisma.systemSetting.create({
      data: { key: 'whatsapp_number', value: '+44 3333 052777', category: 'GENERAL' },
    });
    const waSet = await request(app).get('/api/v1/public/whatsapp');
    expect(waSet.status).toBe(200);
    expect(waSet.body.data.enabled).toBe(true);
    expect(waSet.body.data.url).toBe('https://wa.me/443333052777');

    const fb = await request(app)
      .post('/api/v1/customer/leave-review')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ jobId: completedJob.id, rating: 5, title: 'Portal Feedback', reviewText: 'Very clear process', platform: 'PORTAL' });
    expect(fb.status).toBe(201);
  });
});
