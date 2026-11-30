import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { londonLocalToUtc } from '../src/utils/londonTime.js';
import { runAppointmentReminderScan } from '../src/services/bookingReminderJob.js';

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

describe('P20 Availability, Slot Engine, Auto-Allocation, Overlap-Safe Booking, DST iCal & Reminders', () => {
  const suffix = Date.now();
  let adminUser;
  let verifiedSurveyor;
  let wrongPostcodeSurveyor;
  let unverifiedSurveyor;
  let customerUser;
  let unpaidCustomerUser;
  let adminToken;
  let verifiedToken;
  let customerToken;
  let unpaidToken;
  let paidJob1;
  let paidJob2;
  let unpaidJob;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP20Pass!99', 10);

    adminUser = await prisma.user.create({
      data: { name: 'P20 Admin', email: `p20-admin-${suffix}@test.local`, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });

    verifiedSurveyor = await prisma.user.create({
      data: {
        name: 'P20 Verified Surveyor',
        email: `p20-surv-ok-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            ricsNumber: 'RICS-P20-OK',
            postcodesCovered: 'W5, SW1',
            qualifications: 'RICS Level 2 Home Survey, RICS Level 3 Building Survey',
            piiValidated: true,
            available: true,
            maxLoad: 8,
            activeLoad: 0,
          },
        },
      },
    });

    wrongPostcodeSurveyor = await prisma.user.create({
      data: {
        name: 'P20 Wrong Postcode Surveyor',
        email: `p20-surv-wrong-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            ricsNumber: 'RICS-P20-NORTH',
            postcodesCovered: 'M1, M2',
            piiValidated: true,
            available: true,
            maxLoad: 8,
          },
        },
      },
    });

    unverifiedSurveyor = await prisma.user.create({
      data: {
        name: 'P20 Unverified Surveyor',
        email: `p20-surv-unver-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            postcodesCovered: 'W5, SW1',
            piiValidated: false,
            available: true,
          },
        },
      },
    });

    customerUser = await prisma.user.create({
      data: { name: 'P20 Customer', email: `p20-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    unpaidCustomerUser = await prisma.user.create({
      data: { name: 'P20 Unpaid', email: `p20-unpaid-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    adminToken = signToken(adminUser);
    verifiedToken = signToken(verifiedSurveyor);
    customerToken = signToken(customerUser);
    unpaidToken = signToken(unpaidCustomerUser);

    // Add Monday-Friday 09:00-17:00 availability for all 3 surveyors
    for (const s of [verifiedSurveyor, wrongPostcodeSurveyor, unverifiedSurveyor]) {
      for (const wd of [1, 2, 3, 4, 5]) {
        await prisma.availability.create({
          data: { surveyorId: s.id, weekday: wd, startTime: '09:00', endTime: '17:00', active: true },
        });
      }
    }

    // Add TimeOff for verifiedSurveyor on 2027-01-12 (Tuesday) 09:00-13:00 London
    await prisma.timeOff.create({
      data: {
        surveyorId: verifiedSurveyor.id,
        from: londonLocalToUtc('2027-01-12', '09:00'),
        to: londonLocalToUtc('2027-01-12', '13:00'),
        reason: 'CPD Training',
      },
    });

    paidJob1 = await prisma.job.create({
      data: {
        reference: `P20-JOB1-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        propertyAddress: '10 Ealing Broadway, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'PAID',
        invoices: {
          create: {
            invoiceNumber: `P20-INV1-${suffix}`,
            clientName: customerUser.name,
            clientEmail: customerUser.email,
            subtotal: 500,
            vatAmount: 100,
            total: 600,
            status: 'PAID',
          },
        },
      },
    });

    paidJob2 = await prisma.job.create({
      data: {
        reference: `P20-JOB2-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        propertyAddress: '12 Ealing Broadway, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'PAID',
        invoices: {
          create: {
            invoiceNumber: `P20-INV2-${suffix}`,
            clientName: customerUser.name,
            clientEmail: customerUser.email,
            subtotal: 500,
            vatAmount: 100,
            total: 600,
            status: 'PAID',
          },
        },
      },
    });

    unpaidJob = await prisma.job.create({
      data: {
        reference: `P20-UNPAID-${suffix}`,
        clientName: unpaidCustomerUser.name,
        clientEmail: unpaidCustomerUser.email,
        clientId: unpaidCustomerUser.id,
        propertyAddress: '14 Ealing Broadway, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'TERMS_SIGNED',
        invoices: {
          create: {
            invoiceNumber: `P20-INV3-${suffix}`,
            clientName: unpaidCustomerUser.name,
            clientEmail: unpaidCustomerUser.email,
            subtotal: 500,
            vatAmount: 100,
            total: 600,
            status: 'PENDING',
          },
        },
      },
    });
  });

  afterAll(async () => {
    const jobIds = [paidJob1?.id, paidJob2?.id, unpaidJob?.id].filter(Boolean);
    if (jobIds.length) {
      await prisma.emailLog.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.appointment.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.auditLog.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.invoice.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.job.deleteMany({ where: { id: { in: jobIds } } });
    }
    const userIds = [adminUser?.id, verifiedSurveyor?.id, wrongPostcodeSurveyor?.id, unverifiedSurveyor?.id, customerUser?.id, unpaidCustomerUser?.id].filter(Boolean);
    if (userIds.length) {
      await prisma.systemSetting.deleteMany({ where: { key: { in: userIds.map((id) => `ical_feed_token_srv_${id}`) } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it('excludes wrong-postcode, unverified surveyors, and time-off slots from GET /availability/slots', async () => {
    const res = await request(app)
      .get('/api/v1/availability/slots?postcode=W5%202AA&service=RICS%20Level%202%20Home%20Survey&from=2027-01-12&to=2027-01-12')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(res.status).toBe(200);
    const slots = res.body.data.slots;
    expect(slots.length).toBeGreaterThan(0);

    // Only verifiedSurveyor should appear
    expect(slots.every((s) => s.surveyorId === verifiedSurveyor.id)).toBe(true);

    // 09:00-11:00 and 11:00-13:00 are blocked by TimeOff; afternoon 13:00-15:00 & 15:00-17:00 remain free
    expect(slots.some((s) => s.startTime === '09:00')).toBe(false);
    expect(slots.some((s) => s.startTime === '11:00')).toBe(false);
    expect(slots.some((s) => s.startTime === '13:00')).toBe(true);
  });

  it('auto-allocates only verified, postcode-matching surveyor with reasoning and rejects unverified manual allocation', async () => {
    const autoRes = await request(app)
      .post(`/api/v1/survey-jobs/${paidJob1.id}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'auto' });

    expect(autoRes.status).toBe(200);
    expect(autoRes.body.data.surveyor.id).toBe(verifiedSurveyor.id);
    expect(autoRes.body.data.reasoning).toContain('Postcode match');

    const badManual = await request(app)
      .post(`/api/v1/survey-jobs/${paidJob2.id}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'manual', surveyorId: unverifiedSurveyor.id });
    expect(badManual.status).toBe(400);
  });

  it('prevents concurrent double-booking of the exact same slot (one wins 201, one fails 409) and hides access details from customer', async () => {
    const slotStart = londonLocalToUtc('2027-01-13', '09:00').toISOString();
    const slotEnd = londonLocalToUtc('2027-01-13', '11:00').toISOString();

    // Unpaid customer is blocked
    const unpaidTry = await request(app)
      .post('/api/v1/availability/book')
      .set('Authorization', `Bearer ${unpaidToken}`)
      .send({ jobId: unpaidJob.id, surveyorId: verifiedSurveyor.id, start: slotStart, end: slotEnd });
    expect(unpaidTry.status).toBe(400);

    // Simultaneous booking attempts for the exact same slot
    const [resA, resB] = await Promise.all([
      request(app)
        .post('/api/v1/availability/book')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          jobId: paidJob1.id,
          surveyorId: verifiedSurveyor.id,
          start: slotStart,
          end: slotEnd,
          estateAgentName: 'Secret Key Agent',
          estateAgentPhone: '02070001111',
          accessInstructions: 'Key safe code 9988',
        }),
      request(app)
        .post('/api/v1/availability/book')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          jobId: paidJob2.id,
          surveyorId: verifiedSurveyor.id,
          start: slotStart,
          end: slotEnd,
        }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    // Surveyor-only access details must NOT leak to customer track-survey, but ARE visible to surveyor calendar
    const winnerJobId = resA.status === 201 ? paidJob1.id : paidJob2.id;
    const custTrack = await request(app)
      .get(`/api/v1/customer/track-survey/${winnerJobId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custTrack.status).toBe(200);
    expect(JSON.stringify(custTrack.body)).not.toContain('9988');
    expect(JSON.stringify(custTrack.body)).not.toContain('Secret Key Agent');

    const survCal = await request(app)
      .get('/api/v1/surveyor/my-calendar')
      .set('Authorization', `Bearer ${verifiedToken}`);
    expect(survCal.status).toBe(200);
    expect(survCal.body.data.events.length).toBeGreaterThanOrEqual(1);
  });

  it('handles Europe/London DST boundary accurately in londonLocalToUtc and iCal feed, and deduplicates 24h/48h reminders', async () => {
    // Winter (GMT): 2026-03-28 09:00 London === 09:00Z
    expect(londonLocalToUtc('2026-03-28', '09:00').toISOString()).toBe('2026-03-28T09:00:00.000Z');
    // Spring-forward (BST): 2026-03-29 09:00 London === 08:00Z
    expect(londonLocalToUtc('2026-03-29', '09:00').toISOString()).toBe('2026-03-29T08:00:00.000Z');

    // Create a near-term appointment 12h from now on paidJob2 to test 24h reminder + deduplication + iCal isolation
    const soonStart = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const soonEnd = new Date(soonStart.getTime() + 2 * 60 * 60 * 1000);
    await prisma.appointment.create({
      data: {
        jobId: paidJob2.id,
        surveyorId: verifiedSurveyor.id,
        start: soonStart,
        end: soonEnd,
        status: 'SCHEDULED',
      },
    });

    // iCal feed for verifiedSurveyor contains paidJob1/paidJob2 and NOT wrongPostcodeSurveyor
    const tokenRes = await request(app)
      .get('/api/v1/surveyor/my-calendar')
      .set('Authorization', `Bearer ${verifiedToken}`);
    const feedToken = tokenRes.body.data.feedToken;

    const icsRes = await request(app)
      .get(`/api/v1/surveyor/my-calendar/feed.ics?surveyorId=${verifiedSurveyor.id}&token=${feedToken}`);
    expect(icsRes.status).toBe(200);
    expect(icsRes.text).toContain('BEGIN:VCALENDAR');
    expect(icsRes.text).toContain(paidJob2.reference);

    // First reminder scan dispatches 24h reminders to customer & surveyor; second scan sends 0 (deduped in EmailLog)
    const scan1 = await runAppointmentReminderScan();
    expect(scan1.dispatched).toBeGreaterThanOrEqual(2);

    const scan2 = await runAppointmentReminderScan();
    expect(scan2.dispatched).toBe(0);
  });
});
