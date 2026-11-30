import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('P48: UAT Plan, Issues Template, Requirements Sign-Off, Cutover Runbook & Staging Seed', () => {
  it('provides complete UAT_PLAN.md covering all 19 client test scripts and fix process', () => {
    const uatPath = path.join(REPO_ROOT, 'docs/UAT_PLAN.md');
    expect(fs.existsSync(uatPath)).toBe(true);
    const text = fs.readFileSync(uatPath, 'utf8');
    for (let i = 1; i <= 19; i++) {
      const id = `UAT-${String(i).padStart(2, '0')}`;
      expect(text).toContain(id);
    }
    expect(text).toContain('Pass');
    expect(text).toContain('Fail');
    expect(text).toContain('failing automated test');
  });

  it('provides UAT_ISSUES_TEMPLATE.md with Blocker/Major/Minor severity and SLA targets', () => {
    const issPath = path.join(REPO_ROOT, 'docs/UAT_ISSUES_TEMPLATE.md');
    expect(fs.existsSync(issPath)).toBe(true);
    const text = fs.readFileSync(issPath, 'utf8');
    expect(text).toContain('Blocker');
    expect(text).toContain('Same day');
    expect(text).toContain('Major');
    expect(text).toContain('2 days');
    expect(text).toContain('Minor');
    expect(text).toContain('Batched');
  });

  it('provides REQUIREMENTS_SIGNOFF.md with Done, Needs client data, and Phase 2 labels', () => {
    const signPath = path.join(REPO_ROOT, 'docs/REQUIREMENTS_SIGNOFF.md');
    expect(fs.existsSync(signPath)).toBe(true);
    const text = fs.readFileSync(signPath, 'utf8');
    expect(text).toContain('**Done**');
    expect(text).toContain('**Needs client data**');
    expect(text).toContain('**Phase 2**');
    expect(text).toContain('Client Tick & Date');
  });

  it('extends CUTOVER_RUNBOOK.md with Go-Live Day Runbook and Post-Launch Week Checklist', () => {
    const runPath = path.join(REPO_ROOT, 'docs/CUTOVER_RUNBOOK.md');
    const text = fs.readFileSync(runPath, 'utf8');
    expect(text).toContain('Go-Live Day Runbook');
    expect(text).toContain('Post-Launch Week Checklist');
    expect(text).toContain('Rollback Criteria');
  });

  it('provides seed_staging.js without hardcoded passwords and git-ignored private handover note', () => {
    const seedPath = path.join(REPO_ROOT, 'backend/scripts/seed_staging.js');
    expect(fs.existsSync(seedPath)).toBe(true);
    const seedText = fs.readFileSync(seedPath, 'utf8');
    expect(seedText).toContain('crypto.randomBytes');
    expect(seedText).toContain('private_staging_handover.txt');

    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toContain('backend/data/private_*');
  });
});
