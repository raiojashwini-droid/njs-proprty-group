import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { londonLocalToUtc } from '../src/utils/londonTime.js';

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

describe('P21 Reschedule Requests, Cancellation, Reassignment & BACS Refunds', () => {
  const suffix = Date.now();
  let adminUser;
  let surveyorA;
  let surveyorB;
  let customerUser;
  let otherCustomer;
  let adminToken;
  let customerToken;
  let otherCustomerToken;
  let surveyorToken;
  let job;
  let invoice;
  let initialStart;
  let initialEnd;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP21Pass!99', 10);

    adminUser = await prisma.user.create({
      data: { name: 'P21 Admin', email: `p21-admin-${suffix}@test.local`, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });
    surveyorA = await prisma.user.create({
      data: {
        name: 'P21 Surveyor A',
        email: `p21-surva-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: { postcodesCovered: 'W5, SW1', piiValidated: true, available: true, maxLoad: 10 },
        },
      },
    });
    surveyorB = await prisma.user.create({
      data: {
        name: 'P21 Surveyor B',
        email: `p21-survb-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: { postcodesCovered: 'W5, SW1', piiValidated: true, available: true, maxLoad: 10 },
        },
      },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P21 Customer', email: `p21-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    otherCustomer = await prisma.user.create({
      data: { name: 'P21 Other', email: `p21-other-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);
    otherCustomerToken = signToken(otherCustomer);
    surveyorToken = signToken(surveyorA);

    initialStart = londonLocalToUtc('2027-02-10', '09:00');
    initialEnd = londonLocalToUtc('2027-02-10', '11:00');

    job = await prisma.job.create({
      data: {
        reference: `P21-JOB-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        surveyorId: surveyorA.id,
        propertyAddress: '21 Reschedule Road, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'BOOKED',
        inspectionDate: initialStart,
        inspectionTime: '09:00 - 11:00',
        appointments: {
          create: {
            surveyorId: surveyorA.id,
            start: initialStart,
            end: initialEnd,
            status: 'SCHEDULED',
          },
        },
        invoices: {
          create: {
            invoiceNumber: `P21-INV-${suffix}`,
            clientName: customerUser.name,
            clientEmail: customerUser.email,
            subtotal: 500,
            vatAmount: 100,
            total: 600,
            status: 'PAID',
          },
        },
      },
      include: { invoices: true },
    });
    invoice = job.invoices[0];
  });

  afterAll(async () => {
    if (job?.id) {
      await prisma.refund.deleteMany({ where: { jobId: job.id } });
      await prisma.document.deleteMany({ where: { jobId: job.id } });
      await prisma.bookingChangeRequest.deleteMany({ where: { jobId: job.id } });
      await prisma.appointment.deleteMany({ where: { jobId: job.id } });
      await prisma.auditLog.deleteMany({ where: { jobId: job.id } });
      await prisma.invoice.deleteMany({ where: { jobId: job.id } });
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    const uids = [adminUser?.id, surveyorA?.id, surveyorB?.id, customerUser?.id, otherCustomer?.id].filter(Boolean);
    if (uids.length) {
      await prisma.user.deleteMany({ where: { id: { in: uids } } });
    }
  });

  it('blocks unauthorized roles and customer ID-tampering', async () => {
    expect(
      (await request(app).get('/api/v1/booking-changes').set('Authorization', `Bearer ${customerToken}`)).status
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/booking-changes').set('Authorization', `Bearer ${surveyorToken}`)).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/customer/my-bookings/${job.id}/request-reschedule`)
          .set('Authorization', `Bearer ${otherCustomerToken}`)
          .send({ reason: 'Tamper attempt' })
      ).status
    ).toBe(404);
  });

  it('pending reschedule does not alter booking, reject keeps it, approve moves diary & reassign releases old slot', async () => {
    // 1. Customer submits reschedule request -> PENDING, appointment unchanged
    const req1 = await request(app)
      .post(`/api/v1/customer/my-bookings/${job.id}/request-reschedule`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ preferredDate: '2027-02-12', preferredTime: '13:00', reason: 'Need afternoon slot' });
    expect(req1.status).toBe(201);
    const req1Id = req1.body.data.changeRequest.id;

    const jobStillSame = await prisma.job.findUnique({ where: { id: job.id } });
    expect(jobStillSame.inspectionDate.toISOString()).toBe(initialStart.toISOString());

    // 2. Reject keeps booking unchanged
    const rejRes = await request(app)
      .post(`/api/v1/booking-changes/${req1Id}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ adminNotes: 'Surveyor unavailable that afternoon' });
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.data.changeRequest.status).toBe('REJECTED');

    const jobAfterReject = await prisma.job.findUnique({ where: { id: job.id } });
    expect(jobAfterReject.inspectionDate.toISOString()).toBe(initialStart.toISOString());

    // 3. New reschedule request -> Admin approves with new slot -> updates Appointment & Job
    const req2 = await request(app)
      .post(`/api/v1/customer/my-bookings/${job.id}/request-reschedule`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ preferredDate: '2027-02-15', preferredTime: '11:00', reason: 'Agent confirmed keys' });
    expect(req2.status).toBe(201);
    const req2Id = req2.body.data.changeRequest.id;

    const newStart = londonLocalToUtc('2027-02-15', '11:00').toISOString();
    const newEnd = londonLocalToUtc('2027-02-15', '13:00').toISOString();

    const appRes = await request(app)
      .post(`/api/v1/booking-changes/${req2Id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ surveyorId: surveyorA.id, start: newStart, end: newEnd });
    expect(appRes.status).toBe(200);
    expect(appRes.body.data.changeRequest.status).toBe('APPROVED');

    const jobAfterApprove = await prisma.job.findUnique({ where: { id: job.id } });
    expect(jobAfterApprove.inspectionDate.toISOString()).toBe(newStart);

    // 4. Admin reassigns to surveyorB -> surveyorA slot cancelled, surveyorB slot scheduled
    const reassignStart = londonLocalToUtc('2027-02-16', '09:00').toISOString();
    const reassignEnd = londonLocalToUtc('2027-02-16', '11:00').toISOString();
    const reassignRes = await request(app)
      .post(`/api/v1/booking-changes/jobs/${job.id}/reassign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ surveyorId: surveyorB.id, start: reassignStart, end: reassignEnd });
    expect(reassignRes.status).toBe(200);
    expect(reassignRes.body.data.surveyor.id).toBe(surveyorB.id);

    const activeAppts = await prisma.appointment.findMany({ where: { jobId: job.id, status: 'SCHEDULED' } });
    expect(activeAppts).toHaveLength(1);
    expect(activeAppts[0].surveyorId).toBe(surveyorB.id);
  });

  it('cancels job, frees slot, and processes partial then full BACS refund with Credit Note PDF', async () => {
    // 1. Cancel job
    const cancelRes = await request(app)
      .post(`/api/v1/booking-changes/jobs/${job.id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Property sale fell through' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.cancelled).toBe(true);

    const activeAppts = await prisma.appointment.findMany({ where: { jobId: job.id, status: 'SCHEDULED' } });
    expect(activeAppts).toHaveLength(0);

    // 2. Partial refund (£200 of £600) -> PARTIALLY_REFUNDED + downloadable CREDIT_NOTE PDF
    const ref1 = await request(app)
      .post(`/api/v1/booking-changes/jobs/${job.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        invoiceId: invoice.id,
        amount: 200,
        reason: 'Partial refund after admin fee',
        status: 'PAID',
        bankReference: 'BACS-REF-001',
      });
    expect(ref1.status).toBe(201);
    expect(ref1.body.data.invoiceStatus).toBe('PARTIALLY_REFUNDED');
    const cnDocId = ref1.body.data.creditNoteDocId;
    expect(cnDocId).toBeTruthy();

    const dlCn = await request(app)
      .get(`/api/v1/documents/${cnDocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(dlCn.status).toBe(200);
    expect(dlCn.headers['content-type']).toContain('application/pdf');

    // 3. Remaining refund (£400) -> REFUNDED
    const ref2 = await request(app)
      .post(`/api/v1/booking-changes/jobs/${job.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        invoiceId: invoice.id,
        amount: 400,
        reason: 'Full balance refunded',
        status: 'PAID',
        bankReference: 'BACS-REF-002',
      });
    expect(ref2.status).toBe(201);
    expect(ref2.body.data.invoiceStatus).toBe('REFUNDED');
  });
});
