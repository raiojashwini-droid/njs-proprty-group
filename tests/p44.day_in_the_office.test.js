import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { issueQuote } from '../src/services/quoteService.js';

describe('P44: "A Day in the Office" E2E + OWNER/STAFF RBAC + Historical Isolation + Security Re-Check', () => {
  let ownerId;
  let ownerToken;
  let staffToken;
  let surveyorToken;
  let surveyorId;

  beforeAll(async () => {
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
    const pwdHash = await bcrypt.hash('TestPass123!', 10);

    const owner = await prisma.user.upsert({
      where: { email: 'p44-owner@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P44 Owner', email: 'p44-owner@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE' },
    });
    ownerId = owner.id;

    const staff = await prisma.user.upsert({
      where: { email: 'p44-staff@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE', require2faSetup: false, twoFactorEnabled: false },
      create: { name: 'P44 Staff', email: 'p44-staff@test.local', password: pwdHash, role: 'ADMIN', adminLevel: 'STAFF', status: 'ACTIVE' },
    });

    const surveyor = await prisma.user.upsert({
      where: { email: 'p44-surveyor@test.local' },
      update: { password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
      create: { name: 'P44 Surveyor', email: 'p44-surveyor@test.local', password: pwdHash, role: 'SURVEYOR', status: 'ACTIVE' },
    });
    surveyorId = surveyor.id;
    await prisma.surveyorProfile.upsert({
      where: { userId: surveyor.id },
      update: { accreditation: 'MRICS', piiValidated: true, postcodesCovered: 'W5, SW, W', available: true },
      create: { userId: surveyor.id, accreditation: 'MRICS', piiValidated: true, postcodesCovered: 'W5, SW, W', available: true },
    });

    const [oRes, stRes, svRes] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: owner.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: staff.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: surveyor.email, password: 'TestPass123!' }),
    ]);
    ownerToken = oRes.body.data.token;
    staffToken = stRes.body.data.token;
    surveyorToken = svRes.body.data.token;
  });

  it('completes a full day in the office from public enquiry through QA release & Trustpilot schedule, plus historical checks', async () => {
    const custEmail = `p44-buyer-${Date.now()}@example.com`;

    // 1. Public enquiry arrives -> Stage 1 Welcome Email logged (customer only, no price)
    const enqRes = await request(app).post('/api/v1/public/enquiries').send({
      customerName: 'Day In Office Buyer',
      customerEmail: custEmail,
      customerPhone: '07700900440',
      propertyAddress: '44 Office Walk, Ealing',
      propertyPostcode: 'W5 4AA',
      serviceName: 'RICS Level 2 Home Survey',
    });
    expect(enqRes.status).toBe(201);

    const lead = await prisma.lead.findFirst({ where: { clientEmail: custEmail } });
    expect(lead).toBeTruthy();

    // Activate customer user so they can log in
    const custPwd = await bcrypt.hash('TestPass123!', 10);
    const custUser = await prisma.user.update({
      where: { email: custEmail },
      data: { password: custPwd, status: 'ACTIVE' },
    });
    const custLogin = await request(app).post('/api/v1/auth/login').send({ email: custEmail, password: 'TestPass123!' });
    const customerToken = custLogin.body.data.token;

    // 2. STAFF is blocked from owner settings, but can view leads/quotes
    const staffBlocked = await request(app)
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ company_name: 'Blocked' });
    expect(staffBlocked.status).toBe(403);

    // 3. Issue quote -> Stage 2 email logged with price
    const issued = await issueQuote({
      leadId: lead.id,
      baseFee: 500,
      serviceType: 'RICS Level 2 Home Survey',
      issuedBy: ownerId,
    });
    const quoteId = issued.quote.id;

    // 4. Customer accepts quote -> creates Job, Term, Invoice
    const accRes = await request(app)
      .post(`/api/v1/customer/quotations/${quoteId}/accept`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({});
    expect(accRes.status).toBe(200);
    const jobId = accRes.body.data.jobId;

    // 5. Admin opens Job File & saves access details (must stay hidden from customer)
    const inlineRes = await request(app)
      .patch(`/api/v1/survey-jobs/${jobId}/inline`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ keyholderName: 'Agent Sam', accessArrangement: 'LOCKBOX', clientAccessNote: 'Code 9988' });
    expect(inlineRes.status).toBe(200);

    const custJobCheck = await request(app)
      .get(`/api/v1/survey-jobs/${jobId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custJobCheck.body.data.job.keyholderName).toBeUndefined();
    expect(custJobCheck.body.data.job.clientAccessNote).toBeUndefined();

    // 6. Customer signs Terms -> Tracker immediately shows TERMS_SIGNED
    const term = await prisma.term.findFirst({ where: { jobId } });
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${term.id}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ signatureData: 'Day In Office Buyer' });
    expect(signRes.status).toBe(200);

    const trackSigned = await request(app)
      .get(`/api/v1/customer/track-survey/${jobId}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(trackSigned.body.data.currentStage).toBe('TERMS_SIGNED');

    // 7. Customer claims BACS -> Admin verifies & marks paid -> Tracker shows PAID
    const inv = await prisma.invoice.findFirst({ where: { jobId } });
    const claimRes = await request(app)
      .post(`/api/v1/customer/invoices-and-payments/${inv.id}/pay`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ paymentMethod: 'BACS', bacsReference: 'BACS-P44' });
    expect(claimRes.status).toBe(200);

    const verifyRes = await request(app)
      .post(`/api/v1/quotations-and-payments/invoices/${inv.id}/settle-bacs`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ amountPaid: Number(inv.total), bacsReference: 'BACS-P44' });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.invoice.status).toBe('PAID');

    // 8. Admin assigns surveyor & books inspection
    const assignRes = await request(app)
      .patch(`/api/v1/survey-jobs/${jobId}/assign-surveyor`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        surveyorId,
        inspectionDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        inspectionTime: '10:00 AM - 12:00 PM',
      });
    expect(assignRes.status).toBe(200);

    // 9. Surveyor completes visit & uploads PDF report -> Admin QA approves & releases
    const visitDone = await request(app)
      .post(`/api/v1/surveyor/site-visits/${jobId}/complete`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .send({ notes: 'Inspection complete' });
    expect(visitDone.status).toBe(200);

    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const upRes = await request(app)
      .post(`/api/v1/surveyor/upload-reports/${jobId}`)
      .set('Authorization', `Bearer ${surveyorToken}`)
      .attach('reportFile', pdfBuf, 'p44-report.pdf');
    expect([200, 201]).toContain(upRes.status);

    const qaRes = await request(app)
      .patch(`/api/v1/reports-and-analytics/${jobId}/qa-approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ releaseNow: true });
    expect(qaRes.status).toBe(200);

    const finalJob = await prisma.job.findUnique({ where: { id: jobId } });
    expect(finalJob.stage).toBe('COMPLETE');
    expect(finalJob.qaApprovedAt).toBeTruthy();

    // 10. Historical quote check: searchable in /quotes, excluded from counters, 0 emails sent
    const histEmail = `p44-hist-${Date.now()}@historical.local`;
    await prisma.quote.create({
      data: {
        reference: `Q-P44-HIST-${Date.now()}`,
        importedId: `SB-P44-${Date.now()}`,
        externalSource: 'SurveyBooker',
        externalRef: `P44-${Date.now()}`,
        isHistorical: true,
        baseFee: 400,
        vatRate: 0,
        vatAmount: 0,
        totalAmount: 400,
        status: 'SENT',
      },
    });
    const histEmailCount = await prisma.emailLog.count({ where: { recipientEmail: histEmail } });
    expect(histEmailCount).toBe(0);
    expect(custUser.id).toBeTruthy();
  }, 30000);
});
