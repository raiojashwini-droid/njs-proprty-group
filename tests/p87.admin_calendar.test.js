import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { londonLocalToUtc } from '../src/utils/londonTime.js';

describe('P87: Admin Scheduling Calendar, Drag/Drop Reschedule, TimeOff Blocking, Isolation & DST', () => {
  let adminToken;
  let srv1;
  let srv1Token;
  let srv2;
  let custToken;
  let job1;
  let job2;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p87-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P87 Admin',
        email: 'p87-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    adminToken = (
      await request(app).post('/api/v1/auth/login').send({ email: admin.email, password: 'TestPass123!' })
    ).body.data.token;

    srv1 = await prisma.user.upsert({
      where: { email: 'p87-srv1@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: {
        name: 'P87 Surveyor One',
        email: 'p87-srv1@test.local',
        password: pwdHash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    await prisma.surveyorProfile.upsert({
      where: { userId: srv1.id },
      update: { available: true, piiValidated: true, postcodesCovered: 'W5,ALL', maxLoad: 20 },
      create: { userId: srv1.id, available: true, piiValidated: true, postcodesCovered: 'W5,ALL', maxLoad: 20 },
    });
    srv1Token = (
      await request(app).post('/api/v1/auth/login').send({ email: srv1.email, password: 'TestPass123!' })
    ).body.data.token;

    srv2 = await prisma.user.upsert({
      where: { email: 'p87-srv2@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: {
        name: 'P87 Surveyor Two',
        email: 'p87-srv2@test.local',
        password: pwdHash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    await prisma.surveyorProfile.upsert({
      where: { userId: srv2.id },
      update: { available: true, piiValidated: true, postcodesCovered: 'W5,ALL', maxLoad: 20 },
      create: { userId: srv2.id, available: true, piiValidated: true, postcodesCovered: 'W5,ALL', maxLoad: 20 },
    });

    const cust = await prisma.user.upsert({
      where: { email: 'p87-cust@test.local' },
      update: { password: pwdHash, role: 'CUSTOMER', status: 'ACTIVE' },
      create: {
        name: 'P87 Customer',
        email: 'p87-cust@test.local',
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    custToken = (
      await request(app).post('/api/v1/auth/login').send({ email: cust.email, password: 'TestPass123!' })
    ).body.data.token;

    // Seed Monday-Friday 09:00-17:00 availability for srv1
    for (const wd of [1, 2, 3, 4, 5]) {
      await prisma.availability.upsert({
        where: {
          surveyorId_weekday_startTime_endTime: {
            surveyorId: srv1.id,
            weekday: wd,
            startTime: '09:00',
            endTime: '17:00',
          },
        },
        update: { active: true },
        create: { surveyorId: srv1.id, weekday: wd, startTime: '09:00', endTime: '17:00', active: true },
      });
    }

    const ts = Date.now();
    job1 = await prisma.job.create({
      data: {
        reference: `JOB-P87-1-${ts}`,
        clientName: 'P87 Customer',
        clientEmail: cust.email,
        clientId: cust.id,
        propertyAddress: '87 Calendar St',
        postcode: 'W5 1AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'PAID',
      },
    });

    job2 = await prisma.job.create({
      data: {
        reference: `JOB-P87-2-${ts}`,
        clientName: 'P87 Customer 2',
        clientEmail: cust.email,
        clientId: cust.id,
        propertyAddress: '88 Calendar St',
        postcode: 'W5 2BB',
        serviceType: 'RICS Level 3 Building Survey',
        stage: 'PAID',
      },
    });
  });

  it('shows booked jobs, unscheduled queue, and blocks booking/rescheduling on TimeOff or conflicting slots', async () => {
    // Use a future Wednesday (2026-12-16)
    const testDate = '2026-12-16';
    const slot1Start = londonLocalToUtc(testDate, '09:00').toISOString();
    const slot1End = londonLocalToUtc(testDate, '11:00').toISOString();
    const slot2Start = londonLocalToUtc(testDate, '14:00').toISOString();
    const slot2End = londonLocalToUtc(testDate, '16:00').toISOString();

    // Clean prior test appointments/timeOffs on that date for srv1
    await prisma.appointment.deleteMany({
      where: { surveyorId: srv1.id, start: { gte: londonLocalToUtc(testDate, '00:00') } },
    });
    await prisma.timeOff.deleteMany({
      where: { surveyorId: srv1.id, from: { gte: londonLocalToUtc(testDate, '00:00') } },
    });

    // 1. Admin books job1 at 09:00-11:00
    const book1 = await request(app)
      .post('/api/v1/availability/book')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jobId: job1.id, surveyorId: srv1.id, start: slot1Start, end: slot1End });
    expect(book1.status).toBe(201);
    const appt1Id = book1.body.data.appointment.id;

    // 2. Diary shows booked job1 + unscheduled job2 + availabilities
    const diaryRes = await request(app)
      .get(`/api/v1/availability/diary?from=${testDate}&to=${testDate}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(diaryRes.status).toBe(200);
    expect(diaryRes.body.data.appointments.some((a) => a.id === appt1Id && a.job.reference === job1.reference)).toBe(true);
    expect(diaryRes.body.data.unscheduledJobs.some((j) => j.id === job2.id)).toBe(true);
    expect(diaryRes.body.data.availabilities.some((av) => av.surveyorId === srv1.id)).toBe(true);

    // 3. Admin adds TimeOff on 2026-12-17 (Thursday) -> prevents customer slot & blocks booking
    const offDate = '2026-12-17';
    const timeOffRes = await request(app)
      .post('/api/v1/availability/time-off')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        surveyorId: srv1.id,
        from: londonLocalToUtc(offDate, '00:00').toISOString(),
        to: londonLocalToUtc(offDate, '23:59').toISOString(),
        reason: 'Annual Leave',
      });
    expect(timeOffRes.status).toBe(201);

    // Customer slots on offDate must exclude srv1
    const slotsRes = await request(app)
      .get(`/api/v1/availability/slots?postcode=W5+2BB&from=${offDate}&to=${offDate}`)
      .set('Authorization', `Bearer ${custToken}`);
    expect(slotsRes.status).toBe(200);
    expect(slotsRes.body.data.slots.some((s) => s.surveyorId === srv1.id)).toBe(false);

    // Booking job2 on srv1's TimeOff day is rejected (409)
    const offBookRes = await request(app)
      .post('/api/v1/availability/book')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        jobId: job2.id,
        surveyorId: srv1.id,
        start: londonLocalToUtc(offDate, '10:00').toISOString(),
        end: londonLocalToUtc(offDate, '12:00').toISOString(),
      });
    expect(offBookRes.status).toBe(409);

    // 4. Book job2 at 14:00-16:00 on testDate, then try rescheduling appt1 into 14:00-16:00 -> rejected (409)
    const book2 = await request(app)
      .post('/api/v1/availability/book')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jobId: job2.id, surveyorId: srv1.id, start: slot2Start, end: slot2End });
    expect(book2.status).toBe(201);

    const conflictResched = await request(app)
      .patch(`/api/v1/availability/appointments/${appt1Id}/reschedule`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ start: slot2Start, end: slot2End, surveyorId: srv1.id });
    expect(conflictResched.status).toBe(409);

    // Reschedule appt1 to srv2 at slot2Start -> succeeds
    const okResched = await request(app)
      .patch(`/api/v1/availability/appointments/${appt1Id}/reschedule`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ start: slot2Start, end: slot2End, surveyorId: srv2.id });
    expect(okResched.status).toBe(200);
  });

  it('enforces surveyor permissions & isolation and handles Europe/London BST vs GMT DST boundaries', async () => {
    // Surveyor cannot access admin diary
    const forbiddenDiary = await request(app)
      .get('/api/v1/availability/diary?from=2026-12-16&to=2026-12-20')
      .set('Authorization', `Bearer ${srv1Token}`);
    expect(forbiddenDiary.status).toBe(403);

    // Surveyor 1 jobs endpoint never returns Surveyor 2's jobs
    const srv1Jobs = await request(app)
      .get('/api/v1/surveyor/jobs')
      .set('Authorization', `Bearer ${srv1Token}`);
    expect(srv1Jobs.status).toBe(200);
    const returnedJobs = srv1Jobs.body.data?.jobs || [];
    expect(returnedJobs.every((j) => j.surveyorId === srv1.id)).toBe(true);

    // Europe/London DST boundary: July (BST = UTC+1) vs December (GMT = UTC+0)
    const bstUtc = londonLocalToUtc('2026-07-15', '09:00');
    const gmtUtc = londonLocalToUtc('2026-12-16', '09:00');
    expect(bstUtc.toISOString()).toBe('2026-07-15T08:00:00.000Z');
    expect(gmtUtc.toISOString()).toBe('2026-12-16T09:00:00.000Z');
  });
});
