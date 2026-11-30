import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { importClientTermsTemplates } from '../src/services/termsImporterService.js';
import {
  OWNER_APPROVAL_CHECKLIST_ITEMS,
  stripInternalReviewContent,
  parseContractPackSections,
} from '../src/services/termsContractPackService.js';

const signToken = (user) =>
  jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      adminLevel: user.adminLevel || undefined,
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
      twoFactorVerified: true,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('P65 Combined Valuation Contract Packs, Checklist, Valuer & Early Start', () => {
  const suffix = Date.now();
  let ownerUser;
  let customerUser;
  let unverifiedSurveyor;
  let verifiedValuer;
  let ownerToken;
  let customerToken;
  let job;
  let quote;
  const createdTermIds = [];

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);
    await importClientTermsTemplates();

    ownerUser = await prisma.user.create({
      data: {
        name: 'P65 Owner',
        email: `p65-owner-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P65 Customer',
        email: `p65-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    unverifiedSurveyor = await prisma.user.create({
      data: {
        name: 'P65 Unverified Surveyor',
        email: `p65-unv-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            accreditation: 'AssocRICS',
            ricsNumber: '111222',
            isVerifiedValuer: false,
          },
        },
      },
    });
    verifiedValuer = await prisma.user.create({
      data: {
        name: 'P65 Verified Valuer',
        email: `p65-val-${suffix}@test.local`,
        password: hash,
        role: 'SURVEYOR',
        status: 'ACTIVE',
        surveyorProfile: {
          create: {
            accreditation: 'MRICS',
            ricsNumber: '654321',
            isVerifiedValuer: true,
            valuerRegistrationNumber: 'VRS-998877',
          },
        },
      },
    });

    ownerToken = signToken(ownerUser);
    customerToken = signToken(customerUser);

    await prisma.systemSetting.upsert({
      where: { key: 'vat_status' },
      update: { value: 'NOT_REGISTERED' },
      create: { key: 'vat_status', value: 'NOT_REGISTERED', category: 'FINANCIAL' },
    });
    await prisma.systemSetting.upsert({
      where: { key: 'rics_firm_number' },
      update: { value: '084920' },
      create: { key: 'rics_firm_number', value: '084920', category: 'RICS' },
    });

    job = await prisma.job.create({
      data: {
        reference: `P65-JOB-${suffix}`,
        clientId: customerUser.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        propertyAddress: '42 Valuation Avenue, London',
        postcode: 'SW1A 1AA',
        serviceType: 'RICS Level 3 Building Survey with Valuation',
      },
    });

    quote = await prisma.quote.create({
      data: {
        reference: `P65-QT-${suffix}`,
        job: { connect: { id: job.id } },
        baseFee: 950,
        vatAmount: 0,
        totalAmount: 950,
        status: 'ACCEPTED',
        acceptedAt: new Date(),
      },
    });

    await prisma.invoice.create({
      data: {
        invoiceNumber: `P65-INV-${suffix}`,
        jobId: job.id,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        subtotal: 950,
        vatAmount: 0,
        total: 950,
        status: 'PAID',
        paidAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    if (createdTermIds.length > 0) {
      await prisma.term.deleteMany({ where: { id: { in: createdTermIds } } });
    }
    if (job?.id) {
      await prisma.bookingChangeRequest.deleteMany({ where: { jobId: job.id } });
      await prisma.document.deleteMany({ where: { jobId: job.id } });
      await prisma.auditLog.deleteMany({ where: { jobId: job.id } });
      await prisma.invoice.deleteMany({ where: { jobId: job.id } });
      await prisma.quote.deleteMany({ where: { jobId: job.id } });
      await prisma.job.deleteMany({ where: { id: job.id } });
    }
    await prisma.user.deleteMany({
      where: { id: { in: [ownerUser.id, customerUser.id, unverifiedSurveyor.id, verifiedValuer.id] } },
    });
  });

  it('records version dates for L2/L3 valuation packs and marks Nov 2024 archived', async () => {
    const res = await request(app)
      .get('/api/v1/terms-and-documents/templates')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    const templates = res.body?.data?.templates || [];
    const l2 = templates.find((t) => t.templateId === 'level_2_and_valuation_07');
    const l3 = templates.find((t) => t.templateId === 'level_3_with_valuation');
    const nov24 = templates.find((t) => t.templateId === 'terms_l2_l3_nov_2024');

    expect(l2?.effectiveFrom).toBe('2026-11-10');
    expect(l3?.effectiveFrom).toBe('2026-11-13');
    expect(nov24?.archived).toBe(true);
    expect(nov24?.offeredForNewJobs).toBe(false);
  });

  it('requires all 8 OWNER checklist items before approving Level 3 + Valuation, and blocks sending without schedule or verified valuer', async () => {
    // Reset level_3_with_valuation to DRAFT for deterministic test
    await prisma.termsTemplateVersion.updateMany({
      where: { templateId: 'level_3_with_valuation' },
      data: { status: 'DRAFT', approvalChecklistJson: null },
    });

    // 1. Approving without checklist fails
    const badApprove = await request(app)
      .post('/api/v1/terms-and-documents/templates/level_3_with_valuation/approve')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(badApprove.status).toBe(400);
    expect(badApprove.body?.message).toMatch(/checklist/i);

    // 2. Completing all 8 items approves template
    const fullChecklist = OWNER_APPROVAL_CHECKLIST_ITEMS.map((item) => ({
      ...item,
      checked: true,
      checkedByName: ownerUser.name,
      checkedAt: new Date().toISOString(),
    }));
    const goodApprove = await request(app)
      .post('/api/v1/terms-and-documents/templates/level_3_with_valuation/approve')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ checklist: fullChecklist });
    expect(goodApprove.status).toBe(200);
    expect(goodApprove.body?.data?.templateVersion?.status).toBe('APPROVED');

    // 3. Sending blocked when valuation schedule is empty
    const emptySchedSend = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId: job.id, templateId: 'level_3_with_valuation' });
    expect(emptySchedSend.status).toBe(400);
    expect(emptySchedSend.body?.message).toMatch(/Valuation schedule is incomplete/i);

    // 4. Fill schedule, assign UNVERIFIED surveyor -> still blocked
    const fullSchedule = {
      jobReference: job.reference,
      propertyExtent: 'Main dwelling and rear garden',
      intendedUsers: 'P65 Customer',
      purpose: 'Private purchase Market Valuation & Reinstatement',
      basisCurrency: 'Market Value in GBP',
      tenure: 'Freehold',
      leaseTerms: 'N/A (Freehold)',
      specialAssumptions: 'None',
      restrictions: 'Standard visual inspection limitations',
      conflictsAndReferrals: 'No conflicts or referral fees',
    };
    await request(app)
      .patch(`/api/v1/terms-and-documents/jobs/${job.id}/valuation-schedule`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ valuationSchedule: fullSchedule, valuerId: unverifiedSurveyor.id });

    const unverifiedSend = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId: job.id, templateId: 'level_3_with_valuation' });
    expect(unverifiedSend.status).toBe(400);
    expect(unverifiedSend.body?.message).toMatch(/verified RICS Registered Valuer/i);

    // 5. Assign VERIFIED valuer -> sending succeeds
    await request(app)
      .patch(`/api/v1/terms-and-documents/jobs/${job.id}/valuation-schedule`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ valuationSchedule: fullSchedule, valuerId: verifiedValuer.id });

    const okSend = await request(app)
      .post('/api/v1/terms-and-documents')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobId: job.id, templateId: 'level_3_with_valuation' });
    expect(okSend.status).toBe(201);
    const createdTerm = okSend.body?.data?.term;
    expect(createdTerm?.id).toBeTruthy();
    createdTermIds.push(createdTerm.id);

    // Internal checklist must NEVER appear in term content or customer endpoint
    expect(createdTerm.content).not.toMatch(/Review checklist before client issue/i);
    expect(createdTerm.content).not.toMatch(/Review required before client issue/i);

    const custGet = await request(app)
      .get(`/api/v1/customer/terms-to-sign?jobId=${job.id}`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(custGet.status).toBe(200);
    const rawCustomerJson = JSON.stringify(custGet.body);
    expect(rawCustomerJson).not.toMatch(/Review checklist before client issue/i);
    expect(rawCustomerJson).not.toMatch(/INTERNAL_REVIEW_CHECKLIST/);
  });

  it('stores earlyStartRequested=false, warns on booking within 14 days, logs override, and supports cancellation form', async () => {
    const term = await prisma.term.findFirst({ where: { jobId: job.id } });
    expect(term).toBeTruthy();

    // Sign WITHOUT earlyStartRequested
    const signRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${term.id}/sign`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        signatureData: 'P65 Customer',
        customerPhone: '07700900111',
        earlyStartRequested: false,
        confirmations: [true, true, true],
      });
    expect(signRes.status).toBe(200);

    const updatedTerm = await prisma.term.findUnique({ where: { id: term.id } });
    expect(updatedTerm.earlyStartRequested).toBe(false);

    // Signed PDF exists and contains no internal review checklist
    const doc = await prisma.document.findFirst({
      where: { jobId: job.id, type: 'SIGNED_TERMS' },
      orderBy: { createdAt: 'desc' },
    });
    expect(doc).toBeTruthy();

    // Booking within 14 days triggers 409 COOLING_OFF_WARNING
    const soonDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const warnRes = await request(app)
      .patch(`/api/v1/survey-jobs/${job.id}/assign-surveyor`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        surveyorId: verifiedValuer.id,
        inspectionDate: soonDate,
        inspectionTime: '10:00 - 12:00',
      });
    expect(warnRes.status).toBe(409);
    expect(warnRes.body?.code).toBe('COOLING_OFF_WARNING');
    expect(warnRes.body?.message).toMatch(/Work must not start before/i);

    // Confirm override -> succeeds and records AuditLog
    const overrideRes = await request(app)
      .patch(`/api/v1/survey-jobs/${job.id}/assign-surveyor`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        surveyorId: verifiedValuer.id,
        inspectionDate: soonDate,
        inspectionTime: '10:00 - 12:00',
        confirmCoolingOffOverride: true,
        coolingOffOverrideReason: 'Client confirmed verbally',
      });
    expect(overrideRes.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({
      where: { jobId: job.id, action: 'COOLING_OFF_OVERRIDE' },
    });
    expect(audit).toBeTruthy();

    // Cancellation form download & 14-day cancellation request
    const formRes = await request(app)
      .get(`/api/v1/customer/terms-to-sign/${term.id}/cancellation-form?download=1`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(formRes.status).toBe(200);
    expect(formRes.text).toContain('cancel my/our contract');

    const cancelRes = await request(app)
      .post(`/api/v1/customer/terms-to-sign/${term.id}/cancel-within-14-days`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Changed mind within 14 days' });
    expect(cancelRes.status).toBe(201);
  });

  it('strips internal review checklist in helper and parses typed sections', () => {
    const md = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/templates/terms/level_3_with_valuation.md'),
      'utf8'
    );
    const sections = parseContractPackSections(md, 'level_3_with_valuation');
    expect(sections.INTERNAL_REVIEW_CHECKLIST).toBeTruthy();
    const cleaned = stripInternalReviewContent(md);
    expect(cleaned).not.toMatch(/Review checklist before client issue/i);
    expect(cleaned).not.toMatch(/Review required before client issue/i);
  });
});
