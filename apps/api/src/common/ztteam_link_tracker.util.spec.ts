import {
  ztteam_buildCaptionWithLink,
  ztteam_evaluateLinkInjectionCandidate,
  ztteam_hasCaptionLink,
  ztteam_resolveNextLinkInjectedType,
  ztteam_sortLinkInjectionTasks,
  ztteam_stripUtmParams,
} from './ztteam_link_tracker.util';
import { ztteam_formatFbCaption } from './ztteam_fb_caption.util';

describe('ztteam_link_tracker.util', () => {
  test('triggers VIRAL_CAPTION (priority 1) at >= 20,000 views even when comment was already injected', () => {
    const res = ztteam_evaluateLinkInjectionCandidate({
      views: 22908,
      hoursSincePosted: 72, // 3 days old
      linkInjected: true,
      linkInjectedType: 'comment',
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });

    expect(res.action).toBe('INJECT');
    expect(res.reason).toBe('VIRAL_CAPTION');
    expect(res.priority).toBe(1);
    expect(res.placement).toBe('caption');
    expect(res.utmSource).toBe('caption_viral');
  });

  test('injects both comment and caption when a fresh post explodes straight to >= 20,000 views', () => {
    const res = ztteam_evaluateLinkInjectionCandidate({
      views: 25000,
      hoursSincePosted: 1.5,
      linkInjected: false,
      linkInjectedType: null,
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });

    expect(res.action).toBe('INJECT');
    expect(res.reason).toBe('VIRAL_CAPTION');
    expect(res.priority).toBe(1);
    expect(res.placement).toBe('both');
  });

  test('skips VIRAL_CAPTION when caption link was already injected (both or caption)', () => {
    expect(ztteam_hasCaptionLink('both')).toBe(true);
    expect(ztteam_hasCaptionLink('caption')).toBe(true);
    expect(ztteam_hasCaptionLink('comment')).toBe(false);

    const res = ztteam_evaluateLinkInjectionCandidate({
      views: 117000,
      hoursSincePosted: 96,
      linkInjected: true,
      linkInjectedType: 'both',
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });
    expect(res.action).toBe('NONE');
  });

  test('keeps 1,000 view threshold at priority 2 and fallback 12h at priority 3', () => {
    const viewHit = ztteam_evaluateLinkInjectionCandidate({
      views: 1050,
      hoursSincePosted: 3,
      linkInjected: false,
      linkInjectedType: null,
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });
    expect(viewHit).toMatchObject({
      action: 'INJECT',
      reason: 'VIEW_THRESHOLD',
      priority: 2,
      placement: 'comment',
    });

    const fallbackHit = ztteam_evaluateLinkInjectionCandidate({
      views: 120,
      hoursSincePosted: 12.5,
      linkInjected: false,
      linkInjectedType: null,
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });
    expect(fallbackHit).toMatchObject({
      action: 'INJECT',
      reason: 'FALLBACK_TIMEOUT',
      priority: 3,
      placement: 'comment',
    });
  });

  test('still injects 1,000+ view post even at 30h old, while expiring 0-view fallback > 24h', () => {
    const lateViral = ztteam_evaluateLinkInjectionCandidate({
      views: 1500,
      hoursSincePosted: 30,
      linkInjected: false,
      linkInjectedType: null,
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });
    expect(lateViral.action).toBe('INJECT');
    expect(lateViral.reason).toBe('VIEW_THRESHOLD');

    const expiredFallback = ztteam_evaluateLinkInjectionCandidate({
      views: 80,
      hoursSincePosted: 26,
      linkInjected: false,
      linkInjectedType: null,
      viewThreshold: 1000,
      captionViewThreshold: 20000,
      fallbackHours: 12,
      defaultPlacement: 'comment',
      isReelTable: false,
    });
    expect(expiredFallback.action).toBe('EXPIRE');
  });

  test('strictly prioritizes VIRAL_CAPTION (20k) -> VIEW_THRESHOLD (1k) -> FALLBACK_TIMEOUT (12h)', () => {
    const sorted = ztteam_sortLinkInjectionTasks([
      { id: 'fb1', priority: 3, reason: 'FALLBACK_TIMEOUT', views: 500, hoursSincePosted: 18 },
      { id: 'v1k_low', priority: 2, reason: 'VIEW_THRESHOLD', views: 1100, hoursSincePosted: 2 },
      { id: 'fb2', priority: 3, reason: 'FALLBACK_TIMEOUT', views: 900, hoursSincePosted: 13 },
      { id: 'v20k_a', priority: 1, reason: 'VIRAL_CAPTION', views: 25000, hoursSincePosted: 40 },
      { id: 'v1k_high', priority: 2, reason: 'VIEW_THRESHOLD', views: 8500, hoursSincePosted: 4 },
      { id: 'v20k_b', priority: 1, reason: 'VIRAL_CAPTION', views: 117000, hoursSincePosted: 90 },
    ]);

    expect(sorted.map((x) => x.id)).toEqual([
      'v20k_b',
      'v20k_a',
      'v1k_high',
      'v1k_low',
      'fb2',
      'fb1',
    ]);
  });

  test('strips all utm_* params while keeping other query params intact', () => {
    expect(
      ztteam_stripUtmParams('https://history.imsb.info/45506/?utm_source=caption_viral&utm_medium=acc&utm_campaign=page'),
    ).toBe('https://history.imsb.info/45506/');
    expect(
      ztteam_stripUtmParams('https://history.imsb.info/45506/?ref=fb&utm_source=reel&utm_campaign=test'),
    ).toBe('https://history.imsb.info/45506/?ref=fb');
    expect(ztteam_stripUtmParams('https://history.imsb.info/45506/')).toBe('https://history.imsb.info/45506/');
    expect(ztteam_stripUtmParams('')).toBe('');
  });

  test('places clean non-UTM link at the TOP of caption and replaces any legacy UTM link block', () => {
    const caption = [
      'VIETNAM 1968',
      'He refused the order that night.',
      'VIETNAM 1968 History — He refused the order',
      'A young marine stood in the rain outside Hue.',
      '#VietnamWar',
    ].join('\n\n');

    const url = 'https://history.imsb.info/45506/';
    const legacyUtmUrl = `${url}?utm_source=caption_viral&utm_medium=acc&utm_campaign=page`;

    const built = ztteam_buildCaptionWithLink({
      currentCaption: caption,
      trackingLink: legacyUtmUrl,
      wpPostUrl: url,
      prefix: 'Read the full story:',
    });

    const formatted = ztteam_formatFbCaption(built);
    expect(formatted.startsWith(`Read the full story: ${url}\n\nVIETNAM 1968`)).toBe(true);
    expect(formatted).not.toContain('utm_source');
    expect(formatted).not.toContain('VIETNAM 1968 History —');

    // Re-running on already-injected caption (even with old UTM block) does not duplicate the link
    const rebuilt = ztteam_buildCaptionWithLink({
      currentCaption: `Old: ${legacyUtmUrl}\n\n${formatted}`,
      trackingLink: url,
      wpPostUrl: url,
      prefix: 'Full story:',
    });
    expect(rebuilt.match(/history\.imsb\.info\/45506/g)?.length).toBe(1);
    expect(rebuilt).not.toContain('utm_source');
  });

  test('resolves next link_injected_type properly for comment -> both and permanent caption error', () => {
    expect(
      ztteam_resolveNextLinkInjectedType({
        prevLinkInjected: true,
        prevLinkInjectedType: 'comment',
        commentSuccess: false,
        captionSuccess: true,
        attemptedCaption: true,
      }),
    ).toEqual({ linkInjected: true, linkInjectedType: 'both' });

    expect(
      ztteam_resolveNextLinkInjectedType({
        prevLinkInjected: true,
        prevLinkInjectedType: 'comment',
        commentSuccess: false,
        captionSuccess: false,
        attemptedCaption: true,
        isPermanentCaptionError: true,
      }),
    ).toEqual({ linkInjected: true, linkInjectedType: 'comment_caption_unsupported' });
  });
});
