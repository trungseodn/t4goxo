/**
 * ZTTeam: Pure utility cho cơ chế gắn link hai tầng theo lượt xem & ưu tiên tuyệt đối bài đạt mốc view
 *
 * Quy tắc ưu tiên toàn cục:
 * 1. VIRAL_CAPTION (priority = 1): Bài đạt >= link_caption_view_threshold (mặc định 20.000 view, trong 14 ngày)
 *    và chưa có link trên Caption -> gắn link trực tiếp lên đầu Caption (kèm comment nếu chưa từng gắn).
 * 2. VIEW_THRESHOLD (priority = 2): Bài chưa gắn link đạt >= link_view_threshold (mặc định 1.000 view, trong 48h)
 *    -> ưu tiên tuyệt đối trước toàn bộ bài fallback hết giờ.
 * 3. FALLBACK_TIMEOUT (priority = 3): Bài chưa gắn link đã quá link_fallback_after_hours (mặc định 12h, <= 24h)
 *    -> chỉ chạy sau khi đã xử lý hết các bài đạt mốc view.
 */

export const ZTTEAM_DEFAULT_VIEW_THRESHOLD = 1000;
export const ZTTEAM_DEFAULT_CAPTION_VIEW_THRESHOLD = 20000;
export const ZTTEAM_DEFAULT_FALLBACK_HOURS = 12;
export const ZTTEAM_CAPTION_LOOKBACK_DAYS = 14;
export const ZTTEAM_INITIAL_LOOKBACK_HOURS = 48;
export const ZTTEAM_FALLBACK_EXPIRE_HOURS = 24;

export type ZTTeamLinkTaskReason = 'VIRAL_CAPTION' | 'VIEW_THRESHOLD' | 'FALLBACK_TIMEOUT';
export type ZTTeamLinkPlacement = 'comment' | 'caption' | 'both';

export interface ZTTeamLinkCandidateEvaluation {
  action: 'INJECT' | 'EXPIRE' | 'NONE';
  reason?: ZTTeamLinkTaskReason;
  priority: number;
  placement?: ZTTeamLinkPlacement;
  utmSource?: string;
}

export interface ZTTeamLinkTaskSortable {
  priority: number;
  reason: ZTTeamLinkTaskReason;
  views: number;
  hoursSincePosted: number;
}

export function ztteam_hasCaptionLink(linkInjectedType?: string | null): boolean {
  const t = (linkInjectedType || '').toLowerCase();
  return (
    t === 'caption' ||
    t === 'both' ||
    t === 'caption_viral' ||
    t === 'caption_unsupported' ||
    t === 'comment_caption_unsupported'
  );
}

export function ztteam_hasCommentLink(linkInjected: boolean, linkInjectedType?: string | null): boolean {
  if (!linkInjected) return false;
  const t = (linkInjectedType || '').toLowerCase();
  return t === 'comment' || t === 'both' || t === 'comment_caption_unsupported';
}

/**
 * Đánh giá 1 bài đã đăng (Reel hoặc Image) cần làm gì ở nhịp LinkTracker hiện tại.
 */
export function ztteam_evaluateLinkInjectionCandidate(params: {
  views: number;
  hoursSincePosted: number;
  linkInjected: boolean;
  linkInjectedType?: string | null;
  viewThreshold: number;
  captionViewThreshold: number;
  fallbackHours: number;
  defaultPlacement: ZTTeamLinkPlacement;
  isReelTable: boolean;
}): ZTTeamLinkCandidateEvaluation {
  const {
    views,
    hoursSincePosted,
    linkInjected,
    linkInjectedType,
    viewThreshold,
    captionViewThreshold,
    fallbackHours,
    defaultPlacement,
    isReelTable,
  } = params;

  const captionAlreadyDone = ztteam_hasCaptionLink(linkInjectedType);
  const commentAlreadyDone = ztteam_hasCommentLink(linkInjected, linkInjectedType);
  const maxCaptionHours = ZTTEAM_CAPTION_LOOKBACK_DAYS * 24;

  /** Tầng 1 (Ưu tiên #1): Đạt mốc viral caption (mặc định 20.000 view) trong 14 ngày & chưa gắn link caption */
  if (
    captionViewThreshold > 0 &&
    views >= captionViewThreshold &&
    hoursSincePosted <= maxCaptionHours &&
    !captionAlreadyDone
  ) {
    /** Nếu bài bùng nổ lên 20k+ ngay khi chưa kịp gắn comment -> gắn luôn cả comment & caption */
    const shouldAlsoComment = !commentAlreadyDone && defaultPlacement !== 'caption';
    return {
      action: 'INJECT',
      reason: 'VIRAL_CAPTION',
      priority: 1,
      placement: shouldAlsoComment ? 'both' : 'caption',
      utmSource: 'caption_viral',
    };
  }

  /** Nếu bài đã gắn link giai đoạn 1 (và chưa tới mốc 20k caption) -> không cần thao tác */
  if (linkInjected) {
    return { action: 'NONE', priority: 99 };
  }

  /** Chỉ xét giai đoạn 1 trong cửa sổ 48h */
  if (hoursSincePosted > ZTTEAM_INITIAL_LOOKBACK_HOURS) {
    return { action: 'EXPIRE', priority: 99 };
  }

  const baseUtm = isReelTable ? 'reel_viral' : 'image_viral';
  const isViewReached = viewThreshold > 0 && views >= viewThreshold;
  const isFallbackReached = fallbackHours > 0 && hoursSincePosted >= fallbackHours;

  /** Tầng 2 (Ưu tiên #2 — tuyệt đối trước fallback): Đạt ngưỡng view (mặc định 1.000 view) */
  if (isViewReached) {
    return {
      action: 'INJECT',
      reason: 'VIEW_THRESHOLD',
      priority: 2,
      placement: defaultPlacement,
      utmSource: baseUtm,
    };
  }

  /** Tầng 3 (Ưu tiên #3 — thấp nhất): Dự phòng fallback theo thời gian (12h -> 24h) */
  if (isFallbackReached) {
    if (hoursSincePosted > ZTTEAM_FALLBACK_EXPIRE_HOURS) {
      return { action: 'EXPIRE', priority: 99 };
    }
    return {
      action: 'INJECT',
      reason: 'FALLBACK_TIMEOUT',
      priority: 3,
      placement: defaultPlacement,
      utmSource: baseUtm,
    };
  }

  return { action: 'NONE', priority: 99 };
}

/**
 * Sắp xếp hàng đợi gắn link toàn cục:
 * 1. VIRAL_CAPTION (priority 1) trước -> VIEW_THRESHOLD (priority 2) -> FALLBACK_TIMEOUT (priority 3)
 * 2. Cùng tầng: bài nhiều view hơn lên trước
 * 3. Bằng view: bài đăng lâu hơn lên trước
 */
export function ztteam_sortLinkInjectionTasks<T extends ZTTeamLinkTaskSortable>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (b.views !== a.views) return b.views - a.views;
    return b.hoursSincePosted - a.hoursSincePosted;
  });
}

/**
 * Loại bỏ toàn bộ tham số utm_* khỏi URL (giữ nguyên các tham số khác nếu có) để gắn link sạch.
 */
export function ztteam_stripUtmParams(url?: string | null): string {
  const raw = (url || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const keysToDelete: string[] = [];
    parsed.searchParams.forEach((_, key) => {
      if (key.toLowerCase().startsWith('utm_')) {
        keysToDelete.push(key);
      }
    });
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return raw
      .replace(/([?&])utm_[^&#]*(&|$)/gi, (_, sep, trailing) => (trailing === '&' ? sep : ''))
      .replace(/[?&]$/, '');
  }
}

/**
 * Xây dựng caption có gắn link trực tiếp ở ĐẦU caption để hiển thị ngay trên Reels mobile/desktop.
 * Đảm bảo idempotent: loại bỏ dòng link đã chèn trước đó (nếu có ở đầu hoặc cuối) để không bị trùng link.
 */
export function ztteam_buildCaptionWithLink(params: {
  currentCaption?: string | null;
  trackingLink: string;
  wpPostUrl?: string | null;
  prefix: string;
}): string {
  const { currentCaption = '', trackingLink, wpPostUrl, prefix } = params;
  const cleanLink = ztteam_stripUtmParams(trackingLink);
  const baseUrl = ztteam_stripUtmParams(wpPostUrl || cleanLink).split('?')[0];

  const blocks = (currentCaption || '')
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .filter((block) => {
      if (block.includes('utm_source=')) return false;
      if (baseUrl && block.includes(baseUrl)) return false;
      return true;
    });

  const linkLine = `${prefix.trim()} ${cleanLink}`.trim();
  if (blocks.length === 0) {
    return linkLine;
  }
  return `${linkLine}\n\n${blocks.join('\n\n')}`;
}

/**
 * Tính trạng thái link_injected_type mới sau khi thực thi gắn link.
 */
export function ztteam_resolveNextLinkInjectedType(params: {
  prevLinkInjected: boolean;
  prevLinkInjectedType?: string | null;
  commentSuccess: boolean;
  captionSuccess: boolean;
  attemptedCaption: boolean;
  isPermanentCaptionError?: boolean;
}): { linkInjected: boolean; linkInjectedType: string | null } {
  const hadComment = ztteam_hasCommentLink(params.prevLinkInjected, params.prevLinkInjectedType);
  const hadCaption = ztteam_hasCaptionLink(params.prevLinkInjectedType);

  const nowComment = hadComment || params.commentSuccess;
  const nowCaption = hadCaption || params.captionSuccess;

  if (nowComment && nowCaption) {
    return { linkInjected: true, linkInjectedType: 'both' };
  }
  if (nowCaption) {
    return { linkInjected: true, linkInjectedType: 'caption' };
  }
  if (params.attemptedCaption && params.isPermanentCaptionError) {
    return {
      linkInjected: nowComment || params.prevLinkInjected,
      linkInjectedType: nowComment ? 'comment_caption_unsupported' : 'caption_unsupported',
    };
  }
  if (nowComment) {
    return { linkInjected: true, linkInjectedType: 'comment' };
  }
  return {
    linkInjected: params.prevLinkInjected,
    linkInjectedType: params.prevLinkInjectedType || null,
  };
}
