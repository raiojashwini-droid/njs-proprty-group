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

const MINIMAL_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

describe('P22 Surveyor Field Portal (Arrive/Complete, Notes, Photos, Report Upload & Isolation)', () => {
  const suffix = Date.now();
  let surveyorX;
  let surveyorY;
  let customerUser;
  let tokenX;
  let tokenY;
  let customerToken;
  let jobX;
  let jobY;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP22Pass!99', 10);
    surveyorX = await prisma.user.create({
      data: { name: 'P22 Surv X', email: `p22-survx-${suffix}@test.local`, password: hash, role: 'SURVEYOR', status: 'ACTIVE' },
    });
    surveyorY = await prisma.user.create({
      data: { name: 'P22 Surv Y', email: `p22-survy-${suffix}@test.local`, password: hash, role: 'SURVEYOR', status: 'ACTIVE' },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P22 Customer', email: `p22-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    tokenX = signToken(surveyorX);
    tokenY = signToken(surveyorY);
    customerToken = signToken(customerUser);

    jobX = await prisma.job.create({
      data: {
        reference: `P22-JOBX-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        surveyorId: surveyorX.id,
        propertyAddress: '22 Surveyor Field Lane, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'BOOKED',
        estateAgentName: 'Ealing Estates',
        estateAgentPhone: '02085551234',
        accessInstructions: 'Collect keys from branch',
        invoices: {
          create: {
            invoiceNumber: `P22-INVX-${suffix}`,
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

    jobY = await prisma.job.create({
      data: {
        reference: `P22-JOBY-${suffix}`,
        clientName: 'Other Client',
        clientEmail: 'other-p22@test.local',
        surveyorId: surveyorY.id,
        propertyAddress: '99 Private Road, London',
        postcode: 'SW1A 1AA',
        serviceType: 'RICS Level 3 Building Survey',
        stage: 'BOOKED',
      },
    });
  });

  afterAll(async () => {
    const jobIds = [jobX?.id, jobY?.id].filter(Boolean);
    if (jobIds.length) {
      await prisma.reportVersion.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.document.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.surveyNote.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.siteVisit.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.auditLog.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.invoice.deleteMany({ where: { jobId: { in: jobIds } } });
      await prisma.job.deleteMany({ where: { id: { in: jobIds } } });
    }
    const uids = [surveyorX?.id, surveyorY?.id, customerUser?.id].filter(Boolean);
    if (uids.length) {
      await prisma.user.deleteMany({ where: { id: { in: uids } } });
    }
  });

  it('completes full field workflow: arrive -> notes -> photos -> complete -> report upload', async () => {
    // 1. Arrive (without geo consent -> geo remains null)
    const arrRes = await request(app)
      .post(`/api/v1/surveyor/jobs/${jobX.id}/arrive`)
      .set('Authorization', `Bearer ${tokenX}`)
      .send({ geoConsent: false, geoLat: 51.5, geoLng: -0.3 });
    expect(arrRes.status).toBe(200);
    expect(arrRes.body.data.siteVisit.arrivedAt).toBeTruthy();
    expect(arrRes.body.data.siteVisit.geoLat).toBeNull();

    // 2. Add structured SurveyNote
    const noteRes = await request(app)
      .post(`/api/v1/surveyor/jobs/${jobX.id}/notes`)
      .set('Authorization', `Bearer ${tokenX}`)
      .send({ section: 'Damp & Timber', text: '22% WME reading behind front bay skirting' });
    expect(noteRes.status).toBe(201);
    expect(noteRes.body.data.note.section).toBe('Damp & Timber');

    // 3. Upload SITE_PHOTO (hidden from customer!)
    const photoRes = await request(app)
      .post(`/api/v1/surveyor/jobs/${jobX.id}/photos`)
      .set('Authorization', `Bearer ${tokenX}`)
      .field('element', 'Front Elevation')
      .field('caption', 'Hairline crack above lintel')
      .attach('photos', MINIMAL_PNG, { filename: 'crack.png', contentType: 'image/png' });
    expect(photoRes.status).toBe(201);
    const photoId = photoRes.body.data.photos[0].id;

    // Customer cannot download SITE_PHOTO
    const custPhotoDl = await request(app)
      .get(`/api/v1/documents/${photoId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custPhotoDl.status).toBe(404);

    // 4. Complete inspection -> moves stage to INSPECTED
    const compRes = await request(app)
      .post(`/api/v1/surveyor/jobs/${jobX.id}/complete`)
      .set('Authorization', `Bearer ${tokenX}`)
      .send({ notes: 'Inspection finished cleanly' });
    expect(compRes.status).toBe(200);
    expect(compRes.body.data.job.stage).toBe('INSPECTED');

    // 5. Upload report -> QA_REVIEW, after which photo deletion is blocked
    const repRes = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${jobX.id}`)
      .set('Authorization', `Bearer ${tokenX}`)
      .attach('reportFile', MINIMAL_PDF, { filename: 'p22-report.pdf', contentType: 'application/pdf' });
    expect(repRes.status).toBe(200);

    const delAfterQa = await request(app)
      .delete(`/api/v1/surveyor/jobs/${jobX.id}/photos/${photoId}`)
      .set('Authorization', `Bearer ${tokenX}`);
    expect(delAfterQa.status).toBe(400);
  });

  it('enforces strict surveyor isolation (cannot read/modify Surveyor Y job, cannot see invoice totals or admin settings)', async () => {
    expect(
      (await request(app).get(`/api/v1/surveyor/my-jobs/${jobY.id}`).set('Authorization', `Bearer ${tokenX}`)).status
    ).toBe(404);
    expect(
      (await request(app).post(`/api/v1/surveyor/jobs/${jobY.id}/arrive`).set('Authorization', `Bearer ${tokenX}`).send({})).status
    ).toBe(404);
    expect(
      (await request(app).post(`/api/v1/surveyor/jobs/${jobY.id}/notes`).set('Authorization', `Bearer ${tokenX}`).send({ text: 'Hack' })).status
    ).toBe(404);

    // Surveyor X cannot see admin settings or invoice amounts
    expect(
      (await request(app).get('/api/v1/settings').set('Authorization', `Bearer ${tokenX}`)).status
    ).toBe(403);

    const myJobsRes = await request(app)
      .get('/api/v1/surveyor/my-jobs')
      .set('Authorization', `Bearer ${tokenX}`);
    expect(myJobsRes.status).toBe(200);
    const bodyStr = JSON.stringify(myJobsRes.body);
    expect(bodyStr).not.toContain('P22-INVX');
    expect(bodyStr).not.toContain('600');
  });
});
