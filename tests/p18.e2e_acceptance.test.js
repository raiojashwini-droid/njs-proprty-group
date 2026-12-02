import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

const MINIMAL_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'utf8'
);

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

describe('P18 Final E2E Acceptance Journey & Negative Security Tests', () => {
  const suffix = Date.now();
  const prevLsdApiKey = process.env.LSD_API_KEY;
  const lsdApiKey = `p18-lsd-key-${suffix}`;
  const customerEmail = `p18-cust-${suffix}@test.local`;
  const otherCustomerEmail = `p18-other-${suffix}@test.local`;
  const adminEmail = `p18-admin-${suffix}@test.local`;
  const surveyorEmail = `p18-surv-${suffix}@test.local`;

  let adminUser;
  let surveyorUser;
  let customerUser;
  let otherCustomerUser;
  let adminToken;
  let surveyorToken;
  let customerToken;
  let otherCustomerToken;

  let publicLeadId;
  let lsdLeadId;
  let quoteId;
  let jobId;
  let termId;
  let invoiceId;
  let conversationId;

  beforeAll(async () => {
    process.env.LSD_API_KEY = lsdApiKey;
    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: 'REGISTERED' },
      create: { key: 'vat_status', value: 'REGISTERED', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'vat_number' },
      update: { value: 'GB000000000' },
      create: { key: 'vat_number', value: 'GB000000000', category: 'FINANCIAL' },
    });
    const hash = await bcrypt.hash('StrongP18Pass!99', 10);
    adminUser = await prisma.user.create({
      data: { name: 'P18 Admin', email: adminEmail, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });
    surveyorUser = await prisma.user.create({
      data: {
        name: 'P18 Surveyor',
        email: surveyorEmail,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            ricsNumber: 'RICS-P18-001',
            accreditation: 'MRICS',
            piiValidated: true,
          },
        },
      },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P18 Customer', email: customerEmail, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    otherCustomerUser = await prisma.user.create({
      data: { name: 'P18 Other', email: otherCustomerEmail, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });

    adminToken = signToken(adminUser);
    surveyorToken = signToken(surveyorUser);
    customerToken = signToken(customerUser);
    otherCustomerToken = signToken(otherCustomerUser);
  });

  afterAll(async () => {
    if (prevLsdApiKey === undefined) delete process.env.LSD_API_KEY;
    else process.env.LSD_API_KEY = prevLsdApiKey;
    await prisma.message.deleteMany({
      where: { conversation: { customerId: { in: [customerUser.id, otherCustomerUser.id] } } },
    });
    await prisma.conversation.deleteMany({
      where: { customerId: { in: [customerUser.id, otherCustomerUser.id] } },
    });
    if (jobId) {
      await prisma.reportVersion.deleteMany({ where: { jobId } });
      await prisma.document.deleteMany({ where: { jobId } });
      await prisma.auditLog.deleteMany({ where: { jobId } });
      await prisma.payment.deleteMany({ where: { invoice: { jobId } } });
      await prisma.invoice.deleteMany({ where: { jobId } });
      await prisma.term.deleteMany({ where: { jobId } });
      await prisma.quote.deleteMany({ where: { jobId } });
      await prisma.job.deleteMany({ where: { id: jobId } });
    }
    const leadIds = [publicLeadId, lsdLeadId].filter(Boolean);
    if (leadIds.length) {
      await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
    }
    await prisma.user.deleteMany({
      where: { id: { in: [adminUser.id, surveyorUser.id, customerUser.id, otherCustomerUser.id] } },
    });
  });

  it('Acceptance Journey: Public/LSD enquiry -> Quote -> Accept -> Signed Terms -> BACS -> Assign -> QA Reject/Revise/Release -> Real PDF -> Review & Messages', async () => {
    // 1. Public quote enquiry
    const pubRes = await request(app)
      .post('/api/v1/public/enquiries')
      .send({
        customerName: 'P18 Customer',
        customerEmail: customerEmail,
        customerPhone: '07700900111',
        propertyAddress: '18 Acceptance Way, London',
        propertyPostcode: 'W5 2AA',
        serviceName: 'RICS Level 2 Home Survey',
        notes: 'E2E acceptance test enquiry',
      });
    expect(pubRes.status).toBe(201);
    const pubRef = pubRes.body.data?.referenceId;
    expect(pubRef).toBeTruthy();

    // 2. LSD enquiry (using X-LSD-API-KEY v0.2)
    const lsdRes = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', lsdApiKey)
      .send({
        id: `LSD-P18-${suffix}`,
        first_name: 'P18 LSD',
        last_name: 'Client',
        email: `p18-lsd-${suffix}@test.local`,
        telephone: '07700900222',
        postcode: 'W5 3BB',
        service: 'Level 3 Building Survey',
        extra: '20 LSD Avenue, Ealing',
      });
    expect(lsdRes.status).toBe(200);
    lsdLeadId = lsdRes.body.data?.leadId;
    expect(lsdLeadId).toBeTruthy();

    // Duplicate LSD enquiry is flagged rather than creating a second lead
    const lsdDupRes = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', lsdApiKey)
      .send({
        id: `LSD-P18-${suffix}`,
        first_name: 'P18 LSD',
        last_name: 'Client',
        email: `p18-lsd-${suffix}@test.local`,
        postcode: 'W5 3BB',
      });
    expect(lsdDupRes.status).toBe(200);
    expect(lsdDupRes.body.data?.duplicate).toBe(true);

    // 3. Admin views CRM & issues quote on publicLeadId
    const crmRes = await request(app)
      .get('/api/v1/crm-and-leads')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crmRes.status).toBe(200);
    const crmLeads = crmRes.body.data?.leads || [];
    const matchedLead = crmLeads.find(
      (l) => l.clientEmail === customerEmail || l.email === customerEmail
    );
    expect(matchedLead).toBeTruthy();
    publicLeadId = matchedLead.id;

    const quoteRes = await request(app)
      .post('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        leadId: publicLeadId,
        surveyType: 'RICS Level 2 Home Survey',
        baseFee: 650,
      });
    expect(quoteRes.status).toBe(201);
    quoteId = quoteRes.body.data?.quote?.id;
    expect(quoteId).toBeTruthy();

    // 4. Customer views and accepts quotation
    const custQuotes = await request(app)
      .get('/api/v1/customer/quotations')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custQuotes.status).toBe(200);
    const quoteList = custQuotes.body.data?.quotes || custQuotes.body.data?.quotations || [];
    expect(quoteList.some((q) => q.id === quoteId || q.rawQuote?.id === quoteId)).toBe(true);

    const acceptRes = await request(app)
      .post(`/api/v1/customer/quotations/${quoteId}/accept`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({});
    expect(acceptRes.status).toBe(200);
    jobId = acceptRes.body.data?.jobId;
    expect(jobId).toBeTruthy();

    // 5. Customer signs Terms of Engagement -> SIGNED_TERMS PDF stored & downloadable
    const termRes = await request(app)
      .get(`/api/v1/customer/terms-to-sign?quoteId=${quoteId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(termRes.status).toBe(200);
    termId = termRes.body.data?.term?.id;
    expect(termId).toBeTruthy();

    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${termId}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ signatureData: 'P18 Customer', clientName: 'P18 Customer' });
    expect(signRes.status).toBe(200);
    expect(signRes.body.data?.term?.signed).toBe(true);

    const signedTermsDoc = await prisma.document.findFirst({
      where: { jobId, type: 'SIGNED_TERMS' },
    });
    expect(signedTermsDoc).toBeTruthy();

    const dlTermsRes = await request(app)
      .get(`/api/v1/documents/${signedTermsDoc.id}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(dlTermsRes.status).toBe(200);
    expect(dlTermsRes.headers['content-type']).toContain('application/pdf');

    // 6. Invoice & Bank Transfer Claim -> Admin Verifies Payment
    const invRes = await request(app)
      .get('/api/v1/customer/invoices-and-payments')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(invRes.status).toBe(200);
    const inv = invRes.body.data.invoices.find((i) => i.jobId === jobId);
    expect(inv).toBeTruthy();
    invoiceId = inv.id;

    // Missing payment check: card payment is rejected
    const cardRejectRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoiceId}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'CARD' });
    expect(cardRejectRes.status).toBe(400);

    const claimBacsRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${invoiceId}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'BACS_TRANSFER', bacsRef: `P18-BACS-${suffix}` });
    expect(claimBacsRes.status).toBe(200);

    const settleRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${invoiceId}/settle-bacs`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ bacsRef: `P18-BACS-${suffix}` });
    expect(settleRes.status).toBe(200);

    // 7. Booking & Surveyor Assignment
    const assignRes = await request(app)
      .patch(`/api/v1/survey-jobs/${jobId}/assign-surveyor`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        surveyorId: surveyorUser.id,
        inspectionDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        inspectionTime: '09:30 - 12:30',
      });
    expect(assignRes.status).toBe(200);

    // 8. Surveyor completes site visit & uploads report v1
    const visitRes = await request(app)
      .post(`/api/v1/surveyor/site-visits/${jobId}/complete`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .send({});
    expect(visitRes.status).toBe(200);

    const v1Res = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${jobId}`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .attach('reportFile', MINIMAL_PDF_BUFFER, {
        filename: 'p18-v1.pdf',
        contentType: 'application/pdf',
      });
    expect(v1Res.status).toBe(200);
    const v1Id = v1Res.body.data.reportVersion.id;
    const v1DocId = v1Res.body.data.reportVersion.documentId;

    // 9. QA rejection -> hidden from customer -> surveyor uploads v2 -> admin approves + releases
    const rejectRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/${jobId}/qa-reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notes: 'Add roof inspection photos', versionId: v1Id });
    expect(rejectRes.status).toBe(200);

    // Rejected report hidden from customer
    const hiddenReports = await request(app)
      .get('/api/v1/customer/reports')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(hiddenReports.body.data.reports.filter((r) => r.id === jobId)).toHaveLength(0);
    const hiddenDl = await request(app)
      .get(`/api/v1/documents/${v1DocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(hiddenDl.status).toBe(404);

    const v2Res = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${jobId}`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .attach('reportFile', MINIMAL_PDF_BUFFER, {
        filename: 'p18-v2.pdf',
        contentType: 'application/pdf',
      });
    expect(v2Res.status).toBe(200);
    const v2Id = v2Res.body.data.reportVersion.id;
    const v2DocId = v2Res.body.data.reportVersion.documentId;

    const releaseRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/${jobId}/qa-approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ versionId: v2Id, releaseNow: true });
    expect(releaseRes.status).toBe(200);

    // 10. Customer sees & downloads real PDF
    const custReports = await request(app)
      .get('/api/v1/customer/reports')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custReports.status).toBe(200);
    const myReport = custReports.body.data.reports.find((r) => r.id === jobId);
    expect(myReport).toBeTruthy();

    const dlPdf = await request(app)
      .get(`/api/v1/documents/${v2DocId}/download`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(dlPdf.status).toBe(200);
    expect(dlPdf.headers['content-type']).toContain('application/pdf');
    expect(dlPdf.body.toString('utf8')).toContain('%PDF-');

    // 11. Customer submits review
    const reviewRes = await request(app)
      .post('/api/v1/customer/reviews')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        jobId,
        rating: 5,
        title: 'Excellent RICS survey',
        reviewText: 'Thorough RICS survey and clear report.',
      });
    expect([200, 201]).toContain(reviewRes.status);

    // 12. Message Journey: Customer sends -> Admin sees -> Admin replies -> Customer sees
    const convRes = await request(app)
      .post('/api/v1/customer/messages/conversations')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ jobId, subject: 'Parking access note', body: 'Driveway is free on Tuesday.' });
    expect([200, 201]).toContain(convRes.status);
    conversationId = convRes.body.data?.conversation?.id;
    expect(conversationId).toBeTruthy();

    const inboxRes = await request(app)
      .get('/api/v1/messages/admin/conversations')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(inboxRes.status).toBe(200);
    expect(inboxRes.body.data.conversations.some((c) => c.id === conversationId)).toBe(true);

    const replyRes = await request(app)
      .post(`/api/v1/messages/admin/conversations/${conversationId}/reply`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ content: 'Thank you, noted for the surveyor.' });
    expect([200, 201]).toContain(replyRes.status);

    const custMsgRes = await request(app)
      .get(`/api/v1/customer/messages/conversations/${conversationId}/messages`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custMsgRes.status).toBe(200);
    expect(
      custMsgRes.body.data.messages.some((m) =>
        (m.content || m.body || '').includes('noted for the surveyor')
      )
    ).toBe(true);
  });

  it('Negative Tests: Auth failures, wrong-role 403, ID tampering, invalid stage jump, logout replay & password reset reuse', async () => {
    // 1. Failed login
    const badLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: adminEmail, password: 'WrongPassword!' });
    expect(badLogin.status).toBe(401);

    // Weak password & role escalation ignored on register
    const weakReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Weak User', email: `weak-${suffix}@test.local`, password: '123', role: 'ADMIN' });
    expect(weakReg.status).toBe(400);

    // 2. Wrong-role access
    expect(
      (await request(app).get('/api/v1/dashboard').set('Authorization', `Bearer ${customerToken}`)).status
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/customer/my-dashboard').set('Authorization', `Bearer ${surveyorToken}`)).status
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/surveyor/my-jobs').set('Authorization', `Bearer ${customerToken}`)).status
    ).toBe(403);

    // 3. ID tampering by another customer
    expect(
      (await request(app).get(`/api/v1/customer/track-survey/${jobId}`).set('Authorization', `Bearer ${otherCustomerToken}`)).status
    ).toBe(404);
    expect([403, 404]).toContain(
      (await request(app).post(`/api/v1/customer/quotations/${quoteId}/accept`).set('Authorization', `Bearer ${otherCustomerToken}`).send({})).status
    );
    expect([403, 404]).toContain(
      (await request(app).post(`/api/v1/customer/terms-to-sign/${termId}/sign`).set('Authorization', `Bearer ${otherCustomerToken}`).send({ signatureData: 'Tamper' })).status
    );

    // 4. Invalid stage jump
    const badStage = await request(app)
      .patch(`/api/v1/survey-jobs/${jobId}/stage`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stage: 'QUOTE_ISSUED' });
    expect(badStage.status).toBe(400);

    // 5. Logout replay -> 401
    const tempToken = signToken(otherCustomerUser);
    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${tempToken}`);
    expect(logoutRes.status).toBe(200);

    const replayRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${tempToken}`);
    expect(replayRes.status).toBe(401);

    // 6. Password reset token cannot be reused
    const rawResetToken = crypto.randomBytes(24).toString('hex');
    const hashedResetToken = crypto.createHash('sha256').update(rawResetToken).digest('hex');
    await prisma.passwordResetToken.create({
      data: {
        userId: otherCustomerUser.id,
        tokenHash: hashedResetToken,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    });

    const reset1 = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawResetToken, password: 'NewStrongPassword!234' });
    expect(reset1.status).toBe(200);

    const reset2 = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawResetToken, password: 'AnotherStrongPassword!567' });
    expect(reset2.status).toBe(400);
  });
});
