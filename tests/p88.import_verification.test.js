import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import * as emailService from '../src/services/emailService.js';
import { runSurveyBookerImport, rollbackImportBatch } from '../scripts/import_surveybooker.js';
import { verifySurveyBookerImport } from '../scripts/verify_import.js';
import { DASHBOARD_COUNTER_WHERE } from '../src/utils/dashboardDefinitions.js';

describe('P88: SurveyBooker Import Verification Report, Mismatch Detection, Sign-Off UI API & Rollback (2,000 rows)', () => {
  let tmpCsvPath;
  let tmpReportsDir;
  let createdBatchId = null;
  let ownerToken;
  const ts = Date.now();

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const owner = await prisma.user.upsert({
      where: { email: 'p88-owner@test.local' },
      update: { password: pwdHash, role: 'ADMIN', adminLevel: 'OWNER', status: 'ACTIVE' },
      create: {
        name: 'P88 Owner',
        email: 'p88-owner@test.local',
        password: pwdHash,
        role: 'ADMIN',
        adminLevel: 'OWNER',
        status: 'ACTIVE',
      },
    });
    ownerToken = (
      await request(app).post('/api/v1/auth/login').send({ email: owner.email, password: 'TestPass123!' })
    ).body.data.token;

    tmpCsvPath = path.join(os.tmpdir(), `sb-p88-2000-${ts}.csv`);
    tmpReportsDir = path.join(os.tmpdir(), `sb-p88-reports-${ts}`);
    const lines = [
      'Survey ID,Your ID,Name,Email,Phone,Address,Postcode,Survey Type,Fee,VAT,Total,Status,Date,Company',
    ];
    for (let i = 1; i <= 2000; i += 1) {
      const status = i % 3 === 0 ? 'Terms Submitted' : 'Viewed';
      lines.push(
        `SB88-${ts}-${i},YR88-${i},Client ${i},p88-${ts}-${i}@example.com,07700900088,"${i} Oak Street, Ealing",W5 2AA,RICS Level 2 Home Survey,500.00,100.00,600.00,${status},15/06/2025,P88 Test Agency`
      );
    }
    fs.writeFileSync(tmpCsvPath, lines.join('\n'), 'utf8');
  });

  afterAll(async () => {
    try {
      if (createdBatchId) await rollbackImportBatch(createdBatchId);
      if (tmpCsvPath && fs.existsSync(tmpCsvPath)) fs.unlinkSync(tmpCsvPath);
      if (tmpReportsDir && fs.existsSync(tmpReportsDir)) fs.rmSync(tmpReportsDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  });

  it('verifies 2,000 imported rows, generates HTML/CSV reports, detects deliberate mismatch, supports spot-check sign-off & rolls back', async () => {
    const userCountBefore = await prisma.user.count();
    const emailLogBefore = await prisma.emailLog.count();
    const counterBefore = await prisma.lead.count({ where: DASHBOARD_COUNTER_WHERE['not-viewed'].where });
    const resendSpy = vi.spyOn(emailService, 'getResend');

    // 1. Commit 2,000 rows
    const commitRes = await runSurveyBookerImport({ filePath: tmpCsvPath, mode: 'commit' });
    createdBatchId = commitRes.batchId;
    expect(commitRes.insertedCount).toBe(2000);

    // Zero users & zero emails & excluded from dashboard counters
    expect(await prisma.user.count()).toBe(userCountBefore);
    expect(await prisma.emailLog.count()).toBe(emailLogBefore);
    expect(resendSpy).not.toHaveBeenCalled();
    expect(await prisma.lead.count({ where: DASHBOARD_COUNTER_WHERE['not-viewed'].where })).toBe(counterBefore);

    // 2. Idempotent re-run
    const rerun = await runSurveyBookerImport({ filePath: tmpCsvPath, mode: 'commit' });
    expect(rerun.insertedCount).toBe(0);
    expect(rerun.skippedCount).toBe(2000);

    // 3. Verify import -> HTML + CSV reports + 100% pass + 25 samples
    const report1 = await verifySurveyBookerImport({
      csvPath: tmpCsvPath,
      batchId: createdBatchId,
      writeReports: true,
      reportsDir: tmpReportsDir,
      sampleSize: 25,
    });
    expect(report1.passed).toBe(true);
    expect(report1.exportRows).toBe(2000);
    expect(report1.dbCounts.quotes).toBe(2000);
    expect(report1.missingIds).toHaveLength(0);
    expect(report1.fieldMismatches).toHaveLength(0);
    expect(report1.samples).toHaveLength(25);
    expect(fs.existsSync(path.join(tmpReportsDir, 'import_verification.html'))).toBe(true);
    expect(fs.existsSync(path.join(tmpReportsDir, 'import_verification.csv'))).toBe(true);

    // 4. Admin Import Report UI endpoints (spot check tick + final accept sign-off)
    const listRes = await request(app)
      .get('/api/v1/settings/import-batches')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.batches.some((b) => b.id === createdBatchId)).toBe(true);

    const apiReportRes = await request(app)
      .get(`/api/v1/settings/import-batches/${createdBatchId}/report`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(apiReportRes.status).toBe(200);
    expect(apiReportRes.body.data.report.samples).toHaveLength(25);

    const sampleRef = apiReportRes.body.data.report.samples[0].externalRef;
    const tickRes = await request(app)
      .patch(`/api/v1/settings/import-batches/${createdBatchId}/sample-verify`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ externalRef: sampleRef, verified: true });
    expect(tickRes.status).toBe(200);
    expect(tickRes.body.data.signOff.verifiedSamples[sampleRef]).toBe(true);

    const acceptRes = await request(app)
      .post(`/api/v1/settings/import-batches/${createdBatchId}/accept`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ notes: 'Spot checked 25 rows' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.signOff.accepted).toBe(true);
    expect(acceptRes.body.data.signOff.acceptedBy).toBe('p88-owner@test.local');

    // 5. Deliberately alter 1 DB row -> verification report MUST detect the mismatch
    const targetQuote = await prisma.quote.findFirst({
      where: { importBatchId: createdBatchId },
      orderBy: { id: 'asc' },
    });
    await prisma.quote.update({
      where: { id: targetQuote.id },
      data: { totalAmount: 999.99 },
    });
    const report2 = await verifySurveyBookerImport({
      csvPath: tmpCsvPath,
      batchId: createdBatchId,
      writeReports: false,
    });
    expect(report2.passed).toBe(false);
    expect(report2.fieldMismatches.some((m) => m.field === 'totalAmount' && m.dbValue === '999.99')).toBe(true);
    expect(report2.feeMonthlyMismatches.length).toBeGreaterThan(0);

    // 6. Rollback removes only that batch
    const rb = await rollbackImportBatch(createdBatchId);
    expect(rb.quotesDeleted).toBe(2000);
    expect(rb.jobsDeleted).toBe(2000);
    expect(rb.leadsDeleted).toBe(2000);
    createdBatchId = null;

    resendSpy.mockRestore();
  }, 90000);
});
