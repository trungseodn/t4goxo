import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamAIService } from '../ai/ai.service';
import {
  ztteam_extractPageViralTopic,
  ztteam_scoreTopicMatch,
  ZTTeamViralTopic,
} from '../common/ztteam_topic_filter.util';

interface ZTTeamVideoCandidate {
  id: string;
  title: string;
  description: string;
  views: number;
  createdAt: Date;
}

/**
 * ZTTeam: Dịch vụ tự động phát hiện video đang cắn đề xuất (view cao nhất) trên từng Fanpage
 * và gắn nhãn chủ đề ngữ nghĩa cho hàng đợi video để ưu tiên xuất bản cùng chủ đề.
 */
@Injectable()
export class ZTTeamViralTopicService {
  private readonly logger = new Logger(ZTTeamViralTopicService.name);
  private readonly API_VERSION = 'v21.0';

  constructor(
    private readonly prisma: PrismaService,
    private readonly httpService: HttpService,
    private readonly aiService: ZTTeamAIService,
  ) {}

  /** Quét toàn bộ Fanpage đang bật ưu tiên chủ đề đề xuất */
  async ztteam_scanAllActivePages(): Promise<{ scanned: number; detected: number }> {
    const pages = await this.prisma.ztteam_pages.findMany({
      where: {
        is_active: true,
        topic_priority_enabled: true,
      },
      orderBy: { detected_viral_updated_at: 'asc' },
    });

    if (pages.length === 0) {
      return { scanned: 0, detected: 0 };
    }

    let scanned = 0;
    let detected = 0;

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      if (!page.fb_page_id || !page.page_token_encrypted) continue;

      try {
        const res = await this.ztteam_detectViralTopicForPage(page.id);
        scanned++;
        if (res.detected) detected++;
      } catch (err: any) {
        this.logger.warn(`[ViralTopic] Lỗi quét Page "${page.name}": ${err.message}`);
      }

      if (i < pages.length - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    this.logger.log(`[ViralTopic] Hoàn tất quét ${scanned} Fanpage (${detected} Page có chủ đề đề xuất).`);
    return { scanned, detected };
  }

  /**
   * Tự động quét video có lượt xem cao nhất trên 1 Fanpage trong N ngày gần nhất,
   * trích xuất chủ đề bằng AI và gắn nhãn ngữ nghĩa cho các video đang chờ đăng trong hàng đợi.
   */
  async ztteam_detectViralTopicForPage(
    pageId: string,
    options?: { forceRefresh?: boolean; userId?: string; minViews?: number; lookbackDays?: number },
  ): Promise<{
    success: boolean;
    detected: boolean;
    viralTopic: ZTTeamViralTopic | null;
    matchedQueueCount: number;
    totalQueueCount: number;
    message: string;
  }> {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [{ id: pageId }, { fb_page_id: pageId }],
      },
      include: { fb_account: true },
    });

    if (!page) {
      throw new Error('Fanpage không tồn tại');
    }

    if (options?.userId) {
      const caller = await this.prisma.ztteam_users.findUnique({
        where: { id: options.userId },
        select: { role: true },
      });
      if (caller?.role !== 'ADMIN' && page.fb_account?.owner_user_id !== options.userId) {
        throw new Error('Bạn không có quyền thao tác với Fanpage này');
      }
    }

    const minViews = Math.max(
      100,
      Number(options?.minViews !== undefined ? options.minViews : page.topic_viral_min_views) || 1000,
    );
    const lookbackDays = Math.max(
      1,
      Math.min(60, Number(options?.lookbackDays !== undefined ? options.lookbackDays : page.topic_lookback_days) || 14),
    );
    if (options?.minViews !== undefined || options?.lookbackDays !== undefined) {
      await this.prisma.ztteam_pages
        .update({
          where: { id: page.id },
          data: {
            topic_viral_min_views: minViews,
            topic_lookback_days: lookbackDays,
          },
        })
        .catch(() => null);
    }
    const cutoffDate = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

    /** 1. Lấy các bài đã đăng trong DB của Page trong khoảng thời gian xét để đồng bộ views & tiêu đề gốc */
    const [postedImages, postedReels] = await Promise.all([
      this.prisma.ztteam_images.findMany({
        where: {
          page_id: page.id,
          is_posted: true,
          posted_at: { gte: cutoffDate },
        },
        select: {
          id: true,
          fb_post_id: true,
          wp_post_title: true,
          ai_caption: true,
          current_views: true,
          posted_at: true,
        },
        orderBy: { posted_at: 'desc' },
        take: 100,
      }),
      this.prisma.ztteam_reels.findMany({
        where: {
          page_id: page.id,
          is_posted: true,
          posted_at: { gte: cutoffDate },
        },
        select: {
          id: true,
          fb_post_id: true,
          wp_post_title: true,
          ai_caption: true,
          current_views: true,
          posted_at: true,
        },
        orderBy: { posted_at: 'desc' },
        take: 100,
      }),
    ]);

    const dbByFbId = new Map<
      string,
      { table: 'image' | 'reel'; dbId: string; title: string; caption: string; views: number; postedAt: Date }
    >();
    const registerDbPost = (
      table: 'image' | 'reel',
      row: {
        id: string;
        fb_post_id: string | null;
        wp_post_title: string;
        ai_caption: string | null;
        current_views: number;
        posted_at: Date | null;
      },
    ) => {
      if (!row.fb_post_id) return;
      const entry = {
        table,
        dbId: row.id,
        title: row.wp_post_title || '',
        caption: row.ai_caption || '',
        views: Number(row.current_views) || 0,
        postedAt: row.posted_at ? new Date(row.posted_at) : new Date(),
      };
      dbByFbId.set(row.fb_post_id, entry);
      if (row.fb_post_id.includes('_')) {
        dbByFbId.set(row.fb_post_id.split('_')[1], entry);
      }
    };
    postedImages.forEach((r) => registerDbPost('image', r));
    postedReels.forEach((r) => registerDbPost('reel', r));

    /** 2. Truy vấn trực tiếp danh sách video & lượt xem mới nhất từ Facebook Graph API */
    const candidatesMap = new Map<string, ZTTeamVideoCandidate>();

    if (page.fb_page_id && page.page_token_encrypted) {
      try {
        const vidRes = await firstValueFrom(
          this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/videos`, {
            params: {
              fields: 'id,title,description,views,created_time,video_insights.metric(blue_reels_play_count){values}',
              limit: 30,
              access_token: page.page_token_encrypted,
            },
            timeout: 15000,
          }),
        );

        const fbVideos = vidRes.data?.data || [];
        for (const v of fbVideos) {
          if (!v.id) continue;
          const createdAt = v.created_time ? new Date(v.created_time) : new Date();
          const rawViews = Number(v.views) || 0;
          const reelPlays = Number(v.video_insights?.data?.[0]?.values?.[0]?.value) || 0;
          const views = Math.max(rawViews, reelPlays);

          const matchedDb = dbByFbId.get(String(v.id));
          if (matchedDb && views > matchedDb.views) {
            /** Đồng bộ lượt xem mới nhất về DB */
            if (matchedDb.table === 'image') {
              await this.prisma.ztteam_images
                .update({
                  where: { id: matchedDb.dbId },
                  data: { current_views: views, last_view_checked_at: new Date() },
                })
                .catch(() => null);
            } else {
              await this.prisma.ztteam_reels
                .update({
                  where: { id: matchedDb.dbId },
                  data: { current_views: views, last_view_checked_at: new Date() },
                })
                .catch(() => null);
            }
          }

          if (createdAt < cutoffDate) continue;

          const firstDescLine = String(v.description || '')
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.length > 8);
          const resolvedTitle = matchedDb?.title || String(v.title || '').trim() || firstDescLine || '';
          const resolvedDesc = String(v.description || '').trim() || matchedDb?.caption || '';

          if (!resolvedTitle && !resolvedDesc) continue;

          candidatesMap.set(String(v.id), {
            id: String(v.id),
            title: resolvedTitle,
            description: resolvedDesc,
            views: Math.max(views, matchedDb?.views || 0),
            createdAt,
          });
        }
      } catch (fbErr: any) {
        this.logger.warn(
          `[ViralTopic] Không thể gọi Graph API /videos cho Page "${page.name}" (fallback DB): ${fbErr.response?.data?.error?.message || fbErr.message}`,
        );
      }
    }

    /** 3. Bổ sung các bài đã đăng lưu trong DB (trường hợp Graph API tạm lỗi hoặc bài đã có current_views) */
    for (const row of [...postedImages, ...postedReels]) {
      const idKey = row.fb_post_id || row.id;
      const shortKey = idKey.includes('_') ? idKey.split('_')[1] : idKey;
      if (candidatesMap.has(idKey) || candidatesMap.has(shortKey)) continue;

      const views = Number(row.current_views) || 0;
      if (views <= 0) continue;
      candidatesMap.set(shortKey, {
        id: shortKey,
        title: row.wp_post_title || '',
        description: row.ai_caption || '',
        views,
        createdAt: row.posted_at ? new Date(row.posted_at) : new Date(),
      });
    }

    /** 4. Lọc video đạt ngưỡng cắn đề xuất & chọn video có lượt xem cao nhất */
    const viralCandidates = Array.from(candidatesMap.values())
      .filter((c) => c.views >= minViews && (c.title || c.description))
      .sort((a, b) => b.views - a.views || b.createdAt.getTime() - a.createdAt.getTime());

    const topVideo = viralCandidates[0];

    if (!topVideo) {
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          detected_viral_topic: null,
          detected_viral_topic_vi: null,
          detected_viral_keywords: [],
          detected_viral_post_id: null,
          detected_viral_post_title: null,
          detected_viral_post_views: 0,
          detected_viral_updated_at: new Date(),
        },
      });
      const totalQueueCount = await this.prisma.ztteam_images.count({
        where: { page_id: page.id, is_posted: false, status: { not: 'FAILED' } },
      });
      return {
        success: true,
        detected: false,
        viralTopic: null,
        matchedQueueCount: 0,
        totalQueueCount,
        message: `Chưa có video nào trong ${lookbackDays} ngày qua đạt ngưỡng ${minViews.toLocaleString('vi-VN')} lượt xem trên Page "${page.name}".`,
      };
    }

    /** 5. Nếu video top view vẫn là video đã phân tích trước đó (và không ép làm mới), chỉ cập nhật view */
    let viralTopic: ZTTeamViralTopic | null = null;
    const isSameTopPost =
      !options?.forceRefresh &&
      page.detected_viral_post_id === topVideo.id &&
      Boolean(page.detected_viral_topic) &&
      Array.isArray(page.detected_viral_keywords) &&
      page.detected_viral_keywords.length > 0;

    if (isSameTopPost) {
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          detected_viral_post_views: topVideo.views,
          detected_viral_updated_at: new Date(),
        },
      });
      viralTopic = ztteam_extractPageViralTopic({
        ...page,
        topic_priority_enabled: true,
        detected_viral_post_views: topVideo.views,
      });
    } else {
      const extracted = await this.aiService.ztteam_extractVideoTopic(topVideo.title, topVideo.description);
      viralTopic = {
        ...extracted,
        sourcePostId: topVideo.id,
        sourcePostTitle: topVideo.title,
        sourcePostViews: topVideo.views,
      };

      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          detected_viral_topic: viralTopic.topic,
          detected_viral_topic_vi: viralTopic.topicVi,
          detected_viral_keywords: viralTopic.keywords,
          detected_viral_post_id: topVideo.id,
          detected_viral_post_title: topVideo.title.slice(0, 500),
          detected_viral_post_views: topVideo.views,
          detected_viral_updated_at: new Date(),
        },
      });

      this.logger.log(
        `[ViralTopic] 🔥 Page "${page.name}" bắt được chủ đề cắn đề xuất: "${viralTopic.topicVi}" (${viralTopic.topic}) từ video "${topVideo.title}" (${topVideo.views.toLocaleString('vi-VN')} views).`,
      );
    }

    /** 6. Gắn nhãn ngữ nghĩa bằng AI cho các bài chưa có topic_label trong hàng đợi của Page */
    if (viralTopic) {
      await this.ztteam_tagUntaggedQueueForPage(page.id, viralTopic);
    }

    /** 7. Đếm số bài trong hàng đợi hiện khớp chủ đề đề xuất */
    const queueItems = await this.prisma.ztteam_images.findMany({
      where: { page_id: page.id, is_posted: false, status: { not: 'FAILED' } },
      select: { wp_post_title: true, ai_caption: true, topic_label: true, topic_keywords: true },
    });

    const matchedQueueCount = viralTopic
      ? queueItems.filter(
          (item) =>
            ztteam_scoreTopicMatch(
              {
                title: item.wp_post_title,
                caption: item.ai_caption,
                topicLabel: item.topic_label,
                topicKeywords: item.topic_keywords,
              },
              viralTopic,
            ).matched,
        ).length
      : 0;

    return {
      success: true,
      detected: Boolean(viralTopic),
      viralTopic,
      matchedQueueCount,
      totalQueueCount: queueItems.length,
      message: viralTopic
        ? `Đã bắt chủ đề đề xuất "${viralTopic.topicVi}" (${topVideo.views.toLocaleString('vi-VN')} views). Hiện có ${matchedQueueCount}/${queueItems.length} bài trong hàng đợi khớp chủ đề này!`
        : 'Không thể xác định chủ đề đề xuất.',
    };
  }

  /**
   * Gắn nhãn topic_label & topic_keywords cho tối đa 30 bài chưa gắn nhãn trong hàng đợi của Page
   * bằng đúng 1 lần gọi AI batch để bắt khớp ngữ nghĩa sâu.
   */
  async ztteam_tagUntaggedQueueForPage(pageId: string, viralTopic: ZTTeamViralTopic): Promise<number> {
    const [untaggedImages, untaggedReels] = await Promise.all([
      this.prisma.ztteam_images.findMany({
        where: {
          page_id: pageId,
          is_posted: false,
          status: { not: 'FAILED' },
          topic_label: null,
        },
        select: { id: true, wp_post_title: true, ai_caption: true },
        orderBy: { created_at: 'desc' },
        take: 25,
      }),
      this.prisma.ztteam_reels.findMany({
        where: {
          page_id: pageId,
          is_posted: false,
          status: { not: 'FAILED' },
          topic_label: null,
        },
        select: { id: true, wp_post_title: true, ai_caption: true },
        orderBy: { created_at: 'desc' },
        take: 5,
      }),
    ]);

    const batchCandidates = [
      ...untaggedImages.map((i) => ({
        id: `img:${i.id}`,
        title: i.wp_post_title,
        excerpt: i.ai_caption,
      })),
      ...untaggedReels.map((r) => ({
        id: `reel:${r.id}`,
        title: r.wp_post_title,
        excerpt: r.ai_caption,
      })),
    ];

    if (batchCandidates.length === 0) return 0;

    const results = await this.aiService.ztteam_batchClassifyTopicMatches(viralTopic, batchCandidates);
    let updatedCount = 0;

    for (const res of results) {
      const [prefix, realId] = res.id.split(':');
      if (!realId) continue;

      const resolvedTopic = res.matched ? viralTopic.topic : res.topic || 'General History';
      const resolvedKeywords = res.matched
        ? Array.from(new Set([...res.keywords, ...viralTopic.keywords.slice(0, 4)]))
        : res.keywords;

      if (prefix === 'img') {
        await this.prisma.ztteam_images
          .update({
            where: { id: realId },
            data: { topic_label: resolvedTopic, topic_keywords: resolvedKeywords },
          })
          .catch(() => null);
        updatedCount++;
      } else if (prefix === 'reel') {
        await this.prisma.ztteam_reels
          .update({
            where: { id: realId },
            data: { topic_label: resolvedTopic, topic_keywords: resolvedKeywords },
          })
          .catch(() => null);
        updatedCount++;
      }
    }

    if (updatedCount > 0) {
      this.logger.log(`[ViralTopic] Đã gắn nhãn chủ đề AI cho ${updatedCount} bài trong hàng đợi Page #${pageId}.`);
    }
    return updatedCount;
  }

  /** Xóa chủ đề đang lưu để hệ thống quét lại từ đầu ở nhịp tiếp theo */
  async ztteam_clearViralTopicForPage(pageId: string, userId: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { OR: [{ id: pageId }, { fb_page_id: pageId }] },
      include: { fb_account: true },
    });
    if (!page) {
      throw new Error('Fanpage không tồn tại');
    }

    const caller = await this.prisma.ztteam_users.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (caller?.role !== 'ADMIN' && page.fb_account?.owner_user_id !== userId) {
      throw new Error('Bạn không có quyền thao tác với Fanpage này');
    }

    await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: {
        detected_viral_topic: null,
        detected_viral_topic_vi: null,
        detected_viral_keywords: [],
        detected_viral_post_id: null,
        detected_viral_post_title: null,
        detected_viral_post_views: 0,
        detected_viral_updated_at: null,
      },
    });

    return { success: true, message: 'Đã đặt lại chủ đề đề xuất của Fanpage.' };
  }
}
