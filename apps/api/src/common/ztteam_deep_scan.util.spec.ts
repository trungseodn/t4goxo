import { ztteam_normalizeMaxScanPages, ztteam_planScanPages } from './ztteam_deep_scan.util';

describe('ztteam_normalizeMaxScanPages', () => {
  it('defaults to 100 and caps at 1000', () => {
    expect(ztteam_normalizeMaxScanPages(undefined)).toBe(100);
    expect(ztteam_normalizeMaxScanPages('abc')).toBe(100);
    expect(ztteam_normalizeMaxScanPages(0)).toBe(100);
    expect(ztteam_normalizeMaxScanPages('250')).toBe(250);
    expect(ztteam_normalizeMaxScanPages(5000)).toBe(1000);
  });
});

describe('ztteam_planScanPages', () => {
  it('always checks page 1, then continues from the saved cursor', () => {
    expect(ztteam_planScanPages(40, 100, 3)).toEqual([1, 40, 41, 42]);
  });
  it('starts at page 2 without a usable cursor', () => {
    expect(ztteam_planScanPages(undefined, 100, 2)).toEqual([1, 2, 3]);
    expect(ztteam_planScanPages(500, 100, 2)).toEqual([1, 2, 3]);
  });
  it('never goes past the configured maximum', () => {
    expect(ztteam_planScanPages(99, 100, 25)).toEqual([1, 99, 100]);
    expect(ztteam_planScanPages(5, 1, 25)).toEqual([1]);
  });
});
