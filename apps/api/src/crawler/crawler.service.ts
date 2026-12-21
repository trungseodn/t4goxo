import { Injectable, Logger, HttpException, HttpStatus, Inject, forwardRef } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFetcherService } from './fetcher.service';
import { ZTTeamWordpressService } from '../wordpress/wordpress.service';
import { ZTTeamStoryTestService } from '../story-test/story-test.service';
import { ZTTeamHookVideoService } from '../media/hook-video.service';
import { ztteam_getImagesPath, ztteam_getStorageRoot } from '../common/ztteam_storage.util';
import { ztteam_getNewsComment, ZTTEAM_NEWS_CAPTION_CTA } from '../common/ztteam_news_comment.util';
import { ZTTeamAIService } from '../ai/ai.service';
import { ztteam_detectEnglish, ZTTeamContentRejectedException, ZTTeamHistoryVerdict } from '../common/ztteam_content_filter.util';
import { ztteam_normalizeMaxScanPages } from '../common/ztteam_deep_scan.util';
import {
  ztteam_extractPageViralTopic,
  ztteam_pickBestPageWithTopicPriority,
  ztteam_sanitizeTopicKeywords,
} from '../common/ztteam_topic_filter.util';

@Injectable()
export class ZTTeamCrawlerService {
  private readonly logger = new Logger(ZTTeamCrawlerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fetcherService: ZTTeamFetcherService,
    private readonly wordpressService: ZTTeamWordpressService,
    private readonly hookVideoService: ZTTeamHookVideoService,
    @Inject(forwardRef(() => ZTTeamStoryTestService))
    private readonly storyTestService: ZTTeamStoryTestService,
    private readonly aiService: ZTTeamAIService,
  ) {}

  /**
   * ZTTeam: Cổng lọc chủ đề & ngôn ngữ. Kiểm tra ngôn ngữ tại chỗ trước (miễn phí), sau đó AI xét chủ đề.
   * Nếu AI không trả lời được thì KHÔNG cho bài đi qua.
   */
  private async ztteam_assertEnglishHistoryArticle(title: string, content: string): Promise<ZTTeamHistoryVerdict> {
    const language = ztteam_detectEnglish(`${title}\n${content}`);
    if (!language.isEnglish) {
      throw new ZTTeamContentRejectedException('NOT_ENGLISH', language.reason, title);
    }

    let verdict: ZTTeamHistoryVerdict;
    try {
      verdict = await this.aiService.ztteam_classifyHistoryArticle(title, content);
    } catch (e: any) {
      throw new ZTTeamContentRejectedException('AI_UNAVAILABLE', e.message, title);
    }

    if (!verdict.isEnglish) {
      throw new ZTTeamContentRejectedException('NOT_ENGLISH', verdict.reason, title);
    }
    if (!verdict.isHistory) {
      throw new ZTTeamContentRejectedException('OFF_TOPIC', verdict.reason, title);
    }
    this.logger.log(`[LỌC CHỦ ĐỀ] Nhận bài lịch sử: "${title}" (${verdict.topic ? `Chủ đề: ${verdict.topic} | ` : ''}${verdict.reason})`);
    return verdict;
  }

  /**
   * Complete automated story processing pipeline:
   * 1. Crawl clean story content via Smart Proxy (bypasses Cloudflare / geo-block)
   * 2. Sử dụng ảnh gốc chất lượng cao từ nguồn bài viết
   * 3. Post full story + 2K image (as Featured Image) to WordPress target site
   * 4. Prepare Fanpage post resource:
   *    - Attached image: Ảnh gốc bài viết từ nguồn crawl
   *    - Content: TITLE VIẾT HOA + Part 1 / Hook kịch tính
   *    - First comment: Link đọc full câu chuyện trên website đích (tuỳ chọn)
   */
  async ztteam_crawlAndPublishStory(params: {
    sourceId?: string;
    sourceUrl: string;
    targetSiteId: string;
    pageId?: string;
    addLinkToComment?: boolean;
    sourceCategory?: string;
    existingImageUrl?: string;
    forceRecreate?: boolean;
    keepContentImages?: boolean;
  }): Promise<{
    success: boolean;
    title: string;
    wpPostId: number;
    wpPostUrl: string;
    image2kUrl: string;
    fanpageCaption: string;
    firstComment?: string;
    pageId?: string;
    imageId?: string;
  }> {
    const {
      sourceUrl,
      targetSiteId,
      pageId,
      addLinkToComment = true,
      sourceCategory,
      existingImageUrl,
      forceRecreate = false,
      keepContentImages = true,
    } = params;

    this.logger.log(`Starting Crawl -> 2K AI Image -> WordPress -> Fanpage pipeline for: ${sourceUrl}`);

    /** 0. PRE-FLIGHT CHECK: Xác thực quyền WordPress trước khi gọi AI tạo ảnh tốn phí */
    await this.wordpressService.ztteam_verifySite(targetSiteId);

    /** 1. Fetch & clean story from source URL */
    const storyData = await this.fetcherService.ztteam_fetchUrlData(sourceUrl);
    if (!storyData || !storyData.title || !storyData.content) {
      throw new HttpException('Không thể lấy nội dung câu chuyện từ link nguồn', HttpStatus.BAD_REQUEST);
    }

    const cleanContent = this.fetcherService.ztteam_cleanStoryContent(storyData.content);
    const storyTitle = storyData.title.trim();

    /** ZTTeam Gatekeeper: Kiểm duyệt chất lượng tiêu đề và nội dung */
    const validation = this.fetcherService.ztteam_validateStoryArticle(storyTitle, cleanContent);
    if (!validation.isValid) {
      throw new HttpException(`Nội dung không đạt tiêu chuẩn bài viết (${validation.reason})`, HttpStatus.BAD_REQUEST);
    }

    /** 1.0 Chỉ nhận bài TIẾNG ANH thuộc chủ đề LỊCH SỬ - chặn trước khi tải ảnh, đăng WordPress và chia bài cho Fanpage */
    const historyVerdict = await this.ztteam_assertEnglishHistoryArticle(storyTitle, cleanContent);
    const detectedTopicLabel = historyVerdict.topic || null;
    const detectedTopicKeywords = ztteam_sanitizeTopicKeywords(
      historyVerdict.topicKeywords || [],
      detectedTopicLabel,
    );

    /** 1.1 Tải và lưu trữ ảnh gốc từ website nguồn vào ổ cứng VPS làm bản dự phòng an toàn */
    let sourceBackupImageUrl: string | null = null;
    let sourceBackupLocalPath: string | null = null;
    const rawCandidateImage = storyData.image || (storyData.images && storyData.images.length > 0 ? storyData.images[0] : null);

    if (rawCandidateImage) {
      try {
        const savedSource = await this.fetcherService.ztteam_downloadAndSaveSourceImage(rawCandidateImage, storyTitle);
        sourceBackupImageUrl = savedSource.storageUrl;
        sourceBackupLocalPath = savedSource.localPath;
      } catch (backupErr: any) {
        this.logger.warn(`Không thể tải ảnh gốc dự phòng (${rawCandidateImage}): ${backupErr.message}`);
      }
    }

    /** 2. Xử lý ảnh: Sử dụng trực tiếp 100% ảnh gốc từ website nguồn */
    let image2kUrl = existingImageUrl || '';
    let imageLocalPath = '';
    let currentTemplateId = 'source_original';

    if (sourceBackupImageUrl && sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
      image2kUrl = sourceBackupImageUrl;
      imageLocalPath = sourceBackupLocalPath;
      this.logger.log(`Sử dụng ảnh gốc từ nguồn crawl: ${image2kUrl}`);
    } else if (existingImageUrl) {
      image2kUrl = existingImageUrl;
      if (image2kUrl.startsWith('/storage/')) {
        imageLocalPath = path.join(ztteam_getStorageRoot(), image2kUrl.replace('/storage/', ''));
      }
    } else {
      const existingImgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          wp_post_title: storyTitle,
          image_url: { not: null }
        },
        select: { image_url: true, template_id: true }
      });
      if (existingImgRecord && existingImgRecord.image_url) {
        image2kUrl = existingImgRecord.image_url;
        currentTemplateId = existingImgRecord.template_id || 'source_original';
      }
    }

    if (!image2kUrl || !imageLocalPath || !fs.existsSync(imageLocalPath)) {
      if (sourceBackupImageUrl && sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
        image2kUrl = sourceBackupImageUrl;
        imageLocalPath = sourceBackupLocalPath;
      } else {
        throw new Error(`[KHÔNG ĐỦ ĐIỀU KIỆN] Bài viết "${storyTitle}" không có ảnh gốc từ nguồn crawl.`);
      }
    }

    /** 3. Post to WordPress Target Site with 2K image as Featured Media */
    const contentForWp = (keepContentImages && storyData.cleanHtmlWithImages)
      ? storyData.cleanHtmlWithImages
      : cleanContent;

    const wpResult = await this.wordpressService.ztteam_createPost(targetSiteId, {
      title: storyTitle,
      content: contentForWp,
      excerpt: cleanContent.substring(0, 200) + '...',
      categories: sourceCategory ? [Number(sourceCategory)] : undefined,
      imageUrl: image2kUrl,
    });

    this.logger.log(`Posted to WordPress: ID=${wpResult.id}, URL=${wpResult.url}`);

    /** 4. Prepare Fanpage Resource: TITLE VIẾT HOA + Part 1 Hook + Part 2 cho comment */
    const titleUppercase = storyTitle.toUpperCase();
    const { part1, part2 } = this.fetcherService.ztteam_extractStoryParts(cleanContent, 900, 700);

    /** 5. Determine Target Fanpage (Exclusive 1 Post per Fanpage across same Source & Category) */
    const targetPages: any[] = [];

    /** ZTTeam: Kiểm tra xem Website WordPress đích có đang bật Chế độ Đăng Thủ Công không */
    const targetSiteConfig = await this.prisma.ztteam_target_sites.findUnique({
      where: { id: targetSiteId },
      select: { is_manual: true }
    });

    if (targetSiteConfig?.is_manual) {
      this.logger.log(`Target Site #${targetSiteId} được cấu hình [CHẾ ĐỘ ĐĂNG THỦ CÔNG]. Chuyển thẳng bài viết vào Kho Đăng Thủ Công độc lập.`);
    } else if (pageId) {
      const p = await this.prisma.ztteam_pages.findUnique({ where: { id: pageId } });
      if (p) targetPages.push(p);
    } else {
      /** Find candidate active pages sharing this target site & category */
      let candidatePages: any[] = [];

      if (sourceCategory) {
        /** Specific Category Source: Match pages configured for this category OR pages accepting all categories */
        const linkedSources = await this.prisma.ztteam_page_sources.findMany({
          where: {
            target_site_id: targetSiteId,
            is_active: true,
            OR: [
              { target_category_id: null },
              { target_category_id: '' },
              { target_category_id: String(sourceCategory) }
            ],
          },
          include: { page: true },
        });
        for (const ls of linkedSources) {
          if (ls.page && ls.page.is_active && !candidatePages.some(tp => tp.id === ls.page.id)) {
            candidatePages.push(ls.page);
          }
        }
      } else {
        /** General Source (sourceCategory is empty/undefined):
         * All active pages linked to this target site can receive articles!
         */
        const linkedSources = await this.prisma.ztteam_page_sources.findMany({
          where: {
            target_site_id: targetSiteId,
            is_active: true,
          },
          include: { page: true },
        });
        for (const ls of linkedSources) {
          if (ls.page && ls.page.is_active && !candidatePages.some(tp => tp.id === ls.page.id)) {
            candidatePages.push(ls.page);
          }
        }
      }

      /** Check which pages have ALREADY posted or queued this WP post (by ID, Title, or URL across Images & Reels) */
      const wpResultIdStr = wpResult.id.toString();
      const storyTitleTrimmed = storyTitle.trim();

      const existingAssignments = await this.prisma.ztteam_images.findMany({
        where: {
          OR: [
            { wp_post_id: wpResultIdStr },
            ...(storyTitleTrimmed ? [{ wp_post_title: storyTitleTrimmed }] : []),
            ...(wpResult.url ? [{ wp_post_url: wpResult.url }] : [])
          ]
        },
        select: { page_id: true }
      });
      const usedPageIds = new Set(existingAssignments.map(a => a.page_id).filter(Boolean));

      const existingHistory = await this.prisma.ztteam_image_history.findMany({
        where: { wp_post_id: wpResultIdStr },
        select: { page_id: true }
      });
      existingHistory.forEach(h => {
        if (h.page_id) usedPageIds.add(h.page_id);
      });

      const existingReels = await this.prisma.ztteam_reels.findMany({
        where: {
          OR: [
            { wp_post_id: wpResultIdStr },
            ...(storyTitleTrimmed ? [{ wp_post_title: storyTitleTrimmed }] : []),
            ...(wpResult.url ? [{ wp_post_url: wpResult.url }] : [])
          ]
        },
        select: { page_id: true }
      });
      existingReels.forEach(r => {
        if (r.page_id) usedPageIds.add(r.page_id);
      });

      const existingReelHistory = await this.prisma.ztteam_reel_history.findMany({
        where: { wp_post_id: wpResultIdStr },
        select: { page_id: true }
      });
      existingReelHistory.forEach(rh => {
        if (rh.page_id) usedPageIds.add(rh.page_id);
      });

      /** ZTTeam: ĐỘC QUYỀN TOÀN CỤC - Nếu bài viết đã tồn tại ở bất kỳ Fanpage nào hoặc trong hệ thống, DỪNG LẠI không gán trùng */
      if (usedPageIds.size > 0 || existingAssignments.length > 0 || existingReels.length > 0) {
        this.logger.log(`Story #${wpResult.id} đã tồn tại trong hệ thống (gán cho: ${Array.from(usedPageIds).join(', ') || 'Kho thủ công'}). Bỏ qua chống trùng bài giữa các Fanpage.`);
        const existingImg = await this.prisma.ztteam_images.findFirst({
          where: { wp_post_id: wpResult.id.toString() },
        });
        return {
          success: true,
          title: storyTitle,
          wpPostId: wpResult.id,
          wpPostUrl: wpResult.url,
          image2kUrl,
          fanpageCaption: existingImg?.ai_caption || '',
          firstComment: existingImg?.ai_first_comment || undefined,
          pageId: existingImg?.page_id || undefined,
          imageId: existingImg?.id,
        };
      }

      /** Bài viết hoàn toàn mới chưa từng xuất hiện trên bất kỳ Page nào */
      if (candidatePages.length > 0) {
        /** Ưu tiên mềm theo chủ đề đang cắn đề xuất -> nếu nhiều Page cùng khớp hoặc không Page nào khớp thì cân bằng theo hàng chờ ít nhất */
        let chosenPage = candidatePages[0];
        if (candidatePages.length > 1) {
          const candidateIds = candidatePages.map((p) => p.id);
          const [queuedImages, queuedReels, lastAssigned] = await Promise.all([
            this.prisma.ztteam_images.groupBy({
              by: ['page_id'],
              where: { page_id: { in: candidateIds }, is_posted: false, status: { not: 'FAILED' } },
              _count: { _all: true },
            }),
            this.prisma.ztteam_reels.groupBy({
              by: ['page_id'],
              where: { page_id: { in: candidateIds }, is_posted: false, status: { not: 'FAILED' } },
              _count: { _all: true },
            }),
            this.prisma.ztteam_images.groupBy({
              by: ['page_id'],
              where: { page_id: { in: candidateIds } },
              _max: { created_at: true },
            }),
          ]);
          const queuedMap = new Map<string, number>();
          for (const row of [...queuedImages, ...queuedReels]) {
            if (row.page_id) queuedMap.set(row.page_id, (queuedMap.get(row.page_id) || 0) + row._count._all);
          }
          const lastMap = new Map<string, number>();
          for (const row of lastAssigned) {
            if (row.page_id && row._max.created_at) lastMap.set(row.page_id, new Date(row._max.created_at).getTime());
          }
          const pickResult = ztteam_pickBestPageWithTopicPriority(
            candidatePages.map((p) => ({
              pageId: p.id,
              queued: queuedMap.get(p.id) || 0,
              lastAssignedAt: lastMap.get(p.id) || 0,
              viralTopic: ztteam_extractPageViralTopic(p),
            })),
            {
              title: storyTitle,
              caption: cleanContent.slice(0, 1500),
              topicLabel: detectedTopicLabel,
              topicKeywords: detectedTopicKeywords,
            },
          );
          chosenPage = candidatePages.find((p) => p.id === pickResult.pageId) || candidatePages[0];
          if (pickResult.matchedTopic) {
            this.logger.log(
              `[Ưu tiên chủ đề đề xuất] Bài "${storyTitle}" khớp chủ đề "${pickResult.matchedTopicName}" (score=${pickResult.matchScore}) -> ưu tiên giao cho Page "${chosenPage.name}" (đang chờ: ${queuedMap.get(chosenPage.id) || 0})`,
            );
          } else {
            this.logger.log(`[Cân bằng hàng chờ] Page ${chosenPage.name} đang có ${queuedMap.get(chosenPage.id) || 0} bài chờ (ít nhất trong ${candidatePages.length} Page)`);
          }
        }
        targetPages.push(chosenPage);
        this.logger.log(`[Round-Robin Độc Quyền] Gán bài #${wpResult.id} duy nhất cho Page: ${chosenPage.name} (${chosenPage.id})`);
      } else {
        this.logger.log(`Nguồn cào (Target site #${targetSiteId}) không có Fanpage nào liên kết active. Tự động chuyển bài viết sang Kho Đăng Thủ Công.`);
      }
    }

    let createdImageId: string | undefined = undefined;

    for (const targetPage of targetPages) {
      /** Prepare Caption & First Comment based on True-Crime Cold Case standard */
      let fanpageCaption = '';
      let firstCommentText = '';

      try {
        const coldCase = await this.aiService.ztteam_generateColdCaseContent(
          storyTitle,
          cleanContent,
          targetPage?.ai_custom_prompt,
          wpResult.url
        );
        fanpageCaption = coldCase.fullCaption;
        firstCommentText = coldCase.commentText;
      } catch (aiErr: any) {
        this.logger.warn(`AI Cold Case generation error, using fallback: ${aiErr.message}`);
        const captionCTA = ZTTEAM_NEWS_CAPTION_CTA;
        fanpageCaption = `${titleUppercase}\n\n${part1}\n\n${captionCTA}`;
        firstCommentText = ztteam_getNewsComment(wpResult.url);
      }

      if (targetPage.add_link_to_caption && !fanpageCaption.includes(wpResult.url)) {
        fanpageCaption += `\n\nFull story: ${wpResult.url}`;
      }

      let imgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: targetPage.id,
          wp_post_id: wpResult.id.toString(),
        },
      });

      const shouldAutoQueueVideo = targetPage.post_format === 'reel' || targetPage.post_format === 'mixed';

      if (imgRecord) {
        imgRecord = await this.prisma.ztteam_images.update({
          where: { id: imgRecord.id },
          data: {
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: shouldAutoQueueVideo ? 'PENDING' : 'NONE',
            ...(detectedTopicLabel ? { topic_label: detectedTopicLabel } : {}),
            ...(detectedTopicKeywords.length > 0 ? { topic_keywords: detectedTopicKeywords } : {}),
            created_at: new Date(), /** Update timestamp to reflect exact recent crawl/render time */
            updated_at: new Date(),
          },
        });
      } else {
        imgRecord = await this.prisma.ztteam_images.create({
          data: {
            page_id: targetPage.id,
            wp_post_id: wpResult.id.toString(),
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED', /** Ready for publisher.cron to post to Facebook! */
            video_status: shouldAutoQueueVideo ? 'PENDING' : 'NONE',
            topic_label: detectedTopicLabel,
            topic_keywords: detectedTopicKeywords,
          },
        });
      }
      if (!createdImageId) createdImageId = imgRecord.id;

      /** Copy image to standard storage folder so publisher.cron and manual publish can find it */
      try {
        const targetDir = ztteam_getImagesPath(imgRecord.id);
        fs.mkdirSync(targetDir, { recursive: true });
        if (imageLocalPath && fs.existsSync(imageLocalPath)) {
          fs.copyFileSync(imageLocalPath, path.join(targetDir, 'output.png'));

          await this.prisma.ztteam_images.update({
            where: { id: imgRecord.id },
            data: {
              image_url: `/storage/images/${imgRecord.id}/output.png`,
            },
          });
        }

        /** Lưu bản sao ảnh gốc trực tiếp vào thư mục bài viết để sẵn sàng chuyển đổi */
        if (sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
          fs.copyFileSync(sourceBackupLocalPath, path.join(targetDir, 'source_original.png'));
        }
      } catch (copyErr: any) {
        this.logger.warn(`Failed to copy image to standard folder: ${copyErr.message}`);
      }

      /** Lưu vào lịch sử để vĩnh viễn không bao giờ có Fanpage nào khác lấy lại bài này */
      await this.prisma.ztteam_image_history.upsert({
        where: {
          page_id_wp_post_id: {
            page_id: targetPage.id,
            wp_post_id: wpResult.id.toString(),
          }
        },
        create: {
          page_id: targetPage.id,
          wp_post_id: wpResult.id.toString(),
        },
        update: {},
      });

      this.logger.log(`Created Fanpage ready-to-post image item: ${imgRecord.id} for Page ${targetPage.id} (${targetPage.name})`);

      /** ZTTeam: Nếu Fanpage cấu hình đăng Reel hoặc Mixed và chọn engine hook_image (mặc định), tự động render Video Hook sắc nét */
      if (shouldAutoQueueVideo) {
        const engine = (targetPage as any).video_engine || 'hook_image';
        if (engine === 'hook_image' || engine === 'text_story') {
          this.logger.log(`[Auto Video] Tự động render video ${engine} 10s cho bài viết ${imgRecord.id} (Page: ${targetPage.name})`);
          this.hookVideoService.ztteam_renderHookVideo(imgRecord.id).catch(err => {
            this.logger.error(`[Auto Video Error] ${err.message}`);
          });
        }
      }
    }

    /** ZTTeam: Trường hợp KHÔNG CÓ Fanpage nào hoạt động -> Lưu bài viết vào Kho Đăng Thủ Công độc lập (page_id = null) */
    if (targetPages.length === 0) {
      let fanpageCaption = '';
      let firstCommentText = '';

      try {
        const coldCase = await this.aiService.ztteam_generateColdCaseContent(
          storyTitle,
          cleanContent,
          null,
          wpResult.url
        );
        fanpageCaption = coldCase.fullCaption;
        firstCommentText = coldCase.commentText;
      } catch (aiErr: any) {
        this.logger.warn(`AI Cold Case generation error for manual queue, using fallback: ${aiErr.message}`);
        const captionCTA = ZTTEAM_NEWS_CAPTION_CTA;
        fanpageCaption = `${titleUppercase}\n\n${part1}\n\n${captionCTA}`;
        firstCommentText = ztteam_getNewsComment(wpResult.url);
      }

      let imgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: null,
          wp_post_id: wpResult.id.toString(),
        },
      });

      if (imgRecord) {
        imgRecord = await this.prisma.ztteam_images.update({
          where: { id: imgRecord.id },
          data: {
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: imgRecord.video_url ? 'COMPLETED' : 'PENDING',
            ...(detectedTopicLabel ? { topic_label: detectedTopicLabel } : {}),
            ...(detectedTopicKeywords.length > 0 ? { topic_keywords: detectedTopicKeywords } : {}),
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
      } else {
        imgRecord = await this.prisma.ztteam_images.create({
          data: {
            page_id: null,
            wp_post_id: wpResult.id.toString(),
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: 'PENDING',
            is_posted: false,
            topic_label: detectedTopicLabel,
            topic_keywords: detectedTopicKeywords,
          },
        });
      }
      if (!createdImageId) createdImageId = imgRecord.id;

      /** Copy image to standard storage folder */
      try {
        const targetDir = ztteam_getImagesPath(imgRecord.id);
        fs.mkdirSync(targetDir, { recursive: true });
        if (imageLocalPath && fs.existsSync(imageLocalPath)) {
          fs.copyFileSync(imageLocalPath, path.join(targetDir, 'output.png'));
          await this.prisma.ztteam_images.update({
            where: { id: imgRecord.id },
            data: {
              image_url: `/storage/images/${imgRecord.id}/output.png`,
            },
          });
        }
        if (sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
          fs.copyFileSync(sourceBackupLocalPath, path.join(targetDir, 'source_original.png'));
        }
      } catch (copyErr: any) {
        this.logger.warn(`Failed to copy image to standard folder: ${copyErr.message}`);
      }

      this.logger.log(`[Manual Studio] Created standalone manual post: ${imgRecord.id} (wp_post_id: ${wpResult.id}) with page_id = null`);

      /** Tự động tạo Video Hook 10s cho bài viết Kho Thủ Công */
      this.hookVideoService.ztteam_renderHookVideo(imgRecord.id).catch(err => {
        this.logger.error(`[Manual Store Hook Video Error] ${err.message}`);
      });
    }

    /** 6. Record to crawl history for Dashboard & UI tracking */
    try {
      let source: any = null;
      if (params.sourceId) {
        source = await this.prisma.ztteam_crawl_sources.findUnique({
          where: { id: params.sourceId },
        });
      }
      if (!source) {
        source = await this.prisma.ztteam_crawl_sources.findFirst({
          where: { target_site_id: targetSiteId },
        });
      }
      if (!source) {
        source = await this.prisma.ztteam_crawl_sources.create({
          data: {
            target_site_id: targetSiteId,
            source_url: sourceUrl,
            source_category: sourceCategory || 'manual',
            frequency_cron: '0 * * * *',
            enabled: false,
            extract_rules_json: JSON.stringify({ manual: true }),
          },
        });
      }

      await this.prisma.ztteam_crawl_history.upsert({
        where: {
          source_id_url: {
            source_id: source.id,
            url: sourceUrl,
          },
        },
        update: {
          title: storyTitle,
          status: 'SUCCESS',
        },
        create: {
          source_id: source.id,
          url: sourceUrl,
          title: storyTitle,
          status: 'SUCCESS',
        },
      });
    } catch (histErr: any) {
      this.logger.warn(`Failed to save crawl history: ${histErr.message}`);
    }

    const primaryPage = targetPages[0];
    const primaryCaption = `${titleUppercase}\n\n${part1}\n\n...FULL STORY IN THE COMMENT 👇👇👇` + (primaryPage?.add_link_to_caption ? `\n\n👉 Read full story here: ${wpResult.url}` : '');
    const primaryComment = part2 ? `${part2}\n\n👉 FULL STORY HERE 👇👇👇\n${wpResult.url}` : `👉 FULL STORY HERE 👇👇👇\n${wpResult.url}`;

    return {
      success: true,
      title: storyTitle,
      wpPostId: wpResult.id,
      wpPostUrl: wpResult.url,
      image2kUrl,
      fanpageCaption: primaryCaption,
      firstComment: primaryComment,
      pageId: primaryPage?.id,
      imageId: createdImageId,
    };
  }

  async ztteam_createSource(siteId: string, data: { sourceUrl: string; sourceCategory: string; frequencyCron: string; addLinkToComment?: boolean; batchSize?: number; keepContentImages?: boolean; maxScanPages?: number }) {
    try {
      const extractRules = {
        addLinkToComment: data.addLinkToComment !== undefined ? data.addLinkToComment : true,
        batchSize: data.batchSize ? Math.max(1, Math.min(10, Number(data.batchSize))) : 1,
        keepContentImages: data.keepContentImages !== undefined ? Boolean(data.keepContentImages) : true,
        maxScanPages: ztteam_normalizeMaxScanPages(data.maxScanPages),
      };
      return await this.prisma.ztteam_crawl_sources.create({
        data: {
          target_site_id: siteId,
          source_url: data.sourceUrl,
          source_category: data.sourceCategory,
          extract_rules_json: JSON.stringify(extractRules),
          frequency_cron: data.frequencyCron,
          enabled: true
        }
      });
    } catch (error: any) {
      this.logger.error('Failed to create crawl source', error);
      throw new HttpException('Failed to create crawl source', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  async ztteam_updateSource(sourceId: string, data: { sourceUrl: string; sourceCategory: string; frequencyCron: string; addLinkToComment?: boolean; batchSize?: number; keepContentImages?: boolean; maxScanPages?: number }) {
    const existing = await this.prisma.ztteam_crawl_sources.findUnique({ where: { id: sourceId } });
    let extractRules: any = {};
    try {
      extractRules = JSON.parse(existing?.extract_rules_json || '{}');
    } catch (e) {}

    /** Always clear out legacy targetPageId to ensure dynamic multi-page distribution */
    delete extractRules.targetPageId;

    if (data.addLinkToComment !== undefined) {
      extractRules.addLinkToComment = data.addLinkToComment;
    }
    if (data.batchSize !== undefined) {
      extractRules.batchSize = Math.max(1, Math.min(10, Number(data.batchSize)));
    }
    if (data.keepContentImages !== undefined) {
      extractRules.keepContentImages = Boolean(data.keepContentImages);
    }
    if (data.maxScanPages !== undefined) {
      extractRules.maxScanPages = ztteam_normalizeMaxScanPages(data.maxScanPages);
    }

    return this.prisma.ztteam_crawl_sources.update({
      where: { id: sourceId },
      data: {
        source_url: data.sourceUrl,
        source_category: data.sourceCategory,
        frequency_cron: data.frequencyCron,
        extract_rules_json: JSON.stringify(extractRules),
      }
    });
  }

  async ztteam_getSources(siteId: string) {
    const sources = await this.prisma.ztteam_crawl_sources.findMany({
      where: { target_site_id: siteId },
      orderBy: { created_at: 'desc' },
      include: {
        history: {
          orderBy: { created_at: 'desc' },
          take: 1
        }
      }
    });

    return sources.map((source: any) => {
      const lastCrawl = source.history && source.history.length > 0 ? source.history[0].created_at : null;
      let nextCrawl = null;
      
      if (source.enabled) {
        let intervalMs = 1 * 60 * 60 * 1000;
        switch (source.frequency_cron) {
          case '0 */5 * * * *': intervalMs = 5 * 60 * 1000; break;
          case '0 */15 * * * *': intervalMs = 15 * 60 * 1000; break;
          case '0 */30 * * * *': intervalMs = 30 * 60 * 1000; break;
          case '0 */1 * * *': intervalMs = 1 * 60 * 60 * 1000; break;
          case '0 */2 * * *': intervalMs = 2 * 60 * 60 * 1000; break;
          case '0 */3 * * *': intervalMs = 3 * 60 * 60 * 1000; break;
          case '0 */6 * * *': intervalMs = 6 * 60 * 60 * 1000; break;
          case '0 */12 * * *': intervalMs = 12 * 60 * 60 * 1000; break;
          case '0 0 * * *': intervalMs = 24 * 60 * 60 * 1000; break;
        }
        
        if (lastCrawl) {
          nextCrawl = new Date(new Date(lastCrawl).getTime() + intervalMs);
        } else {
          nextCrawl = new Date();
        }
      }

      const { history, ...rest } = source;
      return {
        ...rest,
        last_crawled_at: lastCrawl,
        next_crawl_at: nextCrawl
      };
    });
  }

  async ztteam_deleteSource(sourceId: string) {
    return this.prisma.ztteam_crawl_sources.delete({
      where: { id: sourceId }
    });
  }

  async ztteam_toggleSource(sourceId: string, enabled: boolean) {
    return this.prisma.ztteam_crawl_sources.update({
      where: { id: sourceId },
      data: { enabled }
    });
  }

  async ztteam_getHistory(sourceId: string, limit = 50) {
    return this.prisma.ztteam_crawl_history.findMany({
      where: { 
        source_id: sourceId,
        url: { not: 'SYNC_CHECK' }
      },
      orderBy: { created_at: 'desc' },
      take: limit
    });
  }

  async ztteam_deleteHistory(sourceId: string) {
    await this.prisma.ztteam_crawl_history.deleteMany({
      where: { source_id: sourceId }
    });
    return { success: true };
  }
}
