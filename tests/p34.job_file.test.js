import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P34: Full-Page Job File, Inline Editing Audit, Access Isolation & Payments', () => {
  let adminToken;
  let customerToken;
  let surveyorToken;
  let jobId;
  let companyId;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);

    const admin = await prisma.user.upsert({
      where: { email: 'p34-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P34 Admin',
        email: 'p34-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });

    const surveyor = await prisma.user.upsert({
      where: { email: 'p34-surveyor@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: {
        name: 'P34 Surveyor',
        email: 'p34-surveyor@test.local',
        password: pwdHash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });

    const custEmail = `p34-cust-${Date.now()}@test.local`;
    const customer = await prisma.user.create({
      data: {
        name: 'Original Client Name',
        email: custEmail,
        phone: '07700900340',
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    const company = await prisma.company.create({
      data: {
        name: 'P34 Partner Estate Agents',
        branchName: 'Ealing',
        status: 'ACTIVE',
      },
    });
    companyId = company.id;

    const job = await prisma.job.create({
      data: {
        reference: `NJS-P34-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '34 Job File Road, London',
        postcode: 'W5 3AA',
        clientId: customer.id,
        clientName: customer.name,
        clientEmail: customer.email,
        clientPhone: customer.phone,
        surveyorId: surveyor.id,
        stage: 'PAID',
        keyholderName: 'Secret Keyholder',
        keyholderPhone: '07700900999',
        accessArrangement: 'LOCKBOX',
        parkingDetails: 'Driveway space available',
        clientAccessNote: 'Lockbox code 4321 - staff only',
      },
    });
    jobId = job.id;

    await prisma.quote.create({
      data: {
        reference: `Q-P34-${Date.now()}`,
        jobId: job.id,
        baseFee: 500,
        vatRate: 20,
        vatAmount: 100,
        totalAmount: 600,
        status: 'ACCEPTED',
      },
    });

    await prisma.invoice.create({
      data: {
        invoiceNumber: `INV-P34-${Date.now()}`,
        jobId: job.id,
        clientName: customer.name,
        clientEmail: customer.email,
        subtotal: 500,
        vatAmount: 100,
        total: 600,
        status: 'PAID',
        bacsReference: job.reference,
      },
    });

    const [aLogin, cLogin, sLogin] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: admin.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: custEmail, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: surveyor.email, password: 'TestPass123!' }),
    ]);

    adminToken = aLogin.body.data.token;
    customerToken = cLogin.body.data.token;
    surveyorToken = sLogin.body.data.token;
  });

  it('blocks CUSTOMER from reading /survey-jobs/:id/file and strips access/notes from customer endpoints', async () => {
    const fileRes = await request(app)
      .get(`/api/v1/survey-jobs/${jobId}/file`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(fileRes.status).toBe(403);

    const jobRes = await request(app)
      .get(`/api/v1/survey-jobs/${jobId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(jobRes.status).toBe(200);
    const dto = jobRes.body.data.job;
    expect(dto.keyholderName).toBeUndefined();
    expect(dto.keyholderPhone).toBeUndefined();
    expect(dto.accessArrangement).toBeUndefined();
    expect(dto.parkingDetails).toBeUndefined();
    expect(dto.clientAccessNote).toBeUndefined();
    expect(dto.keyCollectionDetails).toBeUndefined();
    expect(dto.accessInstructions).toBeUndefined();
    expect(dto.jobNotes).toBeUndefined();
  });

  it('allows ADMIN inline editing with AuditLog diff, safe quote revision, notes, and manual payment', async () => {
    const patchRes = await request(app)
      .patch(`/api/v1/survey-jobs/${jobId}/inline`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientName: 'Updated Client Name',
        fee: 650,
        companyId,
        keyholderName: 'Agent Jane',
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.job.clientName).toBe('Updated Client Name');
    expect(patchRes.body.data.feePropagation.action).toBe('CREATED_REVISION_QUOTE');
    expect(patchRes.body.data.feePropagation.paidInvoiceUntouched).toBe(true);

    // Paid invoice must remain unchanged at £600
    const inv = await prisma.invoice.findFirst({ where: { jobId } });
    expect(Number(inv.total)).toBe(600);
    expect(inv.status).toBe('PAID');

    // AuditLog recorded the inline edit diff
    const audit = await prisma.auditLog.findFirst({
      where: { jobId, action: 'JOB_INLINE_EDIT' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).toBeTruthy();
    expect(audit.details).toContain("clientName: 'Original Client Name' -> 'Updated Client Name'");

    // Add internal note & access note
    const noteRes = await request(app)
      .post(`/api/v1/survey-jobs/${jobId}/notes`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ noteType: 'INTERNAL', content: 'Staff-only internal note' });
    expect(noteRes.status).toBe(201);

    // Add manual payment
    const payRes = await request(app)
      .post(`/api/v1/survey-jobs/${jobId}/payments/manual`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 50, method: 'BACS_TRANSFER', reference: 'EXTRA-50' });
    expect(payRes.status).toBe(201);

    // Surveyor assigned to job can read the Job File including access fields
    const srvFile = await request(app)
      .get(`/api/v1/survey-jobs/${jobId}/file`)
      .set('Authorization', `Bearer ${surveyorToken}`);
    expect(srvFile.status).toBe(200);
    expect(srvFile.body.data.job.keyholderName).toBe('Agent Jane');
    expect(srvFile.body.data.job.jobNotes.length).toBeGreaterThanOrEqual(1);
  });
});
