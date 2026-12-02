import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { STORAGE_ROOT, ensureDir, toRelativeStoragePath } from '../src/utils/fileStorage.js';
import {
  PROTECTED_ATTACHMENTS_DIR,
  WELCOME_TEMPLATES_DIR,
  renderWelcomeEmailForService,
  sendStage1WelcomeEmail,
} from '../src/services/twoStageEmailService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function stripHtmlToText(html = '') {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&rsquo;|&#39;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMdText(mdText = '') {
  return String(mdText)
    .replace(/\u00ad|\uFFFD/g, '-')
    .replace(/–|-/g, '-')
    .replace(/^#.*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('P84: Service-Specific Welcome Emails, Verbatim PDF Match, Buttons, Attachments & Send Rules', () => {
  let adminToken;
  const createdAttachmentIds = [];
  const createdFilePaths = [];

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p84-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P84 Admin',
        email: 'p84-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'TestPass123!' });
    adminToken = loginRes.body.data.token;
  });

  afterAll(async () => {
    if (createdAttachmentIds.length > 0) {
      await prisma.stageEmailAttachment.deleteMany({
        where: { id: { in: createdAttachmentIds } },
      });
    }
    for (const fp of createdFilePaths) {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
  });

  async function seedSampleAttachment(slug, filename) {
    const dir = path.join(PROTECTED_ATTACHMENTS_DIR, slug);
    ensureDir(dir);
    const absPath = path.join(dir, `${Date.now()}-${filename}`);
    fs.writeFileSync(absPath, Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF'));
    createdFilePaths.push(absPath);
    const rec = await prisma.stageEmailAttachment.create({
      data: {
        serviceSlug: slug,
        originalName: filename,
        storedName: path.basename(absPath),
        storagePath: toRelativeStoragePath(absPath),
        sizeBytes: 64,
        mimeType: 'application/pdf',
      },
    });
    createdAttachmentIds.push(rec.id);
    return rec;
  }

  it('renders all 4 service welcome emails matching verbatim PDF text, subjects, buttons, signature & logos', async () => {
    const cases = [
      {
        slug: 'valuation',
        mdFile: 'valuation.md',
        expectedSubject: 'Your RICS Red Book Valuation | 10 High Street, Ealing, W5 2AA',
        keyPhrases: [
          'About NJS Property Group',
          'What to expect',
          'as soon as 24 hours after instruction',
          '3-5 working days',
          'Confirming the instruction:',
        ],
      },
      {
        slug: 'damp',
        mdFile: 'damp.md',
        expectedSubject: 'Your Damp Survey | 10 High Street, Ealing, W5 2AA',
        keyPhrases: [
          'About NJS Property Group',
          'What does a Damp Survey include?',
          'How the process works',
          '3-5 working days',
        ],
      },
      {
        slug: 'snagging',
        mdFile: 'snagging.md',
        expectedSubject: 'Your Snagging Inspection | 10 High Street, Ealing, W5 2AA',
        keyPhrases: [
          'About NJS Property Group',
          'What does a Snagging inspection include?',
          'How the process works',
          'price-match a comparable quotation',
        ],
      },
      {
        slug: 'expert-witness',
        mdFile: 'expert-witness.md',
        expectedSubject: 'Expert Witness Enquiry | 10 High Street, Ealing, W5 2AA',
        keyPhrases: [
          'About NJS Property Group',
          'Before we accept instructions',
          'How the process works',
          'suitably anonymised sample expert witness report',
        ],
      },
    ];

    for (const c of cases) {
      const mdPath = path.join(WELCOME_TEMPLATES_DIR, c.mdFile);
      const mdRaw = fs.readFileSync(mdPath, 'utf8');
      const mdNorm = normalizeMdText(mdRaw);

      const rendered = await renderWelcomeEmailForService({
        serviceSlug: c.slug,
        lead: {
          clientName: 'Taylor Swift',
          propertyAddress: '10 High Street, Ealing',
          postcode: 'W5 2AA',
        },
        user: {
          id: 999,
          email: 'taylor@example.com',
          name: 'Taylor Swift',
          status: 'PENDING',
        },
        attachments: c.slug === 'expert-witness' ? [] : [{ filename: `${c.slug}-sample.pdf`, content: Buffer.from('%PDF-') }],
      });

      expect(rendered.subject).toBe(c.expectedSubject);
      expect(rendered.fullHtml).not.toMatch(/\{\{[^}]+\}\}/);
      expect(rendered.fullHtml).not.toMatch(/\[Customer First Name\]|\[Property Address\]|\[ACTIVATE CUSTOMER ACCOUNT\]/i);

      // Buttons
      expect(rendered.fullHtml).toContain('Activate Customer Account');
      expect(rendered.fullHtml).toContain('/activate?token=');
      expect(rendered.fullHtml).toContain('Login to Book');
      expect(rendered.fullHtml).toContain('/login?redirect=%2Fcustomer%2Fquotations');

      // Shared signature & footer logos (no EWI placeholder)
      expect(rendered.fullHtml).toContain('NATASHA SHERGILL');
      expect(rendered.fullHtml).toContain('AssocRICS, LLB Hons, MEWI, MCIOB, MRPSA');
      expect(rendered.fullHtml).toContain('COMPANY DIRECTOR');
      expect(rendered.fullHtml).toContain('ciob-logo.png');
      expect(rendered.fullHtml).toContain('rics-regulated-logo.jpeg');
      expect(rendered.fullHtml).toContain('rpsa-logo.png');
      expect(rendered.fullHtml).not.toContain('expert-witness-institute');

      // Verbatim text check against normalized PDF text
      const renderedText = stripHtmlToText(rendered.fullHtml).replace(/–/g, '-');
      for (const phrase of c.keyPhrases) {
        expect(renderedText).toContain(phrase);
        expect(mdNorm).toContain(phrase);
      }
    }

    // Empty propertyAddress fallback ("your enquiry")
    const emptyAddr = await renderWelcomeEmailForService({
      serviceSlug: 'valuation',
      lead: { clientName: 'Sam', propertyAddress: '', postcode: 'N/A' },
      user: { id: 998, email: 'sam@example.com', name: 'Sam', status: 'PENDING' },
      attachments: [],
    });
    expect(emptyAddr.subject).toBe('Your RICS Red Book Valuation | your enquiry');
  });

  it('omits activation button and shows login-only text for ACTIVE customer accounts', async () => {
    const rendered = await renderWelcomeEmailForService({
      serviceSlug: 'snagging',
      lead: { clientName: 'Active User', propertyAddress: '22 Baker St', postcode: 'NW1 6XE' },
      user: { id: 997, email: 'active@example.com', name: 'Active User', status: 'ACTIVE' },
      attachments: [],
    });

    expect(rendered.isActive).toBe(true);
    expect(rendered.fullHtml).not.toContain('Activate Customer Account');
    expect(rendered.fullHtml).not.toContain('/activate?token=');
    expect(rendered.fullHtml).toContain('Login to Book');
    expect(rendered.fullHtml).toContain('log in to your secure client portal');
  });

  it('attaches exact service-specific sample report PDF and handles missing attachment gracefully with warning', async () => {
    // Ensure clean slate for valuation & damp in test DB
    await prisma.stageEmailAttachment.deleteMany({ where: { serviceSlug: { in: ['valuation', 'damp', 'snagging'] } } });

    // 1. Missing attachment case for valuation
    const emailMissing = `p84-missing-${Date.now()}@example.com`;
    const missingLead = await prisma.lead.create({
      data: {
        reference: `LD-P84-MISS-${Date.now()}`,
        clientName: 'Missing Att',
        clientEmail: emailMissing,
        propertyAddress: '5 Oak Road',
        postcode: 'W5 1AA',
        serviceType: 'RICS Red Book Valuation',
      },
    });

    const missRes = await sendStage1WelcomeEmail({ lead: missingLead });
    expect(missRes.sent || missRes.loggedFallback).toBe(true);
    expect(missRes.missingAttachment).toBe(true);
    expect(missRes.attachmentsCount).toBe(0);

    const missLog = await prisma.emailLog.findFirst({
      where: { recipientEmail: emailMissing, templateKey: 'STAGE_1_WELCOME_VALUATION' },
    });
    expect(missLog).toBeTruthy();
    expect(missLog.htmlBody).not.toContain("We've attached a sample");
    expect(missLog.errorMessage).toContain('Sample report PDF missing');

    const missAdminNotif = await prisma.notification.findFirst({
      where: { title: { contains: 'Missing sample report attachment' } },
      orderBy: { id: 'desc' },
    });
    expect(missAdminNotif).toBeTruthy();

    // 2. Seed service-specific attachments and verify exact match (no cross-service bleed)
    await seedSampleAttachment('valuation', 'NJS-Sample-Valuation.pdf');
    await seedSampleAttachment('damp', 'NJS-Sample-Damp.pdf');

    const valRendered = await renderWelcomeEmailForService({
      serviceSlug: 'valuation',
      lead: { clientName: 'Val Client', propertyAddress: '1 Elm Rd', postcode: 'W5 1AB' },
      user: { id: 996, email: 'val@example.com', name: 'Val Client', status: 'PENDING' },
    });
    expect(valRendered.attachments.map((a) => a.filename)).toEqual(['NJS-Sample-Valuation.pdf']);
    expect(valRendered.bodyHtml).toContain("We've attached a sample valuation report");

    const dampRendered = await renderWelcomeEmailForService({
      serviceSlug: 'damp',
      lead: { clientName: 'Damp Client', propertyAddress: '2 Elm Rd', postcode: 'W5 1AB' },
      user: { id: 995, email: 'damp@example.com', name: 'Damp Client', status: 'PENDING' },
    });
    expect(dampRendered.attachments.map((a) => a.filename)).toEqual(['NJS-Sample-Damp.pdf']);
    expect(dampRendered.bodyHtml).toContain("We've attached a sample damp survey report");
  });

  it('skips auto-send for unmapped services (Level 2/3) with admin task, and allows manual one-off send', async () => {
    const email = `p84-l2-${Date.now()}@example.com`;
    const res = await request(app).post('/api/v1/public/enquiries').send({
      customerName: 'Level Two Client',
      customerEmail: email,
      customerPhone: '07700900401',
      propertyAddress: '12 Pine Close',
      propertyPostcode: 'W5 2CC',
      serviceName: 'RICS Level 2 Home Survey',
    });
    expect(res.status).toBe(201);

    const lead = await prisma.lead.findFirst({ where: { clientEmail: email } });
    expect(lead).toBeTruthy();

    const logs = await prisma.emailLog.findMany({ where: { recipientEmail: email } });
    expect(logs).toHaveLength(0);

    const taskNotif = await prisma.notification.findFirst({
      where: { title: { contains: 'Welcome email template missing for' } },
      orderBy: { id: 'desc' },
    });
    expect(taskNotif).toBeTruthy();

    // Admin can trigger one-off manual welcome email
    const manualRes = await request(app)
      .post('/api/v1/settings/stage-templates/manual-welcome')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ leadId: lead.id, serviceSlug: 'valuation' });
    expect(manualRes.status).toBe(200);
    expect(manualRes.body.data.sent || manualRes.body.data.loggedFallback).toBe(true);
  });

  it('sends exactly ONE customer email per public quote enquiry and suppresses historical / LSD test / back-office leads unless ticked', async () => {
    const pubEmail = `p84-pubq-${Date.now()}@example.com`;
    const pubRes = await request(app).post('/api/v1/public/quote-accept').send({
      customerName: 'Public Quote Client',
      customerEmail: pubEmail,
      customerPhone: '07700900402',
      propertyAddress: '99 High Road',
      postcode: 'W5 5AA',
      serviceType: 'Snagging Inspection',
      propertyType: 'flat',
      bedrooms: 2,
    });
    expect(pubRes.status).toBe(201);

    let pubLogs = [];
    for (let i = 0; i < 20; i += 1) {
      pubLogs = await prisma.emailLog.findMany({ where: { recipientEmail: pubEmail } });
      if (pubLogs.length > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(pubLogs).toHaveLength(1);
    expect(pubLogs[0].templateKey).toBe('STAGE_1_WELCOME_SNAGGING');

    // LSD test mode skipped
    const testLead = await prisma.lead.create({
      data: {
        reference: `LD-P84-TEST-${Date.now()}`,
        clientName: 'Test Mode Lead',
        clientEmail: `p84-lsdtest-${Date.now()}@example.com`,
        propertyAddress: '1 Test Way',
        postcode: 'W5 1AA',
        serviceType: 'Damp Survey',
        isTestLead: true,
      },
    });
    const testRes = await sendStage1WelcomeEmail({ lead: testLead });
    expect(testRes.skipped).toBe(true);

    // Admin back-office lead creation does NOT send welcome email unless sendWelcomeEmail: true
    const crmEmail = `p84-crm-${Date.now()}@example.com`;
    const crmRes = await request(app)
      .post('/api/v1/crm-and-leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientName: 'Back Office Lead',
        clientEmail: crmEmail,
        propertyAddress: '55 Admin Ave',
        postcode: 'W5 5BB',
        serviceType: 'Damp Survey',
      });
    expect(crmRes.status).toBe(201);
    const crmLogs = await prisma.emailLog.findMany({ where: { recipientEmail: crmEmail } });
    expect(crmLogs).toHaveLength(0);

    const crmEmailTicked = `p84-crm-tick-${Date.now()}@example.com`;
    const crmResTicked = await request(app)
      .post('/api/v1/crm-and-leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientName: 'Back Office Ticked',
        clientEmail: crmEmailTicked,
        propertyAddress: '56 Admin Ave',
        postcode: 'W5 5BB',
        serviceType: 'Damp Survey',
        sendWelcomeEmail: true,
      });
    expect(crmResTicked.status).toBe(201);
    const crmLogsTicked = await prisma.emailLog.findMany({ where: { recipientEmail: crmEmailTicked } });
    expect(crmLogsTicked).toHaveLength(1);
    expect(crmLogsTicked[0].templateKey).toBe('STAGE_1_WELCOME_DAMP');
  });
});
