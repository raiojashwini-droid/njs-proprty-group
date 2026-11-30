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

describe('P19 Quote Engine (RateCards, PricingRules, Decimal VAT, Manual Review & Anti-Tampering)', () => {
  const suffix = Date.now();
  const createdCardIds = [];
  const createdRuleIds = [];
  const createdLeadIds = [];
  const createdJobIds = [];
  let adminUser;
  let customerUser;
  let adminToken;
  let customerToken;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP19Pass!99', 10);
    adminUser = await prisma.user.create({
      data: { name: 'P19 Admin', email: `p19-admin-${suffix}@test.local`, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P19 Cust', email: `p19-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);
  });

  afterAll(async () => {
    await prisma.systemSetting.deleteMany({ where: { key: 'coverage_postcode_prefixes' } });
    if (createdJobIds.length) {
      await prisma.auditLog.deleteMany({ where: { jobId: { in: createdJobIds } } });
      await prisma.invoice.deleteMany({ where: { jobId: { in: createdJobIds } } });
      await prisma.term.deleteMany({ where: { jobId: { in: createdJobIds } } });
      await prisma.quote.deleteMany({ where: { jobId: { in: createdJobIds } } });
      await prisma.job.deleteMany({ where: { id: { in: createdJobIds } } });
    }
    if (createdLeadIds.length) {
      await prisma.lead.deleteMany({ where: { id: { in: createdLeadIds } } });
    }
    if (createdRuleIds.length) {
      await prisma.pricingRule.deleteMany({ where: { id: { in: createdRuleIds } } });
    }
    if (createdCardIds.length) {
      await prisma.rateCard.deleteMany({ where: { id: { in: createdCardIds } } });
    }
    await prisma.user.deleteMany({
      where: { email: { in: [`p19-admin-${suffix}@test.local`, `p19-cust-${suffix}@test.local`, `p19-accept-${suffix}@test.local`, `p19-mr-${suffix}@test.local`] } },
    });
  });

  it('enforces ADMIN auth on rate cards, computes Decimal VAT + surcharges, and reflects rate card updates immediately', async () => {
    const unauth = await request(app).get('/api/v1/settings/rate-cards');
    expect(unauth.status).toBe(401);

    const custForbidden = await request(app)
      .post('/api/v1/settings/rate-cards')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ service: 'RICS Level 2 Home Survey', baseFee: 500 });
    expect(custForbidden.status).toBe(403);

    // Create RateCard with Decimal precision check: 499.99 + 20% VAT = 599.99
    const cardRes = await request(app)
      .post('/api/v1/settings/rate-cards')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        service: 'RICS Level 2 Home Survey',
        propertyType: 'semi-detached',
        bedroomsMin: 2,
        bedroomsMax: 4,
        baseFee: 499.99,
        inclusions: 'Traffic-light report\nMoisture check',
      });
    expect(cardRes.status).toBe(201);
    const cardId = cardRes.body.data.rateCard.id;
    createdCardIds.push(cardId);

    // Create PricingRule: SW1 postcode prefix +£50.00
    const ruleRes = await request(app)
      .post('/api/v1/settings/pricing-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Central London Supplement',
        ruleType: 'POSTCODE_PREFIX',
        matchValue: 'SW1',
        surchargeType: 'FIXED',
        amount: 50,
      });
    expect(ruleRes.status).toBe(201);
    createdRuleIds.push(ruleRes.body.data.pricingRule.id);

    // Estimate without surcharge (W5)
    const est1 = await request(app)
      .post('/api/v1/public/quote-estimate')
      .send({
        postcode: 'W5 2AA',
        propertyType: 'semi-detached',
        bedrooms: 3,
        serviceType: 'RICS Level 2 Home Survey',
      });
    expect(est1.status).toBe(200);
    expect(est1.body.data.manualReviewRequired).toBe(false);
    expect(est1.body.data.rateCardId).toBe(cardId);
    expect(est1.body.data.priceExclVat).toBe('499.99');
    expect(est1.body.data.vatAmount).toBe('100.00');
    expect(est1.body.data.totalInclVat).toBe('599.99');

    // Estimate with SW1 surcharge (499.99 + 50 = 549.99, VAT 110.00, Total 659.99)
    const est2 = await request(app)
      .post('/api/v1/public/quote-estimate')
      .send({
        postcode: 'SW1A 1AA',
        propertyType: 'semi-detached',
        bedrooms: 3,
        serviceType: 'RICS Level 2 Home Survey',
      });
    expect(est2.status).toBe(200);
    expect(est2.body.data.priceExclVat).toBe('549.99');
    expect(est2.body.data.vatAmount).toBe('110.00');
    expect(est2.body.data.totalInclVat).toBe('659.99');

    // Updating rate card changes public estimate immediately
    const patchRes = await request(app)
      .patch(`/api/v1/settings/rate-cards/${cardId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ baseFee: 600 });
    expect(patchRes.status).toBe(200);

    const est3 = await request(app)
      .post('/api/v1/public/quote-estimate')
      .send({
        postcode: 'W5 2AA',
        propertyType: 'semi-detached',
        bedrooms: 3,
        serviceType: 'RICS Level 2 Home Survey',
      });
    expect(est3.body.data.priceExclVat).toBe('600.00');
    expect(est3.body.data.vatAmount).toBe('120.00');
    expect(est3.body.data.totalInclVat).toBe('720.00');
  });

  it('triggers manualReviewRequired for unmatched rate cards, unusual properties, and outside-coverage postcodes', async () => {
    const unmatched = await request(app)
      .post('/api/v1/public/quote-estimate')
      .send({
        postcode: 'W5 2AA',
        propertyType: 'detached',
        bedrooms: 9,
        serviceType: 'RICS Level 3 Building Survey',
      });
    expect(unmatched.status).toBe(200);
    expect(unmatched.body.data.manualReviewRequired).toBe(true);
    expect(unmatched.body.data.totalInclVat).toBeNull();

    const unusual = await request(app)
      .post('/api/v1/public/quote-estimate')
      .send({
        postcode: 'W5 2AA',
        propertyType: 'semi-detached',
        bedrooms: 3,
        serviceType: 'RICS Level 2 Home Survey',
        unusualProperty: true,
      });
    expect(unusual.status).toBe(200);
    expect(unusual.body.data.manualReviewRequired).toBe(true);

    // Coverage prefix restriction
    await prisma.systemSetting.upsert({
      where: { key: 'coverage_postcode_prefixes' },
      update: { value: 'W5,SW1' },
      create: { key: 'coverage_postcode_prefixes', value: 'W5,SW1', category: 'PRICING' },
    });

    const outside = await request(app)
      .post('/api/v1/public/quote-estimate')
      .send({
        postcode: 'EH1 1YZ',
        propertyType: 'semi-detached',
        bedrooms: 3,
        serviceType: 'RICS Level 2 Home Survey',
      });
    expect(outside.status).toBe(200);
    expect(outside.body.data.manualReviewRequired).toBe(true);
    expect(outside.body.data.reason).toContain('outside our standard');

    await prisma.systemSetting.deleteMany({ where: { key: 'coverage_postcode_prefixes' } });
  });

  it('ignores tampered client prices on quote-accept and creates Lead + Job + Quote snapshot + Term + Invoice', async () => {
    const acceptRes = await request(app)
      .post('/api/v1/public/quote-accept')
      .send({
        customerName: 'P19 Accept Client',
        customerEmail: `p19-accept-${suffix}@test.local`,
        customerPhone: '07700900333',
        propertyAddress: '19 Rate Card Avenue, Ealing',
        postcode: 'W5 2AA',
        propertyType: 'semi-detached',
        bedrooms: 3,
        serviceType: 'RICS Level 2 Home Survey',
        mode: 'accept',
        // Attempted client price tampering:
        baseFee: 1,
        vatAmount: 0,
        totalAmount: 1,
        totalInclVat: 1,
      });

    expect(acceptRes.status).toBe(201);
    expect(acceptRes.body.data.manualReviewRequired).toBe(false);
    expect(acceptRes.body.data.estimate.totalInclVat).toBe('720.00');
    expect(acceptRes.body.data.termId).toBeTruthy();
    expect(acceptRes.body.data.invoiceNumber).toBeTruthy();

    createdLeadIds.push(acceptRes.body.data.leadId);
    createdJobIds.push(acceptRes.body.data.jobId);

    const dbQuote = await prisma.quote.findUnique({ where: { id: acceptRes.body.data.quoteId } });
    expect(Number(dbQuote.baseFee)).toBe(600);
    expect(Number(dbQuote.vatAmount)).toBe(120);
    expect(Number(dbQuote.totalAmount)).toBe(720);
    expect(dbQuote.status).toBe('ACCEPTED');
    expect(dbQuote.rateCardId).toBeTruthy();
    expect(dbQuote.calculationBreakdown).toContain('600.00');
  });
});
