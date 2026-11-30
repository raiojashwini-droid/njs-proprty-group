import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

const readFrontendFile = (relativePath) =>
    fs.readFileSync(path.join(ROOT_DIR, 'frontend', 'src', relativePath), 'utf8');

describe('P52 Responsive Admin Layout', () => {
    it('uses lg breakpoint drawer and full-width overflow-safe main container in AppLayout', () => {
        const src = readFrontendFile('layouts/AppLayout.jsx');
        expect(src).toContain('overflow-x-hidden');
        expect(src).toContain('lg:pl-[260px]');
        expect(src).toContain('min-w-0');
    });

    it('turns Sidebar into a slide-over drawer below lg (1024px)', () => {
        const src = readFrontendFile('components/Sidebar.jsx');
        expect(src).toContain('lg:translate-x-0');
        expect(src).toContain('lg:w-[260px]');
        expect(src).toContain('lg:hidden');
    });

    it('collapses TopBar menu button and search bar at lg breakpoint', () => {
        const src = readFrontendFile('components/TopBar.jsx');
        expect(src).toContain('lg:hidden');
        expect(src).toContain('hidden lg:block');
    });

    it('stacks RateCardManager, AdminSecurityPanel, and PropertyPulsePanel controls on mobile', () => {
        const rateCardSrc = readFrontendFile('components/admin/RateCardManager.jsx');
        expect(rateCardSrc).toContain('grid-cols-1 sm:grid-cols-2 lg:grid-cols-4');
        expect(rateCardSrc).toContain('grid-cols-1 sm:grid-cols-2 lg:grid-cols-5');
        expect(rateCardSrc).toContain('w-full sm:w-auto');

        const securitySrc = readFrontendFile('components/admin/AdminSecurityPanel.jsx');
        expect(securitySrc).toContain('grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4');
        expect(securitySrc).toContain('w-full lg:w-auto');

        const pulseSrc = readFrontendFile('components/admin/PropertyPulsePanel.jsx');
        expect(pulseSrc).toContain('w-full sm:w-auto');
    });

    it('has generated responsive Playwright screenshot for settings at 375px', () => {
        const screenshotPath = path.join(ROOT_DIR, 'docs', 'screens', 'responsive', 'settings_375.png');
        expect(fs.existsSync(screenshotPath)).toBe(true);
        expect(fs.statSync(screenshotPath).size).toBeGreaterThan(0);
    });
});
