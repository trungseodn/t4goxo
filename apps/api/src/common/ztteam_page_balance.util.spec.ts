import { ztteam_pickLeastLoadedPage } from './ztteam_page_balance.util';

describe('ztteam_pickLeastLoadedPage', () => {
  it('prefers the page with the fewest queued posts even if it was assigned more recently', () => {
    expect(ztteam_pickLeastLoadedPage([
      { pageId: 'full', queued: 97, lastAssignedAt: 1 },
      { pageId: 'new', queued: 2, lastAssignedAt: 9999 },
    ])).toBe('new');
  });
  it('falls back to the page that waited longest when queues are equal', () => {
    expect(ztteam_pickLeastLoadedPage([
      { pageId: 'a', queued: 5, lastAssignedAt: 300 },
      { pageId: 'b', queued: 5, lastAssignedAt: 100 },
      { pageId: 'c', queued: 5, lastAssignedAt: 200 },
    ])).toBe('b');
  });
  it('fills empty pages one after another until queues level out', () => {
    const loads = [
      { pageId: 'old', queued: 3, lastAssignedAt: 0 },
      { pageId: 'n1', queued: 0, lastAssignedAt: 0 },
      { pageId: 'n2', queued: 0, lastAssignedAt: 0 },
    ];
    const picks: string[] = [];
    for (let t = 1; t <= 9; t++) {
      const id = ztteam_pickLeastLoadedPage(loads)!;
      picks.push(id);
      const p = loads.find(l => l.pageId === id)!; p.queued++; p.lastAssignedAt = t;
    }
    expect(picks.slice(0, 6).filter(p => p === 'old')).toHaveLength(0);
    expect(loads.map(l => l.queued)).toEqual([4, 4, 4]);
  });
  it('returns null when there is no candidate', () => {
    expect(ztteam_pickLeastLoadedPage([])).toBeNull();
  });
});
