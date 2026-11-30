import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('P49: Plain-English Guides, In-App Help, Screenshots & Final Handover', () => {
  it('provides ADMIN_GUIDE.md covering all 12 office tasks and referencing generated screenshots', () => {
    const guide = fs.readFileSync(path.join(REPO_ROOT, 'docs/ADMIN_GUIDE.md'), 'utf8');
    const tasks = [
      'Create a Quote',
      'Open a Client File',
      'Record a Payment',
      'Send Terms Again',
      'Add a Note',
      'Add an Agent or Keyholder',
      'Upload a Document',
      'Answer a Message',
      'Issue and Release a Report',
      'Add a New Admin User',
      'LSD Lead',
      'Email Failed',
    ];
    for (const t of tasks) {
      expect(guide).toContain(t);
    }
    expect(fs.existsSync(path.join(REPO_ROOT, 'docs/screens/dashboard.png'))).toBe(true);
  });

  it('provides SURVEYOR_GUIDE.md, CUSTOMER_FAQ.md, OWNER_TROUBLESHOOTING.md, and FINAL_HANDOVER.md', () => {
    const surveyor = fs.readFileSync(path.join(REPO_ROOT, 'docs/SURVEYOR_GUIDE.md'), 'utf8');
    expect(surveyor).toContain('Log Arrival');
    expect(surveyor).toContain('Upload the Survey Report PDF');

    const faq = fs.readFileSync(path.join(REPO_ROOT, 'docs/CUSTOMER_FAQ.md'), 'utf8');
    expect(faq).toContain('Bank Transfer');

    const trouble = fs.readFileSync(path.join(REPO_ROOT, 'docs/OWNER_TROUBLESHOOTING.md'), 'utf8');
    expect(trouble).toContain('Customer Cannot Log In');
    expect(trouble).toContain('2FA');
    expect(trouble).toContain('Webhook Failing');

    const handover = fs.readFileSync(path.join(REPO_ROOT, 'docs/FINAL_HANDOVER.md'), 'utf8');
    expect(handover).toContain('Railway');
    expect(handover).toContain('Netlify');
    expect(handover).toContain('Phase 2');
  });

  it('adds in-app Help button on PageHeader and hints on AdminDashboardPage counters', () => {
    const ph = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/PageHeader.jsx'), 'utf8');
    expect(ph).toContain('resolveAdminHelpSection');
    expect(ph).toContain('<span>Help</span>');

    const dash = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/pages/admin/AdminDashboardPage.jsx'), 'utf8');
    expect(dash).toContain('COUNTER_HINTS');
  });
});
