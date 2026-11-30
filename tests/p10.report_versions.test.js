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

describe('P10 Report Versions, QA Reject/Revise/Approve/Release & Customer Isolation', () => {
  const suffix = Date.now();
  let adminUser;
  let surveyorAssigned;
  let surveyorOther;
  let customerUser;
  let adminToken;
  let surveyorToken;
  let otherSurveyorToken;
  let customerToken;
  let job;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P10 Admin',
        email: `p10-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    surveyorAssigned = await prisma.user.create({
      data: {
        name: 'P10 Surveyor A',
        email: `p10-surv-a-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    surveyorOther = await prisma.user.create({
      data: {
        name: 'P10 Surveyor B',
        email: `p10-surv-b-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P10 Customer',
        email: `p10-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    surveyorToken = signToken(surveyorAssigned);
    otherSurveyorToken = signToken(surveyorOther);
    customerToken = signToken(customerUser);

    job = await prisma.job.create({
      data: {
        reference: `P10-JOB-${suffix}`,
        propertyAddress: '55 QA Workflow Crescent, London',
        postcode: 'SW1A 1AA',
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        surveyorId: surveyorAssigned.id,
        stage: 'INSPECTED',
      },
    });
  });

  afterAll(async () => {
    if (job) {
      await prisma.reportVersion.deleteMany({ where: { jobId: job.id } });
      await prisma.document.deleteMany({ where: { jobId: job.id } });
      await prisma.auditLog.deleteMany({ where: { jobId: job.id } });
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    await prisma.notification.deleteMany({
      where: {
        OR: [
          { userId: customerUser?.id },
          { userId: surveyorAssigned?.id },
          { desc: { contains: `P10-JOB-${suffix}` } },
        ],
      },
    });
    const ids = [adminUser?.id, surveyorAssigned?.id, surveyorOther?.id, customerUser?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('blocks wrong surveyor from uploading and runs upload -> QA reject -> revise -> approve -> release', async () => {
    // 1. Wrong surveyor cannot upload
    const wrongUpload = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${job.id}`)
      .set('Authorization', `Bearer ${otherSurveyorToken}`)
      .attach('reportFile', MINIMAL_PDF_BUFFER, {
        filename: 'wrong.pdf',
        contentType: 'application/pdf',
      });
    expect(wrongUpload.status).toBe(404);

    // 2. Assigned surveyor uploads v1 -> SUBMITTED, job stage QA_REVIEW
    const v1Res = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${job.id}`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .attach('reportFile', MINIMAL_PDF_BUFFER, {
        filename: 'report-v1.pdf',
        contentType: 'application/pdf',
      });
    expect(v1Res.status).toBe(200);
    expect(v1Res.body.data.reportVersion.version).toBe(1);
    expect(v1Res.body.data.reportVersion.status).toBe('SUBMITTED');
    const v1Id = v1Res.body.data.reportVersion.id;
    const v1DocId = v1Res.body.data.reportVersion.documentId;

    // Customer cannot see v1 in reports or download it
    const custPre = await request(app)
      .get('/api/v1/customer/reports')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custPre.status).toBe(200);
    expect(custPre.body.data.reports).toHaveLength(0);

    const custDlV1 = await request(app)
      .get(`/api/v1/documents/${v1DocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custDlV1.status).toBe(404);

    // 3. Admin rejects v1 with notes -> QA_REJECTED, job back to DRAFTING
    const rejectRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/${job.id}/qa-reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notes: 'Please add damp meter readings in Section 4', versionId: v1Id });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.job.stage).toBe('DRAFTING');

    const v1AfterReject = await prisma.reportVersion.findUnique({ where: { id: v1Id } });
    expect(v1AfterReject.status).toBe('QA_REJECTED');
    expect(v1AfterReject.reviewNotes).toContain('damp meter readings');

    // 4. Assigned surveyor uploads revised v2 -> SUBMITTED, job stage QA_REVIEW
    const v2Res = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${job.id}`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .attach('reportFile', MINIMAL_PDF_BUFFER, {
        filename: 'report-v2.pdf',
        contentType: 'application/pdf',
      });
    expect(v2Res.status).toBe(200);
    expect(v2Res.body.data.reportVersion.version).toBe(2);
    const v2Id = v2Res.body.data.reportVersion.id;
    const v2DocId = v2Res.body.data.reportVersion.documentId;

    // 5. Admin approves v2 without releasing yet -> QA_APPROVED, still hidden from customer
    const approveOnlyRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/${job.id}/qa-approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ versionId: v2Id, releaseNow: false });
    expect(approveOnlyRes.status).toBe(200);
    expect(approveOnlyRes.body.data.released).toBe(false);

    const custBeforeRelease = await request(app)
      .get('/api/v1/customer/reports')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custBeforeRelease.body.data.reports).toHaveLength(0);

    // 6. Admin explicitly releases v2 -> RELEASED, stage COMPLETE, customer sees ONLY v2
    const releaseRes = await request(app)
      .post(`/api/v1/reports-and-analytics/${job.id}/release`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ versionId: v2Id });
    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body.data.job.stage).toBe('COMPLETE');

    const custAfterRelease = await request(app)
      .get('/api/v1/customer/reports')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custAfterRelease.status).toBe(200);
    expect(custAfterRelease.body.data.reports).toHaveLength(1);
    expect(custAfterRelease.body.data.reports[0].version).toBe(2);
    expect(custAfterRelease.body.data.reports[0].reportPdfUrl).toBe(`/api/v1/documents/${v2DocId}/download`);

    // Customer can download v2 (200), but NOT rejected v1 (404)
    const custDlV2 = await request(app)
      .get(`/api/v1/documents/${v2DocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custDlV2.status).toBe(200);

    const custDlV1Again = await request(app)
      .get(`/api/v1/documents/${v1DocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custDlV1Again.status).toBe(404);
  });
});
