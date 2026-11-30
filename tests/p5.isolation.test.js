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

const FORBIDDEN_CUSTOMER_KEYS = [
  'keyCollectionDetails',
  'specialInstructions',
  'referralRate',
  'callLogs',
  'complaints',
  'auditTimeline',
  'piiPolicyNumber',
  'ricsNumber',
  'keyCollectionArrangement',
];

describe('P5 Strict Data Isolation, DTO Allow-Lists & ID-Tampering Suite', () => {
  const suffix = Date.now();
  let customerA;
  let customerB;
  let surveyorX;
  let surveyorY;
  let company;
  let jobA;
  let quoteA;
  let termA;
  let invoiceA;
  let customerAToken;
  let customerBToken;
  let surveyorXToken;
  let surveyorYToken;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    customerA = await prisma.user.create({
      data: {
        name: 'P5 Customer A',
        email: `p5-cust-a-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    customerB = await prisma.user.create({
      data: {
        name: 'P5 Customer B',
        email: `p5-cust-b-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    surveyorX = await prisma.user.create({
      data: {
        name: 'P5 Surveyor X',
        email: `p5-surv-x-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            accreditation: 'FRICS',
            ricsNumber: 'RICS-SECRET-9999',
            piiPolicyNumber: 'PII-SECRET-8888',
            rating: 4.85,
          },
        },
      },
    });
    surveyorY = await prisma.user.create({
      data: {
        name: 'P5 Surveyor Y',
        email: `p5-surv-y-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });

    company = await prisma.company.create({
      data: {
        name: 'Secret Commission Estate Agents',
        branchName: 'Mayfair',
        referralRate: 17.5,
      },
    });

    jobA = await prisma.job.create({
      data: {
        reference: `P5-JOB-${suffix}`,
        propertyAddress: '22 Isolation Square, London',
        postcode: 'W1K 1AA',
        clientName: customerA.name,
        clientEmail: customerA.email,
        clientId: customerA.id,
        surveyorId: surveyorX.id,
        companyId: company.id,
        stage: 'BOOKED',
        inspectionDate: new Date(Date.now() + 86400000),
        keyCollectionDetails: 'SECRET_KEY_CODE_4455',
        specialInstructions: 'SECRET_SURVEYOR_ONLY_NOTE',
        reportPdfUrl: '/api/v1/documents/999/download',
      },
    });

    quoteA = await prisma.quote.create({
      data: {
        reference: `P5-QUO-${suffix}`,
        jobId: jobA.id,
        baseFee: 500,
        vatRate: 20,
        vatAmount: 100,
        totalAmount: 600,
        status: 'SENT',
      },
    });

    termA = await prisma.term.create({
      data: {
        reference: `P5-TRM-${suffix}`,
        jobId: jobA.id,
        clientName: customerA.name,
        clientEmail: customerA.email,
        content: 'RICS Standard Terms',
        signed: false,
      },
    });

    invoiceA = await prisma.invoice.create({
      data: {
        invoiceNumber: `P5-INV-${suffix}`,
        jobId: jobA.id,
        clientName: customerA.name,
        clientEmail: customerA.email,
        subtotal: 500,
        vatAmount: 100,
        total: 600,
        status: 'PENDING',
      },
    });

    customerAToken = signToken(customerA);
    customerBToken = signToken(customerB);
    surveyorXToken = signToken(surveyorX);
    surveyorYToken = signToken(surveyorY);
  });

  afterAll(async () => {
    if (jobA) {
      await prisma.invoice.deleteMany({ where: { jobId: jobA.id } });
      await prisma.term.deleteMany({ where: { jobId: jobA.id } });
      await prisma.quote.deleteMany({ where: { jobId: jobA.id } });
      await prisma.job.deleteMany({ where: { id: jobA.id } });
    }
    if (company) {
      await prisma.company.deleteMany({ where: { id: company.id } });
    }
    const ids = [customerA?.id, customerB?.id, surveyorX?.id, surveyorY?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('never leaks forbidden internal/surveyor/commission/draft fields in any customer endpoint', async () => {
    const endpoints = [
      '/api/v1/customer/my-dashboard',
      '/api/v1/customer/my-bookings',
      '/api/v1/customer/quotations',
      '/api/v1/customer/terms-to-sign',
      '/api/v1/customer/invoices-and-payments',
      `/api/v1/customer/track-survey/${jobA.id}`,
      '/api/v1/customer/appointment-details',
      '/api/v1/customer/assigned-surveyor',
      '/api/v1/customer/reports',
    ];

    for (const ep of endpoints) {
      const res = await request(app)
        .get(ep)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(res.status).toBe(200);
      const raw = JSON.stringify(res.body);

      for (const forbiddenKey of FORBIDDEN_CUSTOMER_KEYS) {
        expect(raw).not.toContain(`"${forbiddenKey}"`);
      }
      expect(raw).not.toContain('SECRET_KEY_CODE_4455');
      expect(raw).not.toContain('SECRET_SURVEYOR_ONLY_NOTE');
      expect(raw).not.toContain('RICS-SECRET-9999');
      expect(raw).not.toContain('PII-SECRET-8888');
      expect(raw).not.toContain('/api/v1/documents/999/download');
    }
  });

  it('prevents Customer B from reading or tampering with Customer A resources by ID', async () => {
    const trackRes = await request(app)
      .get(`/api/v1/customer/track-survey/${jobA.id}`)
      .set('Authorization', `Bearer ${customerBToken}`);
    expect([403, 404]).toContain(trackRes.status);

    const acceptRes = await request(app)
      .post(`/api/v1/customer/quotations/${quoteA.id}/accept`)
      .set('Authorization', `Bearer ${customerBToken}`)
      .send({});
    expect([403, 404]).toContain(acceptRes.status);

    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termA.id}/sign`)
      .set('Authorization', `Bearer ${customerBToken}`)
      .send({ signatureData: 'Forged' });
    expect([403, 404]).toContain(signRes.status);

    const payRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoiceA.id}/pay`)
      .set('Authorization', `Bearer ${customerBToken}`)
      .send({ paymentMethod: 'BACS' });
    expect([403, 404]).toContain(payRes.status);

    const bookingsB = await request(app)
      .get('/api/v1/customer/my-bookings')
      .set('Authorization', `Bearer ${customerBToken}`);
    expect(bookingsB.status).toBe(200);
    expect(bookingsB.body.data.bookings).toHaveLength(0);
  });

  it('isolates Surveyor X vs Surveyor Y and strips commission/financials from surveyor job responses', async () => {
    const survXJob = await request(app)
      .get(`/api/v1/surveyor/my-jobs/${jobA.id}`)
      .set('Authorization', `Bearer ${surveyorXToken}`);
    expect(survXJob.status).toBe(200);
    const rawX = JSON.stringify(survXJob.body);
    expect(rawX).not.toContain('referralRate');
    expect(rawX).not.toContain('17.5');
    expect(rawX).not.toContain('"invoices"');
    expect(rawX).not.toContain('"quotes"');

    const survYJob = await request(app)
      .get(`/api/v1/surveyor/my-jobs/${jobA.id}`)
      .set('Authorization', `Bearer ${surveyorYToken}`);
    expect(survYJob.status).toBe(404);

    const survYIcs = await request(app)
      .get(`/api/v1/surveyor/my-calendar/job/${jobA.id}/ics`)
      .set('Authorization', `Bearer ${surveyorYToken}`);
    expect(survYIcs.status).toBe(404);
  });

  it('blocks cross-role access (Customer->Admin, Surveyor->Customer, Customer->Surveyor) with 403', async () => {
    const custAdmin1 = await request(app)
      .get('/api/v1/dashboard')
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(custAdmin1.status).toBe(403);

    const custAdmin2 = await request(app)
      .get('/api/v1/users-and-roles')
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(custAdmin2.status).toBe(403);

    const survCust = await request(app)
      .get('/api/v1/customer/my-dashboard')
      .set('Authorization', `Bearer ${surveyorXToken}`);
    expect(survCust.status).toBe(403);

    const custSurv = await request(app)
      .get('/api/v1/surveyor/my-jobs')
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(custSurv.status).toBe(403);
  });
});
