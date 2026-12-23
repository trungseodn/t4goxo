import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFacebookService } from '../facebook/facebook.service';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import {
  ZTTEAM_CAPTION_LOOKBACK_DAYS,
  ZTTEAM_DEFAULT_CAPTION_VIEW_THRESHOLD,
  ZTTEAM_DEFAULT_FALLBACK_HOURS,
  ZTTEAM_DEFAULT_VIEW_THRESHOLD,
  ZTTEAM_INITIAL_LOOKBACK_HOURS,
  ZTTeamLinkPlacement,
  ZTTeamLinkTaskReason,
  ztteam_evaluateLinkInjectionCandidate,
  ztteam_resolveNextLinkInjectedType,
  ztteam_sortLinkInjectionTasks,
} from '../common/ztteam_link_tracker.util';

interface PendingLinkTask {
  table: 'reel' | 'image';
  item: any;
  page: any;
  postId: string;
  views: number;
  hoursSincePosted: number;
  priority: number;
  reason: ZTTeamLinkTaskReason;
  placement: ZTTeamLinkPlacement;
  utmSource: string;
}

/**
 * ZTTeam: Cron Worker theo dõi lượt xem Video Reel/Bài viết và tự động kích hoạt gắn link điều hướng.
 * Kiến trúc 2 pha (Scan toàn cục -> Sắp xếp ưu tiên tuyệt đối -> Thực thi):
 * 1. Priority 1 (VIRAL_CAPTION): Bài đạt >= link_caption_view_threshold (mặc định 20.000 view, trong 14 ngày)
 *    chưa có link trên Caption -> gắn link trực tiếp lên đầu Caption.
 * 2. Priority 2 (VIEW_THRESHOLD): Bài chưa gắn link đạt >= link_view_threshold (mặc định 1.000 view, trong 48h)
 *    -> ưu tiên tuyệt đối trước toàn bộ bài fallback hết giờ.
 * 3. Priority 3 (FALLBACK_TIMEOUT): Bài chưa gắn link đã quá link_fallback_after_hours (12h -> 24h)
 *    -> chỉ chạy sau khi đã xử lý hết các bài đạt mốc view.
 */
@Injectable()
export class ZTTeamLinkViewTrackerCron {
  private readonly logger = new Logger(ZTTeamLinkViewTrackerCron.name);
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly facebookService: ZTTeamFacebookService,
    private readonly httpService: HttpService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }

    if (this.isRunning) {
      this.logger.warn('[LinkTracker] Tiến trình theo dõi lượt xem đang chạy, bỏ qua nhịp này');
      return;
    }

    this.isRunning = true;

    try {
      /** 1. Lọc tất cả Fanpage đang bật chế độ gắn link theo mốc view */
      const pages = await this.prisma.ztteam_pages.findMany({
        where: {
          is_active: true,
          link_mode: 'view_threshold',
        },
        include: { fb_account: true },
      });

      if (pages.length === 0) {
        return;
      }

      const now = Date.now();
      const initialCutoff = new Date(now - ZTTEAM_INITIAL_LOOKBACK_HOURS * 60 * 60 * 1000);
      const captionCutoff = new Date(now - ZTTEAM_CAPTION_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
      const pendingTasks: PendingLinkTask[] = [];
      const SCAN_CONCURRENCY = 3;

      /** PHA 1: Quét lượt xem trên toàn bộ Fanpage & gom ứng viên vào hàng đợi chung */
      for (let i = 0; i < pages.length; i += SCAN_CONCURRENCY) {
        const chunk = pages.slice(i, i + SCAN_CONCURRENCY);
        await Promise.all(
          chunk.map((page) =>
            this.ztteam_scanPageCandidates(page, now, initialCutoff, captionCutoff, pendingTasks),
          ),
        );

        if (i + SCAN_CONCURRENCY < pages.length) {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }

      if (pendingTasks.length === 0) {
        return;
      }

      /** PHA 2: Sắp xếp ưu tiên tuyệt đối toàn cục (20k Caption -> 1k View -> Fallback hết giờ) */
      const sortedTasks = ztteam_sortLinkInjectionTasks(pendingTasks);
      const viralCaptionCount = sortedTasks.filter((t) => t.reason === 'VIRAL_CAPTION').length;
      const viewThresholdCount = sortedTasks.filter((t) => t.reason === 'VIEW_THRESHOLD').length;
      const fallbackCount = sortedTasks.filter((t) => t.reason === 'FALLBACK_TIMEOUT').length;

      this.logger.log(
        `[LinkTracker] Hàng đợi ưu tiên toàn cục (${sortedTasks.length} bài): ${viralCaptionCount} bài Viral Caption, ${viewThresholdCount} bài Đạt mốc View, ${fallbackCount} bài Fallback hết giờ.`,
      );

      const MAX_INJECTIONS_PER_TICK = 10;
      let injectionsInThisTick = 0;

      for (const task of sortedTasks) {
        if (injectionsInThisTick >= MAX_INJECTIONS_PER_TICK) {
          this.logger.log(
            `[LinkTracker] Đã đạt giới hạn ${MAX_INJECTIONS_PER_TICK} bài gắn link trong nhịp này. Hoãn ${sortedTasks.length - injectionsInThisTick} bài còn lại sang nhịp sau để bảo vệ Meta Rate Limit.`,
          );
          break;
        }

        const { table, item, page, postId, views, hoursSincePosted, reason, placement, utmSource } = task;
        const reasonTag =
          reason === 'VIRAL_CAPTION'
            ? '🚀 VIRAL CAPTION'
            : reason === 'VIEW_THRESHOLD'
              ? '🎯 ĐẠT MỐC VIEW'
              : '⏱️ FALLBACK HẾT GIỜ';
        const kindLabel = table === 'reel' ? 'Reel' : 'Bài/Ảnh';

        this.logger.log(
          `[LinkTracker] [${reasonTag}] Gắn link (${placement}) cho ${kindLabel} "${item.wp_post_title}" (ID: ${postId}) trên Page "${page.name}": Views=${views.toLocaleString('en-US')}, Giờ đăng=${hoursSincePosted.toFixed(1)}h`,
        );

        const result = await this.facebookService.ztteam_injectLinkToPost({
          page,
          postId,
          wpPostUrl: item.wp_post_url!,
          placement,
          currentCaption: item.ai_caption || item.wp_post_title,
          isVideo: table === 'reel' ? true : !!item.video_url,
          utmSource,
        });

        injectionsInThisTick++;

        const nextState = ztteam_resolveNextLinkInjectedType({
          prevLinkInjected: Boolean(item.link_injected),
          prevLinkInjectedType: item.link_injected_type,
          commentSuccess: Boolean(result.commentSuccess),
          captionSuccess: Boolean(result.captionSuccess),
          attemptedCaption: placement === 'caption' || placement === 'both',
          isPermanentCaptionError: Boolean((result as any).isPermanentCaptionError),
        });

        const updatePayload = {
          link_injected: nextState.linkInjected,
          link_injected_at: item.link_injected_at || (nextState.linkInjected ? new Date() : null),
          link_injected_type: nextState.linkInjectedType,
          current_views: views,
          last_view_checked_at: new Date(),
        };

        if (table === 'reel') {
          await this.prisma.ztteam_reels.update({
            where: { id: item.id },
            data: updatePayload,
          });
        } else {
          await this.prisma.ztteam_images.update({
            where: { id: item.id },
            data: updatePayload,
          });
        }

        if ((result as any).isRateLimit) {
          this.logger.warn(
            '[LinkTracker] Facebook kích hoạt giới hạn tần suất (Code 368 / 1390008). Tạm ngưng chu kỳ gắn link để tài khoản hồi phục.',
          );
          break;
        }

        await new Promise((r) => setTimeout(r, 2500));
      }
    } catch (err: any) {
      this.logger.error(`[LinkTracker] Lỗi tiến trình theo dõi lượt xem: ${err.message}`, err.stack);
    } finally {
      this.isRunning = false;
    }
  }

  private async ztteam_scanPageCandidates(
    page: any,
    now: number,
    initialCutoff: Date,
    captionCutoff: Date,
    pendingTasks: PendingLinkTask[],
  ) {
    if (!page.page_token_encrypted || !page.fb_page_id) {
      return;
    }

    const viewThreshold = Number(page.link_view_threshold ?? ZTTEAM_DEFAULT_VIEW_THRESHOLD);
    const captionViewThreshold = Number(
      (page as any).link_caption_view_threshold !== undefined &&
        (page as any).link_caption_view_threshold !== null
        ? (page as any).link_caption_view_threshold
        : ZTTEAM_DEFAULT_CAPTION_VIEW_THRESHOLD,
    );
    const fallbackHours =
      page.link_fallback_after_hours !== undefined && page.link_fallback_after_hours !== null
        ? Number(page.link_fallback_after_hours)
        : ZTTEAM_DEFAULT_FALLBACK_HOURS;
    const targetPlacement: ZTTeamLinkPlacement = (page.link_target_placement as ZTTeamLinkPlacement) || 'comment';

    const candidateWhere: any =
      captionViewThreshold > 0
        ? {
            page_id: page.id,
            is_posted: true,
            fb_post_id: { not: null },
            wp_post_url: { not: null },
            OR: [
              {
                link_injected: false,
                posted_at: { gte: initialCutoff },
              },
              {
                posted_at: { gte: captionCutoff },
                OR: [
                  { link_injected_type: null },
                  {
                    link_injected_type: {
                      notIn: [
                        'caption',
                        'both',
                        'caption_viral',
                        'caption_unsupported',
                        'comment_caption_unsupported',
                      ],
                    },
                  },
                ],
              },
            ],
          }
        : {
            page_id: page.id,
            is_posted: true,
            link_injected: false,
            fb_post_id: { not: null },
            wp_post_url: { not: null },
            posted_at: { gte: initialCutoff },
          };

    const [candidateReels, candidateImages] = await Promise.all([
      this.prisma.ztteam_reels.findMany({ where: candidateWhere }),
      this.prisma.ztteam_images.findMany({ where: candidateWhere }),
    ]);

    const totalCandidates = candidateReels.length + candidateImages.length;
    if (totalCandidates === 0) {
      return;
    }

    /** Truy vấn danh sách video views hàng loạt từ Facebook Graph API (1 request batch cho cả Page) */
    const videoViewsMap: Record<string, number> = {};
    try {
      const vidRes = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/v21.0/${page.fb_page_id}/videos`, {
          params: {
            fields: 'id,views,video_insights.metric(blue_reels_play_count){values}',
            limit: 50,
            access_token: page.page_token_encrypted,
          },
          timeout: 15000,
        }),
      );

      const videos = vidRes.data?.data || [];
      for (const v of videos) {
        const vViews = Number(v.views) || 0;
        const bluePlays = v.video_insights?.data?.[0]?.values?.[0]?.value || 0;
        const maxViews = Math.max(vViews, Number(bluePlays) || 0);
        if (v.id) {
          videoViewsMap[v.id] = maxViews;
        }
      }
    } catch (vidErr: any) {
      this.logger.warn(
        `[LinkTracker] Lỗi lấy batch video views cho Page ${page.name}: ${vidErr.response?.data?.error?.message || vidErr.message}`,
      );
    }

    const evaluateItems = async (items: any[], table: 'reel' | 'image') => {
      for (const item of items) {
        const postId = item.fb_post_id!;
        let freshViews = videoViewsMap[postId] || 0;
        if (freshViews === 0 && postId.includes('_')) {
          const shortId = postId.split('_')[1];
          freshViews = videoViewsMap[shortId] || 0;
        }

        const prevViews = Number(item.current_views) || 0;
        const views = Math.max(freshViews, prevViews);
        const hoursSincePosted = item.posted_at
          ? (now - new Date(item.posted_at).getTime()) / (1000 * 60 * 60)
          : 0;

        const evaluation = ztteam_evaluateLinkInjectionCandidate({
          views,
          hoursSincePosted,
          linkInjected: Boolean(item.link_injected),
          linkInjectedType: item.link_injected_type,
          viewThreshold,
          captionViewThreshold,
          fallbackHours,
          defaultPlacement: targetPlacement,
          isReelTable: table === 'reel',
        });

        if (evaluation.action === 'EXPIRE') {
          const expireData = {
            link_injected: true,
            link_injected_at: new Date(),
            link_injected_type: 'skipped_expired',
            current_views: views,
            last_view_checked_at: new Date(),
          };
          if (table === 'reel') {
            await this.prisma.ztteam_reels.update({ where: { id: item.id }, data: expireData });
          } else {
            await this.prisma.ztteam_images.update({ where: { id: item.id }, data: expireData });
          }
          continue;
        }

        if (views > prevViews) {
          const viewData = {
            current_views: views,
            last_view_checked_at: new Date(),
          };
          if (table === 'reel') {
            await this.prisma.ztteam_reels.update({ where: { id: item.id }, data: viewData });
          } else {
            await this.prisma.ztteam_images.update({ where: { id: item.id }, data: viewData });
          }
        }

        if (evaluation.action === 'INJECT' && evaluation.reason && evaluation.placement && evaluation.utmSource) {
          pendingTasks.push({
            table,
            item,
            page,
            postId,
            views,
            hoursSincePosted,
            priority: evaluation.priority,
            reason: evaluation.reason,
            placement: evaluation.placement,
            utmSource: evaluation.utmSource,
          });
        }
      }
    };

    await evaluateItems(candidateReels, 'reel');
    await evaluateItems(candidateImages, 'image');
  }
}

