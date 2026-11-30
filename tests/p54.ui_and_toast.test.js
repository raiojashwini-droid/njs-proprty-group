import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

const readSrc = (rel) => fs.readFileSync(path.join(ROOT_DIR, 'frontend', 'src', rel), 'utf8');

describe('P54 UI Consistency & Duplicate Notification Toast Fix', () => {
  it('provides StatCard, TileCard, and unified PageHeader/PageTitle components', () => {
    const statSrc = readSrc('components/common/StatCard.jsx');
    expect(statSrc).toContain('export const StatCard');
    expect(statSrc).toContain('min-h-[104px]');
    expect(statSrc).toContain('rounded-2xl');

    const tileSrc = readSrc('components/common/TileCard.jsx');
    expect(tileSrc).toContain('export const TileCard');
    expect(tileSrc).toContain('min-h-[130px]');
    expect(tileSrc).toContain('hover:border-[#2563EB]');

    const headerSrc = readSrc('components/PageHeader.jsx');
    expect(headerSrc).toContain('export const PageHeader');
    expect(headerSrc).toContain('export const PageTitle = PageHeader');
    expect(headerSrc).toContain('text-xl sm:text-2xl font-extrabold text-[#0B1F4D]');
  });

  it('deduplicates notifications by fingerprint + id in NotificationDropdown and by key in ToastContext', () => {
    const dropdownSrc = readSrc('components/NotificationDropdown.jsx');
    expect(dropdownSrc).toContain('getNotifFingerprint');
    expect(dropdownSrc).toContain('knownNotifIdsRef.current.has(fpKey)');
    expect(dropdownSrc).toContain('apiFingerprints.has(getNotifFingerprint(n))');

    const toastSrc = readSrc('components/ToastContext.jsx');
    expect(toastSrc).toContain('recentToastMapRef');
    expect(toastSrc).toContain('now - lastShown < 3000');
  });

  it('has zero legacy string-signature addToast calls in frontend/src', () => {
    const checkDir = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          checkDir(full);
        } else if (/\.(js|jsx)$/.test(entry.name)) {
          const content = fs.readFileSync(full, 'utf8');
          expect(content, `Legacy addToast(string, type) found in ${full}`).not.toMatch(
            /\baddToast\(\s*(?!\{)[^)]+,\s*['"](?:success|error|info)['"]\s*\)/
          );
        }
      }
    };
    checkDir(path.join(ROOT_DIR, 'frontend', 'src'));
  });

  it('uses shared PageHeader, StatCard, and TileCard across portal pages', () => {
    for (const page of [
      'pages/admin/AdminDashboardPage.jsx',
      'pages/admin/AdminCompaniesPage.jsx',
      'pages/admin/AdminJobsPage.jsx',
      'pages/admin/AdminLeadsPage.jsx',
      'pages/admin/AdminQuotesPage.jsx',
      'pages/admin/AdminReportsPage.jsx',
      'pages/admin/AdminSurveyorsPage.jsx',
      'pages/admin/AdminTermsPage.jsx',
      'pages/staff/StaffDashboardPage.jsx',
      'pages/customer/CustomerDashboardPage.jsx',
    ]) {
      const src = readSrc(page);
      expect(src, `${page} should use PageHeader`).toContain('<PageHeader');
      expect(src, `${page} should use StatCard`).toContain('<StatCard');
    }

    expect(readSrc('pages/admin/AdminDashboardPage.jsx')).toContain('<TileCard');
    expect(readSrc('pages/surveyor/SurveyorDashboardPage.jsx')).toContain('<TileCard');
    expect(readSrc('pages/admin/AdminCrmEntitiesPage.jsx')).toContain('<PageHeader');
    expect(readSrc('pages/profile/ProfilePage.jsx')).toContain('<PageHeader');
    expect(readSrc('pages/profile/ChangePasswordPage.jsx')).toContain('<PageHeader');
  });
});
