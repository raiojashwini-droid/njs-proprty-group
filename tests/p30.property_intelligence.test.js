import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/config/db.js';
import { getPropertyIntelligence } from '../src/services/propertyIntelligenceService.js';

describe('P30: Property Intelligence (Providers, Cache, Graceful Degradation & Privacy)', () => {
  const TEST_POSTCODE = 'W5 2AA';

  beforeEach(async () => {
    await prisma.propertyIntelligenceCache.deleteMany({ where: { postcode: TEST_POSTCODE } });
    await prisma.propertyIntelligenceLog.deleteMany({ where: { postcodePrefix: 'W5' } });
  });

  it('returns sourced, dated sections, disclaimer, survey CTA, and anonymised log', async () => {
    const mockProviders = {
      resolvePostcode: vi.fn().mockResolvedValue({
        postcode: TEST_POSTCODE,
        latitude: 51.513,
        longitude: -0.304,
        adminDistrict: 'Ealing',
        region: 'London',
      }),
      landRegistry: vi.fn().mockResolvedValue({
        key: 'land_registry',
        title: 'Recent Sold Prices (HM Land Registry)',
        sourceName: 'HM Land Registry Price Paid Data',
        sourceUrl: 'https://landregistry.data.gov.uk/app/ppd',
        licence: 'Open Government Licence v3.0',
        dataAsOf: '2026-10-15',
        summary: '1 recorded transaction found.',
        items: [{ pricePaid: 650000, date: '2026-10-15', propertyType: 'Terraced' }],
        ttlSeconds: 3600,
      }),
      ons: vi.fn().mockResolvedValue({
        key: 'ons_trends',
        title: 'Local House Price Trends (ONS)',
        sourceName: 'Office for National Statistics (ONS)',
        sourceUrl: 'https://www.ons.gov.uk/',
        licence: 'Open Government Licence v3.0',
        dataAsOf: '2026-11-01',
        summary: 'Ealing HPI series.',
        items: [{ district: 'Ealing' }],
        ttlSeconds: 3600,
      }),
      epc: vi.fn().mockResolvedValue(null),
      planningData: vi.fn().mockResolvedValue({
        key: 'planning_data',
        title: 'Conservation & Heritage Context (Planning Data)',
        sourceName: 'MHCLG Planning Data Platform',
        sourceUrl: 'https://www.planning.data.gov.uk/',
        licence: 'Open Government Licence v3.0',
        dataAsOf: '2026-11-01',
        summary: '1 conservation area found.',
        items: [{ name: 'Ealing Green Conservation Area' }],
        ttlSeconds: 3600,
      }),
      environmentAgency: vi.fn().mockRejectedValue(new Error('EA timeout')),
    };

    const result = await getPropertyIntelligence(TEST_POSTCODE, mockProviders);

    expect(result.postcode).toBe(TEST_POSTCODE);
    expect(result.sections).toHaveLength(3); // EA failed gracefully, EPC returned null
    expect(result.sections[0].sourceName).toBe('HM Land Registry Price Paid Data');
    expect(result.sections[0].dataAsOf).toBe('2026-10-15');
    expect(result.disclaimer).toContain('NOT a replacement');
    expect(result.recommendation.recommendedServiceSlug).toBe('building-survey-level-3');
    expect(result.recommendation.quotePath).toContain('postcode=W5%202AA');

    // Second call uses cache for loaded providers
    const cachedResult = await getPropertyIntelligence(TEST_POSTCODE, mockProviders);
    expect(mockProviders.landRegistry).toHaveBeenCalledTimes(1);
    expect(cachedResult.sections.some((s) => s.cached === true)).toBe(true);

    // Privacy: only anonymised outward prefix logged
    const logs = await prisma.propertyIntelligenceLog.findMany({ where: { postcodePrefix: 'W5' } });
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[0].postcodePrefix).toBe('W5');
  });
});
