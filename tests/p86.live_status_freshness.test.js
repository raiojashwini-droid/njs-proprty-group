import { describe, it, expect, beforeAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { REQUIRED_CONFIRMATIONS } from '../src/services/termsContractPackService.js';

describe('P86: Live Status Updates Independent of Notifications (Terms, Payment, Booking & Cache Invalidation)', () => {
  let adminToken;
  let surveyorUser;
  let surveyorToken;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p86-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P86 Admin',
        email: 'p86-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'TestPass123!' });
    adminToken = adminLogin.body.data.token;

    surveyorUser = await prisma.user.upsert({
      where: { email: 'p86-surveyor@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: {
        name: 'P86 Surveyor',
        email: 'p86-surveyor@test.local',
        password: pwdHash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    const srvLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: surveyorUser.email, password: 'TestPass123!' });
    surveyorToken = srvLogin.body.data.token;
  });

  async function seedInstruction(suffix) {
    const email = `p86-cust-${suffix}@example.com`;
    const pwdHash = await bcrypt.hash('CustomerPass123!', 10);
    const cust = await prisma.user.create({
      data: {
        name: 'P86 Customer',
        email,
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    const custLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'CustomerPass123!' });
    const custToken = custLogin.body.data.token;

    const job = await prisma.job.create({
      data: {
        reference: `JOB-P86-${suffix}`,
        clientName: 'P86 Customer',
        clientEmail: email,
        clientId: cust.id,
        propertyAddress: '86 Live Update Ave, London',
        postcode: 'W5 9AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'QUOTE_ACCEPTED',
      },
    });

    const term = await prisma.term.create({
      data: {
        reference: `TRM-P86-${suffix}`,
        jobId: job.id,
        clientName: 'P86 Customer',
        clientEmail: email,
        documentTitle: 'RICS Level 2 Home Survey — Terms of Engagement',
        content: '1. Scope\nInspection of 86 Live Update Ave.',
        signed: false,
      },
    });

    const invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `INV-P86-${suffix}`,
        jobId: job.id,
        clientName: 'P86 Customer',
        clientEmail: email,
        subtotal: 500,
        vatAmount: 100,
        total: 600,
        status: 'PENDING',
      },
    });

    return { cust, custToken, job, term, invoice };
  }

  it('(a, b, c, e) updates Terms Signed, Paid, and Booked immediately across Customer, Admin, and Surveyor with all notifications unread', async () => {
    const { custToken, job, term, invoice } = await seedInstruction(Date.now());

    // (a) Customer signs terms — never open notifications
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${term.id}/sign`)
      .set('Authorization', `Bearer ${custToken}`)
      .send({
        signatureData: 'P86 Customer',
        agreedToTerms: true,
        confirmations: REQUIRED_CONFIRMATIONS,
      });
    expect(signRes.status).toBe(200);

    // Admin Job File & Customer Tracker immediately show TERMS_SIGNED without reading any notification
    const adminFileAfterSign = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/file`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminFileAfterSign.status).toBe(200);
    expect(adminFileAfterSign.body.data.job.stage).toBe('TERMS_SIGNED');

    const custTrackerAfterSign = await request(app)
      .get('/api/v1/customer/track-survey')
      .set('Authorization', `Bearer ${custToken}`);
    expect(custTrackerAfterSign.status).toBe(200);
    expect(custTrackerAfterSign.body.data.currentStage).toBe('TERMS_SIGNED');

    // (b) Admin verifies BACS payment — never open notifications
    const payRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoice.id}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountPaid: 600, bacsReference: `BACS-P86-${job.id}` });
    expect(payRes.status).toBe(200);

    const custDashAfterPay = await request(app)
      .get('/api/v1/customer/dashboard')
      .set('Authorization', `Bearer ${custToken}`);
    expect(custDashAfterPay.status).toBe(200);
    expect(custDashAfterPay.body.data.activeJob.stage).toBe('PAID');

    // (c) Admin assigns surveyor & books inspection — never open notifications
    const nextMonth = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
    const bookRes = await request(app)
      .patch(`/api/v1/survey-jobs/${job.id}/assign-surveyor`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        surveyorId: surveyorUser.id,
        inspectionDate: nextMonth,
        inspectionTime: '10:00 - 12:00',
        confirmCoolingOffOverride: true,
      });
    expect(bookRes.status).toBe(200);

    // Customer, Admin, and Surveyor all see BOOKED immediately
    const custTrackerAfterBook = await request(app)
      .get('/api/v1/customer/track-survey')
      .set('Authorization', `Bearer ${custToken}`);
    expect(custTrackerAfterBook.body.data.currentStage).toBe('BOOKED');

    const adminFileAfterBook = await request(app)
      .get(`/api/v1/survey-jobs/${job.id}/file`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminFileAfterBook.body.data.job.stage).toBe('BOOKED');

    const srvJobsRes = await request(app)
      .get('/api/v1/surveyor/jobs')
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(srvJobsRes.status).toBe(200);
    const srvJobs = srvJobsRes.body.data?.jobs || [];
    expect(srvJobs.some((j) => j.id === job.id && j.stage === 'BOOKED')).toBe(true);

    // (e) Opening/reading a notification changes ONLY notification.read, nothing about job stage
    const unreadNotif = await prisma.notification.findFirst({
      where: { role: 'ADMIN', read: false },
      orderBy: { id: 'desc' },
    });
    if (unreadNotif) {
      const readRes = await request(app)
        .patch(`/api/v1/notifications/${unreadNotif.id}/read`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(readRes.status).toBe(200);
      expect(readRes.body.data.notification.read).toBe(true);
      const jobAfterRead = await prisma.job.findUnique({ where: { id: job.id } });
      expect(jobAfterRead.stage).toBe('BOOKED');
    }
  });

  it('(d) notification creation failure does NOT stop or roll back stage transitions', async () => {
    const { custToken, job, term } = await seedInstruction(`${Date.now()}-failnotif`);
    const spy = vi.spyOn(prisma.notification, 'create').mockRejectedValue(new Error('Simulated notification outage'));

    try {
      const signRes = await request(app)
        .post(`/api/v1/customer/terms-to-sign/${term.id}/sign`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          signatureData: 'P86 Customer',
          agreedToTerms: true,
          confirmations: REQUIRED_CONFIRMATIONS,
        });
      expect(signRes.status).toBe(200);

      const updatedJob = await prisma.job.findUnique({ where: { id: job.id } });
      expect(updatedJob.stage).toBe('TERMS_SIGNED');
    } finally {
      spy.mockRestore();
    }
  });
});
