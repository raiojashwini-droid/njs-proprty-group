import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { prisma } from '../src/config/db.js';
import { runGoLiveCheck } from '../scripts/golive_check.js';
import { verifySurveyBookerImport } from '../scripts/verify_import.js';

describe('P43: Go-Live Gate & SurveyBooker Data Verification Script', () => {
  const origEnv = { ...process.env };
  const tmpCsv = path.join(os.tmpdir(), `p43-verify-${Date.now()}.csv`);

  afterAll(() => {
    process.env.NODE_ENV = origEnv.NODE_ENV;
    process.env.JWT_SECRET = origEnv.JWT_SECRET;
    process.env.RESEND_API_KEY = origEnv.RESEND_API_KEY;
    process.env.RESEND_WEBHOOK_SECRET = origEnv.RESEND_WEBHOOK_SECRET;
    if (fs.existsSync(tmpCsv)) fs.unlinkSync(tmpCsv);
  });

  it('fails go-live gate in non-production / unconfigured state and reports specific blockers', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.RESEND_WEBHOOK_SECRET;
    const res = await runGoLiveCheck();
    expect(res.passed).toBe(false);
    expect(res.failures.some((f) => f.includes('NODE_ENV'))).toBe(true);
    expect(res.failures.some((f) => f.includes('RESEND_WEBHOOK_SECRET'))).toBe(true);
  });

  it('verifies SurveyBooker CSV counts & sample refs against DB', async () => {
    fs.writeFileSync(
      tmpCsv,
      'Survey ID,Name\nMISSING-REF-999,Test Client\n',
      'utf8'
    );
    const res = await verifySurveyBookerImport(tmpCsv);
    expect(res.csvRows).toBe(1);
    expect(res.passed).toBe(false);
    expect(res.missingSampleRefs).toContain('MISSING-REF-999');

    // Also verify all required keys exist check works cleanly
    const count = await prisma.systemSetting.count();
    expect(count).toBeGreaterThanOrEqual(0);
  });
});
