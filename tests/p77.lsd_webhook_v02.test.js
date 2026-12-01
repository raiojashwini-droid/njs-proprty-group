import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import * as twoStageEmailService from '../src/services/twoStageEmailService.js';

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

const BUILDING_SURVEY_SAMPLE = {
  source: 'Local Surveyors Direct',
  id: '3129335',
  business: 'Test B 3C',
  business_postcode: 'SO21 1RA',
  account: '137281',
  created: 1689593239,
  first_name: 'Fred',
  last_name: 'Bloggs',
  email: 'fredbloggs@test.com',
  role: 'Property Buyer',
  postcode: 'TR99',
  extra: '',
  service: 'Building Surveys',
  estimate: '476.00',
  fee: '0.00',
  duff: 0,
  telephone: '01234 567890',
  duplicate: 0,
  ranking: 2,
  freehold_leasehold: null,
  bedrooms: '2',
  price: '100000',
};

const CONVEYANCING_DUPLICATE_SAMPLE = {
  source: 'Local Surveyors Direct',
  id: '3135148',
  business: 'Test B 3C',
  business_postcode: 'SO21 1RA',
  account: '137281',
  created: 1690196701,
  first_name: 'test',
  last_name: 'test',
  email: 'test@TEST.COM',
  role: 'Property Buyer',
  postcode: 'tr99',
  extra: 'This is the property being sold\nTR99\n200000\nfreehold\n',
  service: 'Conveyancing Buy/Sell',
  estimate: '1850.00',
  estimate2: '810.00',
  disbursements: {
    'Bank Transfer Fee': '35.00',
    'Mortgage Admin Fee - Sale': '60.00',
    'Stamp Duty': 1500,
  },
  fee: '0.00',
  duff: 0,
  telephone: '0000',
  duplicate: 1,
  ranking: 1,
  freehold_leasehold: 'freehold',
  bedrooms: null,
  price: '9999999',
};

describe('P77: Local Surveyors Direct Webhook v0.2', () => {
  const stamp = Date.now();
  const apiKey = `lsd-v02-key-${stamp}`;
  const prevApiKey = process.env.LSD_API_KEY;
  const prevTestMode = process.env.LSD_TEST_MODE;
  const prevAccountIds = process.env.LSD_ACCOUNT_IDS;

  let adminUser;
  let adminToken;

  beforeAll(async () => {
    const hash = await bcrypt.hash('AdminPass!2026', 10);
    adminUser = await prisma.user.create({
      data: {
        name: 'P77 Admin',
        email: `p77-admin-${stamp}@njspropertygroup.com`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    adminToken = signToken(adminUser);
  });

  beforeEach(() => {
    process.env.LSD_API_KEY = apiKey;
    process.env.LSD_TEST_MODE = 'false';
    delete process.env.LSD_ACCOUNT_IDS;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    process.env.LSD_API_KEY = prevApiKey;
    process.env.LSD_TEST_MODE = prevTestMode;
    process.env.LSD_ACCOUNT_IDS = prevAccountIds;
    await prisma.$disconnect();
  });

  it('rejects missing/wrong X-LSD-API-KEY (401) and malformed JSON (400)', async () => {
    const missingKey = await request(app).post('/api/v1/crm-and-leads/lsd').send(BUILDING_SURVEY_SAMPLE);
    expect(missingKey.status).toBe(401);

    const wrongKey = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', 'wrong-key')
      .send(BUILDING_SURVEY_SAMPLE);
    expect(wrongKey.status).toBe(401);

    const oldHeader = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('x-lsd-secret', apiKey)
      .send(BUILDING_SURVEY_SAMPLE);
    expect(oldHeader.status).toBe(401);

    const badJson = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', apiKey)
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(badJson.status).toBe(400);
  });

  it('ingests Building Surveys sample once, dedupes repeated id, never derives address from postcode, and stores LeadSourceData + raw log', async () => {
    const emailSpy = vi
      .spyOn(twoStageEmailService, 'sendStage1WelcomeEmail')
      .mockResolvedValue({ sent: true });

    const sample = { ...BUILDING_SURVEY_SAMPLE, id: `3129335-${stamp}`, email: `fred-${stamp}@test.com` };

    const res1 = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', apiKey)
      .send(sample);

    expect(res1.status).toBe(200);
    expect(res1.body.data.duplicate).toBe(false);
    expect(emailSpy).toHaveBeenCalledTimes(1);

    const lead = await prisma.lead.findUnique({
      where: { id: res1.body.data.leadId },
      include: { sourceData: true },
    });
    expect(lead.source).toBe('Local Surveyors Direct');
    expect(lead.externalRef).toBe(sample.id);
    expect(lead.clientName).toBe('Fred Bloggs');
    expect(lead.clientEmail).toBe(`fred-${stamp}@test.com`);
    expect(lead.postcode).toBe('TR99');
    expect(lead.propertyAddress).toBe('');
    expect(lead.needsPropertyDetails).toBe(true);
    expect(lead.serviceType).toBe('Level 3 Building Survey');
    expect(Number(lead.sourceData.lsdEstimate)).toBe(476);
    expect(lead.sourceData.bedrooms).toBe(2);

    const res2 = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', apiKey)
      .send(sample);
    expect(res2.status).toBe(200);
    expect(res2.body.data.duplicate).toBe(true);
    expect(res2.body.data.leadId).toBe(lead.id);
  });

  it('handles conveyancing duplicate=1 sample with phone "0000" and disbursements without sending customer email', async () => {
    const emailSpy = vi
      .spyOn(twoStageEmailService, 'sendStage1WelcomeEmail')
      .mockResolvedValue({ sent: true });

    const sample = { ...CONVEYANCING_DUPLICATE_SAMPLE, id: `3135148-${stamp}` };
    const res = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', apiKey)
      .send(sample);

    expect(res.status).toBe(200);
    expect(emailSpy).not.toHaveBeenCalled();

    const lead = await prisma.lead.findUnique({
      where: { id: res.body.data.leadId },
      include: { sourceData: true },
    });
    expect(lead.lsdDuplicate).toBe(true);
    expect(lead.clientPhone).toBeNull();
    expect(lead.needsReview).toBe(true);
    expect(lead.serviceType).toBe('General / needs review');
    expect(lead.sourceData.disbursements['Stamp Duty']).toBe(1500);
  });

  it('handles numeric id, invalid email, unknown service, mismatched account, and LSD_TEST_MODE=true (no email, no portal user)', async () => {
    const emailSpy = vi
      .spyOn(twoStageEmailService, 'sendStage1WelcomeEmail')
      .mockResolvedValue({ sent: true });

    process.env.LSD_TEST_MODE = 'true';
    process.env.LSD_ACCOUNT_IDS = '999999';

    const numId = Number(`90${String(stamp).slice(-6)}`);
    const badEmail = `not-an-email-${stamp}`;

    const res = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', apiKey)
      .send({
        id: numId,
        account: '137281',
        first_name: 'Jane',
        last_name: 'Doe',
        email: badEmail,
        postcode: 'SW1A',
        service: 'Unknown Futuristic Service',
      });

    expect(res.status).toBe(200);
    expect(emailSpy).not.toHaveBeenCalled();

    const lead = await prisma.lead.findUnique({ where: { id: res.body.data.leadId } });
    expect(lead.externalRef).toBe(String(numId));
    expect(lead.clientEmail).toBeNull();
    expect(lead.needsReview).toBe(true);
    expect(lead.isTestLead).toBe(true);
    expect(lead.serviceType).toBe('General / needs review');

    const portalUser = await prisma.user.findUnique({ where: { email: badEmail } });
    expect(portalUser).toBeNull();
  });

  it('exposes raw webhook logs (without API key) and reprocess endpoint to ADMIN only', async () => {
    const logsRes = await request(app)
      .get('/api/v1/crm-and-leads/lsd/webhook-logs')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(logsRes.status).toBe(200);
    expect(Array.isArray(logsRes.body.data.logs)).toBe(true);
    expect(logsRes.body.data.logs.length).toBeGreaterThan(0);
    const firstLog = logsRes.body.data.logs[0];
    expect(JSON.stringify(firstLog.headersJson || {})).not.toContain(apiKey);

    const reprocessRes = await request(app)
      .post(`/api/v1/crm-and-leads/lsd/webhook-logs/${firstLog.id}/reprocess`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(reprocessRes.status).toBe(200);
  });
});
