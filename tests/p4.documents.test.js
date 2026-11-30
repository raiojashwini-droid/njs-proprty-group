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

const MINIMAL_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

describe('P4 Secure Document Storage & Authorization', () => {
  let adminUser;
  let surveyorUser;
  let customerA;
  let customerB;
  let adminToken;
  let surveyorToken;
  let customerAToken;
  let customerBToken;
  let jobA;
  let draftDocId;
  let finalDocId;
  const suffix = Date.now();

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P4 Admin',
        email: `p4-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P4 Surveyor',
        email: `p4-surveyor-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    customerA = await prisma.user.create({
      data: {
        name: 'P4 Customer A',
        email: `p4-cust-a-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    customerB = await prisma.user.create({
      data: {
        name: 'P4 Customer B',
        email: `p4-cust-b-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    surveyorToken = signToken(surveyorUser);
    customerAToken = signToken(customerA);
    customerBToken = signToken(customerB);

    jobA = await prisma.job.create({
      data: {
        reference: `P4-JOB-${suffix}`,
        propertyAddress: '10 Protected Lane, London',
        postcode: 'SW1A 1AA',
        clientName: customerA.name,
        clientEmail: customerA.email,
        clientId: customerA.id,
        surveyorId: surveyorUser.id,
        stage: 'DRAFTING',
      },
    });
  });

  afterAll(async () => {
    if (jobA) {
      await prisma.document.deleteMany({ where: { jobId: jobA.id } });
      await prisma.job.deleteMany({ where: { id: jobA.id } });
    }
    const ids = [adminUser?.id, surveyorUser?.id, customerA?.id, customerB?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('rejects unauthenticated access to /uploads static files and /documents/:id/download (401)', async () => {
    const staticRes = await request(app).get('/uploads/reports/nonexistent.pdf');
    expect(staticRes.status).toBe(404);

    const downloadRes = await request(app).get('/api/v1/documents/1/download');
    expect(downloadRes.status).toBe(401);
  });

  it('enforces role/type and magic-byte validation on upload', async () => {
    // Customer cannot upload REPORT_DRAFT
    const custReportRes = await request(app)
      .post('/api/v1/uploads/report')
      .set('Authorization', `Bearer ${customerAToken}`)
      .field('jobId', String(jobA.id))
      .attach('file', MINIMAL_PDF_BUFFER, { filename: 'report.pdf', contentType: 'application/pdf' });
    expect(custReportRes.status).toBe(403);

    // Fake PDF (plain text disguised as application/pdf) rejected by magic bytes
    const fakePdfRes = await request(app)
      .post('/api/v1/uploads/report')
      .set('Authorization', `Bearer ${surveyorToken}`)
      .field('jobId', String(jobA.id))
      .field('type', 'REPORT_DRAFT')
      .attach('file', Buffer.from('NOT A REAL PDF'), {
        filename: 'fake.pdf',
        contentType: 'application/pdf',
      });
    expect(fakePdfRes.status).toBe(400);
  });

  it('never allows customer to download REPORT_DRAFT, and isolates Customer B (404)', async () => {
    // Surveyor uploads real PDF draft
    const uploadRes = await request(app)
      .post('/api/v1/uploads/report')
      .set('Authorization', `Bearer ${surveyorToken}`)
      .field('jobId', String(jobA.id))
      .field('type', 'REPORT_DRAFT')
      .attach('file', MINIMAL_PDF_BUFFER, {
        filename: 'draft-survey.pdf',
        contentType: 'application/pdf',
      });

    expect(uploadRes.status).toBe(201);
    draftDocId = uploadRes.body.data.documentId;
    expect(uploadRes.body.data.downloadUrl).toBe(`/api/v1/documents/${draftDocId}/download`);

    // Customer A cannot download REPORT_DRAFT -> 404
    const custADraft = await request(app)
      .get(`/api/v1/documents/${draftDocId}/download`)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(custADraft.status).toBe(404);

    // Admin can download REPORT_DRAFT -> 200
    const adminDraft = await request(app)
      .get(`/api/v1/documents/${draftDocId}/download`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminDraft.status).toBe(200);
    expect(adminDraft.headers['content-disposition']).toContain('attachment');

    // Admin uploads final QA-approved report
    const finalRes = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('jobId', String(jobA.id))
      .field('type', 'REPORT_FINAL')
      .field('visibleToCustomer', 'true')
      .attach('file', MINIMAL_PDF_BUFFER, {
        filename: 'final-survey.pdf',
        contentType: 'application/pdf',
      });
    expect(finalRes.status).toBe(201);
    finalDocId = finalRes.body.data.documentId;

    // Before QA approval & COMPLETE stage, Customer A still gets 404
    const preQaRes = await request(app)
      .get(`/api/v1/documents/${finalDocId}/download`)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(preQaRes.status).toBe(404);

    // Mark job QA-approved & COMPLETE
    await prisma.job.update({
      where: { id: jobA.id },
      data: { stage: 'COMPLETE', qaApprovedAt: new Date(), qaApprovedBy: adminUser.name },
    });

    // Customer A can now download REPORT_FINAL
    const custAFinal = await request(app)
      .get(`/api/v1/documents/${finalDocId}/download`)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(custAFinal.status).toBe(200);
    expect(custAFinal.headers['content-disposition']).toContain('final-survey.pdf');

    // Customer B cannot download Customer A's file -> 404 (not 403)
    const custBFinal = await request(app)
      .get(`/api/v1/documents/${finalDocId}/download`)
      .set('Authorization', `Bearer ${customerBToken}`);
    expect(custBFinal.status).toBe(404);
  });
});
