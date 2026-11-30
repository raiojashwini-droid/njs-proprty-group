import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { prisma } from '../src/config/db.js';
import * as emailService from '../src/services/emailService.js';
import { runSurveyBookerImport, rollbackImportBatch } from '../scripts/import_surveybooker.js';
import { DASHBOARD_COUNTER_WHERE } from '../src/utils/dashboardDefinitions.js';

describe('P38: SurveyBooker Importer (2,000-Row Fixture, Idempotency, Rollback, Zero Emails/Users)', () => {
  let tmpCsvPath;
  let createdBatchId = null;

  beforeAll(() => {
    tmpCsvPath = path.join(os.tmpdir(), `sb-fixture-2000-${Date.now()}.csv`);
    const lines = [
      'Survey ID,Your ID,Name,Email,Phone,Address,Postcode,Survey Type,Fee,VAT,Total,Status,Date,Company',
    ];
    const ts = Date.now();
    for (let i = 1; i <= 2000; i += 1) {
      const status = i % 10 === 0 ? 'Weird Legacy Status' : i % 3 === 0 ? 'Terms Submitted' : 'Viewed';
      const addr = i % 20 === 0 ? `Client ${i}` : `${i} High Street, Ealing`;
      lines.push(
        `SB-${ts}-${i},YOUR-${i},Client ${i},sb-client-${ts}-${i}@example.com,07700900001,"${addr}",W5 2AA,RICS Level 2 Home Survey,500.00,100.00,600.00,${status},15/06/2025,P38 Test Agency`
      );
    }
    fs.writeFileSync(tmpCsvPath, lines.join('\n'), 'utf8');
  });

  afterAll(async () => {
    try {
      if (createdBatchId) {
        await rollbackImportBatch(createdBatchId);
      }
      if (tmpCsvPath && fs.existsSync(tmpCsvPath)) {
        fs.unlinkSync(tmpCsvPath);
      }
    } catch {
      // ignore cleanup
    }
  });

  it('inspects, dry-runs, commits 2,000 rows, stays idempotent, sends 0 emails/users, and rolls back cleanly', async () => {
    const userCountBefore = await prisma.user.count();
    const emailLogBefore = await prisma.emailLog.count();
    const counterBefore = await prisma.lead.count({ where: DASHBOARD_COUNTER_WHERE['not-viewed'].where });

    const resendSpy = vi.spyOn(emailService, 'getResend');

    // 1. Inspect mode masks PII
    const inspectRes = await runSurveyBookerImport({ filePath: tmpCsvPath, mode: 'inspect' });
    expect(inspectRes.totalRows).toBe(2000);
    expect(inspectRes.samples).toHaveLength(5);
    expect(inspectRes.samples[0].Email).toContain('***@');

    // 2. Dry-run writes nothing
    const dryRes = await runSurveyBookerImport({ filePath: tmpCsvPath, mode: 'dry-run' });
    expect(dryRes.totalRows).toBe(2000);
    expect(dryRes.insertedCount).toBe(2000);
    expect(dryRes.warningCount).toBeGreaterThan(0);

    // 3. Commit imports 2,000 rows in 500-row batches
    const commitRes = await runSurveyBookerImport({ filePath: tmpCsvPath, mode: 'commit' });
    createdBatchId = commitRes.batchId;
    expect(commitRes.batchId).toBeTruthy();
    expect(commitRes.insertedCount).toBe(2000);

    // Zero User accounts created & zero emails sent
    const userCountAfter = await prisma.user.count();
    const emailLogAfter = await prisma.emailLog.count();
    expect(userCountAfter).toBe(userCountBefore);
    expect(emailLogAfter).toBe(emailLogBefore);
    expect(resendSpy).not.toHaveBeenCalled();

    // Dashboard counters MUST NOT include historical rows
    const counterAfter = await prisma.lead.count({ where: DASHBOARD_COUNTER_WHERE['not-viewed'].where });
    expect(counterAfter).toBe(counterBefore);

    // 4. Second run is strictly idempotent (0 inserted, 2000 skipped)
    const secondRun = await runSurveyBookerImport({ filePath: tmpCsvPath, mode: 'commit' });
    expect(secondRun.insertedCount).toBe(0);
    expect(secondRun.skippedCount).toBe(2000);

    // 5. Rollback removes only that batch
    const rb = await rollbackImportBatch(commitRes.batchId);
    expect(rb.quotesDeleted).toBe(2000);
    expect(rb.jobsDeleted).toBe(2000);
    expect(rb.leadsDeleted).toBe(2000);
    createdBatchId = null;

    resendSpy.mockRestore();
  }, 60000);
});
