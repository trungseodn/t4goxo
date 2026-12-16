import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFetcherService } from './fetcher.service';
import { ZTTeamWordpressService } from '../wordpress/wordpress.service';
import { ZTTeamCrawlerService } from './crawler.service';
import Parser from 'rss-parser';
import { ZTTeamContentRejectedException } from '../common/ztteam_content_filter.util';
import { ztteam_articleSlugKey, ztteam_isPostSitemap, ztteam_parseSitemap } from '../common/ztteam_sitemap.util';
import { ztteam_normalizeMaxScanPages, ztteam_planScanPages } from '../common/ztteam_deep_scan.util';
import { TelegramService, ztteam_extractErrorMessage } from '../telegram/telegram.service';

@Injectable()
export class ZTTeamCrawlerCron implements OnApplicationBootstrap {
  private readonly logger = new Logger(ZTTeamCrawlerCron.name);
  private rssParser: Parser;
  private isRunning = false;
  private lastStartedAt = 0;
  private lastAiUnavailableAlertAt = 0;
  /** Danh sách bài từ sitemap của từng website, giữ 1 giờ để không tải lại file lớn ở mỗi lượt cào */
  private readonly sitemapCache = new Map<string, { fetchedAt: number; urls: string[] }>();
  private readonly MAX_CRAWL_LOCK_DURATION_MS = 15 * 60 * 1000; /** 15 phút tối đa */

  constructor(
    private readonly prisma: PrismaService,
    private readonly fetcherService: ZTTeamFetcherService,
    private readonly wordpressService: ZTTeamWordpressService,
    private readonly telegramService: TelegramService,
    private readonly crawlerService: ZTTeamCrawlerService,
  ) {
    this.rssParser = new Parser({
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      },
    });
  }

  onApplicationBootstrap() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      this.logger.log('Auto-Crawler Cron is disabled via ENABLE_AUTO_CRON=false');
      return;
    }
    this.logger.log('Application started, triggering initial crawler run...');
    this.ztteam_handleCron();
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }
    if (this.isRunning) {
      const runningDuration = Date.now() - this.lastStartedAt;
      if (runningDuration > this.MAX_CRAWL_LOCK_DURATION_MS) {
        this.logger.error(`[WATCHDOG RECOVERY] Auto-Crawler Cron has been running for ${Math.round(runningDuration / 60000)} mins (limit exceeded). Force releasing lock to resume automated operations.`);
        this.isRunning = false;
        this.telegramService.ztteam_sendMessage(
          `🚨 <b>[AUTO-CRAWLER WATCHDOG RESET]</b>\n` +
          `Hệ thống phát hiện tiến trình cào bài bị kẹt lock quá 15 phút (có khả năng do server nguồn giữ socket treo).\n` +
          `Watchdog đã tự động giải phóng lock an toàn để khôi phục cào bài tự động.`
        ).catch(() => {});
      } else {
        this.logger.warn(`Crawler cron is already running (${Math.round(runningDuration / 1000)}s), skipping this tick`);
        return;
      }
    }
    this.isRunning = true;
    this.lastStartedAt = Date.now();
    this.logger.log('Starting Auto-Crawler Cron...');

    try {
      const sources = await this.prisma.ztteam_crawl_sources.findMany({
        where: { enabled: true },
        include: { target_site: true },
        take: 50, /** Batch limit */
      });

      for (const source of sources) {
        if (!source.target_site) continue;
        
        /** Determine the interval in milliseconds based on frequency_cron */
        let intervalMs = 0;
        switch (source.frequency_cron) {
          case '0 */5 * * * *': intervalMs = 5 * 60 * 1000; break;
          case '0 */15 * * * *': intervalMs = 15 * 60 * 1000; break;
          case '0 */30 * * * *': intervalMs = 30 * 60 * 1000; break;
          case '0 */1 * * *': intervalMs = 1 * 60 * 60 * 1000; break;
          case '0 */2 * * *': intervalMs = 2 * 60 * 60 * 1000; break;
          case '0 */3 * * *': intervalMs = 3 * 60 * 60 * 1000; break;
          case '0 */4 * * *': intervalMs = 4 * 60 * 60 * 1000; break;
          case '0 */6 * * *': intervalMs = 6 * 60 * 60 * 1000; break;
          case '0 */12 * * *': intervalMs = 12 * 60 * 60 * 1000; break;
          case '0 0 * * *': intervalMs = 24 * 60 * 60 * 1000; break;
          default: intervalMs = 60 * 60 * 1000; /** Default 1 hour instead of 2 mins */
        }

        /** Check last crawl time */
        const lastCrawl = await this.prisma.ztteam_crawl_history.findFirst({
          where: { source_id: source.id },
          orderBy: { created_at: 'desc' }
        });

        if (lastCrawl) {
          const timeSinceLastCrawl = Date.now() - new Date(lastCrawl.created_at).getTime();
          if (timeSinceLastCrawl < intervalMs) {
            this.logger.debug(`Skipping source ${source.source_url} (Crawled recently. Next run in ${Math.round((intervalMs - timeSinceLastCrawl) / 60000)} mins)`);
            continue;
          }
        }

        this.logger.log(`Crawling source: ${source.source_url} for site: ${source.target_site.wp_url}`);
        
        try {
          const SOURCE_TIMEOUT_MS = 5 * 60 * 1000; /** 5 phút tối đa cho mỗi nguồn */
          await Promise.race([
            this.ztteam_crawlSource(source),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`Timeout 5 phút khi cào nguồn: ${source.source_url}`)), SOURCE_TIMEOUT_MS)
            )
          ]);
        } catch (error: any) {
          this.logger.error(`Failed to crawl source ${source.id}: ${error.message}`);
        }
      }
    } catch (error: any) {
      this.logger.error(`Crawler cron failed: ${error.message}`);
    } finally {
      this.isRunning = false;
      this.logger.log('Auto-Crawler Cron finished.');
    }
  }

  /**
   * ZTTeam: Tạo URL phân trang linh hoạt cho nguồn cào bài viết (hỗ trợ WordPress và CMS thông dụng)
   */
  private ztteam_generatePageUrl(sourceUrl: string, pageNum: number): string {
    if (pageNum <= 1) {
      return sourceUrl;
    }
    try {
      const urlObj = new URL(sourceUrl);
      let pathname = urlObj.pathname;
      if (/\/page\/\d+\/?$/i.test(pathname)) {
        pathname = pathname.replace(/\/page\/\d+\/?$/i, `/page/${pageNum}/`);
      } else {
        pathname = pathname.replace(/\/+$/, '') + `/page/${pageNum}/`;
      }
      urlObj.pathname = pathname;
      return urlObj.toString();
    } catch {
      return sourceUrl;
    }
  }

  /**
   * ZTTeam: Bóc tách danh sách link bài viết chuẩn từ một trang chỉ định (hỗ trợ RSS, Cheerio HTML và Smart Proxy)
   */
  private async ztteam_extractArticleLinksFromPage(pageUrl: string, source: any, pageNum: number): Promise<string[]> {
    const extractedSet = new Set<string>();

    /** Nếu là trang 1 và URL nguồn có thể là RSS feed */
    if (pageNum === 1) {
      try {
        const feed = await this.rssParser.parseURL(pageUrl);
        if (feed.items && feed.items.length > 0) {
          const baseUrl = new URL(pageUrl);
          for (const item of feed.items) {
            if (item.link && this.fetcherService.ztteam_isArticleUrl(item.link, baseUrl.hostname)) {
              extractedSet.add(item.link);
              if (extractedSet.size >= 15) break;
            }
          }
          if (extractedSet.size > 0) {
            return Array.from(extractedSet);
          }
        }
      } catch (e) {
        /** Không phải RSS feed, tiếp tục cào bằng HTML trực tiếp */
      }
    }

    /** Bóc tách HTML trực tiếp */
    try {
      const html = await this.fetcherService.ztteam_fetchHtml(pageUrl);
      const cheerio = require('cheerio');
      const $ = cheerio.load(html);

      /** Loại bỏ các thành phần menu, widget, sidebar, pagination để tránh cào nhầm */
      $('header, footer, nav, aside, .sidebar, .widget, .menu, #menu, .nav-menu, .navigation, .pagination, .breadcrumbs, .breadcrumb, .site-header, .site-footer, .top-bar, .sub-menu, .dropdown-menu').remove();

      const baseUrl = new URL(pageUrl);
      const articleSelectors = [
        'article a',
        'h1 a', 'h2 a', 'h3 a', 'h4 a',
        '.entry-title a', '.post-title a', '.card-title a', '.story-card a', '.article-card a',
        '.post-item a', '.blog-post a', '.story-item a', '.item-title a'
      ];

      $(articleSelectors.join(', ')).each((_: number, el: any) => {
        let href = $(el).attr('href');
        if (!href) return;
        try {
          if (href.startsWith('/')) {
            href = `${baseUrl.origin}${href}`;
          }
          const linkUrl = new URL(href);
          if (this.fetcherService.ztteam_isArticleUrl(linkUrl.href, baseUrl.hostname)) {
            extractedSet.add(linkUrl.href);
          }
        } catch {}
      });

      if (extractedSet.size < 5) {
        $('a').each((_: number, el: any) => {
          let href = $(el).attr('href');
          if (!href) return;
          try {
            if (href.startsWith('/')) {
              href = `${baseUrl.origin}${href}`;
            }
            const linkUrl = new URL(href);
            if (this.fetcherService.ztteam_isArticleUrl(linkUrl.href, baseUrl.hostname)) {
              extractedSet.add(linkUrl.href);
            }
          } catch {}
        });
      }

      if (extractedSet.size === 0) {
        this.logger.log(`No direct HTML article links on ${pageUrl}. Falling back to Smart Proxy extraction...`);
        const proxyLinks = await this.fetcherService.ztteam_extractArticleLinksViaProxy(pageUrl);
        for (const pl of proxyLinks) {
          extractedSet.add(pl);
        }
      }
    } catch (htmlErr: any) {
      this.logger.warn(`Direct HTML scrape failed for ${pageUrl}: ${htmlErr.message}. Attempting Smart Proxy extraction...`);
      try {
        const proxyLinks = await this.fetcherService.ztteam_extractArticleLinksViaProxy(pageUrl);
        for (const pl of proxyLinks) {
          extractedSet.add(pl);
        }
      } catch (proxyErr: any) {
        this.logger.error(`Smart proxy extraction also failed for ${pageUrl}: ${proxyErr.message}`);
      }
    }

    return Array.from(extractedSet).slice(0, 15);
  }

  /**
   * ZTTeam: Khi các trang danh sách đã hết bài mới, lấy tiếp bài cũ hơn từ sitemap công khai của website.
   * Chỉ áp dụng khi nguồn là TRANG CHỦ - nguồn là một chuyên mục thì sitemap sẽ kéo về bài ngoài chuyên mục đó.
   */
  private async ztteam_findUncrawledFromSitemap(source: any, limit = 15): Promise<string[]> {
    try {
      const base = new URL(source.source_url);
      if (base.pathname.replace(/\/+$/, '') !== '') return [];

      let cached = this.sitemapCache.get(base.origin);
      if (!cached || Date.now() - cached.fetchedAt > 60 * 60 * 1000) {
        cached = { fetchedAt: Date.now(), urls: await this.ztteam_fetchSitemapArticles(base) };
        this.sitemapCache.set(base.origin, cached);
      }
      if (cached.urls.length === 0) return [];

      /** Đối chiếu với lịch sử của MỌI nguồn để không lấy lại bài đăng trùng giữa các website cùng hệ thống */
      const history = await this.prisma.ztteam_crawl_history.findMany({
        where: { url: { not: 'SYNC_CHECK' } },
        select: { url: true },
      });
      const processed = new Set(history.map(h => ztteam_articleSlugKey(h.url)));

      const result: string[] = [];
      for (const url of cached.urls) {
        const key = ztteam_articleSlugKey(url);
        if (processed.has(key)) continue;
        processed.add(key);
        result.push(url);
        if (result.length >= limit) break;
      }
      this.logger.log(`[Sitemap] ${base.hostname}: ${cached.urls.length} bài trong sitemap, lấy ${result.length} bài chưa xử lý.`);
      return result;
    } catch (e: any) {
      this.logger.warn(`[Sitemap] Không đọc được sitemap của ${source.source_url}: ${e.message}`);
      return [];
    }
  }

  private async ztteam_fetchSitemapArticles(base: URL): Promise<string[]> {
    const root = ztteam_parseSitemap(await this.fetcherService.ztteam_fetchHtml(`${base.origin}/sitemap.xml`));
    const urls = [...root.urls];
    for (const child of root.children.filter(ztteam_isPostSitemap).slice(0, 5)) {
      if (new URL(child).hostname !== base.hostname) continue;
      try {
        urls.push(...ztteam_parseSitemap(await this.fetcherService.ztteam_fetchHtml(child)).urls);
      } catch (e: any) {
        this.logger.warn(`[Sitemap] Bỏ qua ${child}: ${e.message}`);
      }
    }
    return Array.from(new Set(urls)).filter(url => this.fetcherService.ztteam_isArticleUrl(url, base.hostname));
  }

  private async ztteam_crawlSource(source: any) {
    /** 1. Quét phân trang: trang 1 lấy bài mới, sau đó CÀO SÂU từ trang đã dừng lần trước (mặc định 100 trang, tối đa 1000) */
    const urlsToFetch: string[] = [];
    let sourceRules: any = {};
    try { sourceRules = JSON.parse(source.extract_rules_json || '{}'); } catch (e) {}
    const maxScanPages = ztteam_normalizeMaxScanPages(sourceRules.maxScanPages);
    const savedCursor = Number(sourceRules.deepScanCursor) || 2;
    const pagesToScan = ztteam_planScanPages(savedCursor, maxScanPages);
    let nextCursor = pagesToScan.length > 1 ? pagesToScan[1] : 2;
    let reachedEnd = false;
    const scanDeadline = Date.now() + 90 * 1000; /** Giữ thời gian cho bước xử lý bài trong giới hạn 5 phút của mỗi nguồn */
    const seenOnPreviousPages = new Set<string>();

    for (const p of pagesToScan) {
      if (p > 1 && Date.now() > scanDeadline) {
        this.logger.log(`[Cào sâu] Hết thời gian quét lượt này ở trang ${p}, lượt sau quét tiếp.`);
        break;
      }
      const pageUrl = this.ztteam_generatePageUrl(source.source_url, p);
      this.logger.log(`[Trang ${p}/${maxScanPages}] Đang quét link bài viết từ nguồn: ${pageUrl}`);

      let pageArticles: string[] = [];
      try {
        const PAGE_TIMEOUT_MS = 60 * 1000; /** 60s max per page link extraction */
        pageArticles = await Promise.race([
          this.ztteam_extractArticleLinksFromPage(pageUrl, source, p),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Timeout 60s khi quét link từ ${pageUrl}`)), PAGE_TIMEOUT_MS)
          )
        ]);
      } catch (pageErr: any) {
        this.logger.warn(`[Trang ${p}] Quét link bài viết thất bại hoặc timeout: ${pageErr.message}`);
        pageArticles = [];
      }

      /** Trang không có bài (404 hoặc đã hết trang): dừng quét, quay về trang 2 ở vòng cào sâu sau */
      if (pageArticles.length === 0) {
        this.logger.log(`[Trang ${p}] Không tìm thấy link bài viết nào (đã hết trang hoặc 404). Kết thúc quét phân trang cho ${source.source_url}.`);
        if (p > 1) reachedEnd = true;
        break;
      }

      /** Website không hỗ trợ /page/N sẽ trả về y hệt trang trước: dừng sớm */
      if (p > 1 && pageArticles.every(url => seenOnPreviousPages.has(url))) {
        this.logger.log(`[Trang ${p}] Trùng hoàn toàn với các trang trước, ${source.source_url} không hỗ trợ phân trang hoặc đã hết trang.`);
        reachedEnd = true;
        break;
      }
      pageArticles.forEach(url => seenOnPreviousPages.add(url));

      /** Kiểm tra lịch sử xem bài nào trên trang này CHƯA được cào */
      const unCrawledOnThisPage: string[] = [];
      for (const url of pageArticles) {
        const history = await this.prisma.ztteam_crawl_history.findUnique({
          where: { source_id_url: { source_id: source.id, url } }
        });

        const isAlreadyProcessed = history && (
          history.status === 'SUCCESS' ||
          history.status.startsWith('SKIPPED') ||
          history.status === 'FAILED'
        );

        if (!isAlreadyProcessed) {
          unCrawledOnThisPage.push(url);
        }
      }

      if (unCrawledOnThisPage.length > 0) {
        this.logger.log(`[Trang ${p}] Phát hiện ${unCrawledOnThisPage.length} bài viết MỚI chưa cào từ ${source.source_url}. Bắt đầu xử lý!`);
        urlsToFetch.push(...unCrawledOnThisPage);
        /** Trang còn bài chưa cào: lượt sau quay lại đúng trang này */
        if (p > 1) nextCursor = p;
        break;
      }

      this.logger.log(`[Trang ${p}] Đã cào hết toàn bộ bài viết (${pageArticles.length}/${pageArticles.length} đã có trong lịch sử). Chuyển sang trang tiếp theo...`);
      if (p > 1) nextCursor = p + 1;
    }

    /** Hết trang hoặc chạm giới hạn quét sâu: vòng sau bắt đầu lại từ trang 2 */
    if (reachedEnd || nextCursor > maxScanPages) nextCursor = 2;
    if (nextCursor !== savedCursor) {
      await this.ztteam_saveDeepScanCursor(source.id, nextCursor);
    }

    if (urlsToFetch.length === 0) {
      urlsToFetch.push(...await this.ztteam_findUncrawledFromSitemap(source));
    }

    if (urlsToFetch.length === 0) {
      this.logger.warn(`Không tìm thấy bài viết mới nào sau khi quét các trang cho nguồn ${source.source_url}`);
      await this.ztteam_markSourceSyncTime(source.id);
      return;
    }

    /** Mark sync time immediately to lock the crawl interval (e.g. 6 hours) */
    await this.ztteam_markSourceSyncTime(source.id);

    /** 2. Fetch data for un-crawled URLs: Batch size configured in extract_rules_json (default 1) */
    let processedCount = 0;
    let maxArticlesPerCycle = 1;

    try {
      const rules = JSON.parse(source.extract_rules_json || '{}');
      if (rules.batchSize && Number(rules.batchSize) > 0) {
        maxArticlesPerCycle = Math.max(1, Math.min(10, parseInt(rules.batchSize, 10)));
      }
    } catch (e) {}

    let attemptCount = 0;

    for (const url of urlsToFetch) {
      if (attemptCount >= maxArticlesPerCycle) {
        break;
      }

      /** Kiểm tra thời gian thực: Nếu người dùng đã gạt TẮT nguồn này, dừng ngay lập tức */
      const freshSource = await this.prisma.ztteam_crawl_sources.findUnique({
        where: { id: source.id },
        select: { enabled: true }
      });
      if (!freshSource || !freshSource.enabled) {
        this.logger.log(`Source ${source.id} was toggled OFF by user. Stopping crawl loop immediately.`);
        break;
      }

      try {
        /** Check history: Skip already successful, permanently skipped, or previously failed articles */
        const history = await this.prisma.ztteam_crawl_history.findUnique({
          where: { source_id_url: { source_id: source.id, url } }
        });

        if (history && (history.status === 'SUCCESS' || history.status.startsWith('SKIPPED') || history.status === 'FAILED')) {
          continue;
        }

        /** Call full automated pipeline: Crawl clean story -> Source Image -> WordPress + 2K Featured Image -> Queue Fanpage (luân phiên Least-Loaded) */
        let keepContentImages = true;
        try {
          const rules = JSON.parse(source.extract_rules_json || '{}');
          if (rules.keepContentImages !== undefined) {
            keepContentImages = Boolean(rules.keepContentImages);
          }
        } catch (e) {}

        const ARTICLE_TIMEOUT_MS = 3 * 60 * 1000; /** 3 phút tối đa cho một bài viết */
        const result = await Promise.race([
          this.crawlerService.ztteam_crawlAndPublishStory({
            sourceId: source.id,
            sourceUrl: url,
            targetSiteId: source.target_site_id,
            sourceCategory: source.source_category,
            keepContentImages,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Timeout 3 phút khi xử lý bài viết: ${url}`)), ARTICLE_TIMEOUT_MS)
          )
        ]);

        await this.prisma.ztteam_crawl_history.upsert({
          where: { source_id_url: { source_id: source.id, url } },
          create: { source_id: source.id, url, title: result.title, status: 'SUCCESS' },
          update: { title: result.title, status: 'SUCCESS' }
        });

        this.logger.log(`Successfully processed story: "${result.title}" -> WP: ${result.wpPostUrl} | Fanpage Ready: ${result.imageId || 'N/A'}`);
        processedCount++;
        attemptCount++;
      } catch (err: any) {
        if (err instanceof ZTTeamContentRejectedException) {
          if (err.code === 'AI_UNAVAILABLE') {
            /** Chưa xét được chủ đề: không ghi lịch sử để lượt sau xét lại, dừng nguồn này vì các bài sau cũng sẽ lỗi như vậy */
            this.logger.error(`[LỌC CHỦ ĐỀ] ${err.message} - ${url}`);
            await this.ztteam_alertAiUnavailable(err.reason);
            break;
          }

          /** Sai chủ đề / không phải tiếng Anh: ghi nhận để không xét lại, chuyển ngay sang bài kế tiếp (không tính vào lượt cào) */
          const status = err.code === 'NOT_ENGLISH' ? 'SKIPPED_NOT_ENGLISH' : 'SKIPPED_OFF_TOPIC';
          this.logger.log(`[LỌC CHỦ ĐỀ] ${err.message}: "${err.articleTitle}" - ${url}`);
          await this.prisma.ztteam_crawl_history.upsert({
            where: { source_id_url: { source_id: source.id, url } },
            create: { source_id: source.id, url, title: err.articleTitle, status },
            update: { title: err.articleTitle, status }
          }).catch((e: any) => this.logger.warn(`Không ghi được lịch sử bài bị lọc ${url}: ${e.message}`));
          continue;
        }

        /** ZTTeam: Kiểm tra nếu lỗi do vi phạm cổng kiểm duyệt bài viết hoặc bài viết không đủ điều kiện ảnh/nội dung */
        const isConditionUnmet = err.message?.includes('Không phải bài viết hợp lệ') ||
                                 err.message?.includes('Nội dung không đạt tiêu chuẩn bài viết') ||
                                 err.message?.includes('[KHÔNG ĐỦ ĐIỀU KIỆN]');

        if (isConditionUnmet) {
          this.logger.log(`[TỰ ĐỘNG BỎ QUA] URL không đáp ứng điều kiện: ${url} (${err.message})`);
          try {
            await this.prisma.ztteam_crawl_history.upsert({
              where: { source_id_url: { source_id: source.id, url } },
              create: { source_id: source.id, url, status: 'SKIPPED_NOT_ARTICLE' },
              update: { status: 'SKIPPED_NOT_ARTICLE' }
            });
          } catch (e) {}
          continue; /** Chuyển sang URL tiếp theo, không gửi cảnh báo lỗi Telegram */
        }

        attemptCount++; /** Tăng lượt thử để không bao giờ chạy tràn lan khi lỗi */
        this.logger.error(`Failed to process URL ${url}: ${err.message}`);
        
        let sourceDomain = 'Không rõ';
        try {
          sourceDomain = new URL(source.source_url).hostname;
        } catch (e) {
          sourceDomain = source.source_url;
        }

        let targetWpSite = source.target_site?.wp_url || 'Không rõ';
        let memberEmail = 'N/A';
        if (source.target_site?.owner_user_id) {
          const u = await this.prisma.ztteam_users.findUnique({
            where: { id: source.target_site.owner_user_id },
            select: { email: true }
          });
          if (u) memberEmail = u.email;
        }

        /** Xác định bước lỗi cụ thể */
        let failStep = 'Xử lý luồng cào bài viết tự động';
        const extractedError = ztteam_extractErrorMessage(err);
        const em = extractedError.toLowerCase();
        if (em.includes('không thể lấy nội dung') || em.includes('fetch') || em.includes('không phải bài viết')) {
          failStep = 'Bước 1/4: Thu thập và kiểm duyệt nội dung bài viết từ website nguồn';
        } else if (em.includes('ảnh gốc') || em.includes('tải ảnh') || em.includes('image')) {
          failStep = 'Bước 2/4: Tải và xử lý ảnh bài viết';
        } else if (em.includes('wordpress') || em.includes('featured media') || em.includes('tải ảnh lên wp')) {
          failStep = 'Bước 3/4: Đăng bài viết & Featured Media lên Website WordPress đích';
        } else if (em.includes('fanpage') || em.includes('facebook')) {
          failStep = 'Bước 4/4: Chuẩn bị nội dung bài đăng Fanpage Facebook';
        }

        const alertText = this.telegramService.ztteam_formatAlert({
          systemName: `Auto-Crawler (${sourceDomain})`,
          targetSite: targetWpSite,
          sourceUrl: url,
          step: failStep,
          rawError: extractedError,
          nextAction: 'Hệ thống đã tự động BỎ QUA bài viết này để tiếp tục cào các bài tiếp theo, không lặp lại.',
          memberEmail,
        });

        this.telegramService.ztteam_sendMessage(alertText).catch(() => {});
        
        try {
          await this.prisma.ztteam_crawl_history.upsert({
            where: { source_id_url: { source_id: source.id, url } },
            create: { source_id: source.id, url, status: 'SKIPPED_FAILED' },
            update: { status: 'SKIPPED_FAILED' }
          });
        } catch (e) {
          /** Ignore upsert error */
        }

        /** Circuit breaker: Nếu lỗi xác thực WordPress hoặc lỗi hệ thống nghiêm trọng, ngắt ngay vòng lặp */
        const isAuthOrForbidden = err.message?.toLowerCase().includes('forbidden') || 
                                 err.message?.toLowerCase().includes('401') || 
                                 err.message?.toLowerCase().includes('unauthorized') ||
                                 err.message?.toLowerCase().includes('status is forbidden');
        if (isAuthOrForbidden) {
          this.logger.error(`Circuit breaker triggered: WordPress auth error. Aborting remaining URLs to protect API quota.`);
          break;
        }
      }
    }
  }

  /** Báo Telegram khi AI phân loại không hoạt động (tối đa 1 tin mỗi giờ) vì lúc này hệ thống ngừng nhận bài mới */
  private async ztteam_alertAiUnavailable(reason: string): Promise<void> {
    if (Date.now() - this.lastAiUnavailableAlertAt < 60 * 60 * 1000) return;
    this.lastAiUnavailableAlertAt = Date.now();
    const safeReason = reason.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await Promise.resolve(
      this.telegramService.ztteam_sendMessage(
        `⚠️ <b>[TẠM NGỪNG CÀO BÀI]</b>\n` +
        `AI kiểm tra chủ đề lịch sử không phản hồi nên hệ thống không nhận bài mới. Sẽ tự thử lại ở lượt cào sau.\n` +
        `Lý do: ${safeReason}`
      )
    ).catch(() => {});
  }

  /** Lưu trang cào sâu tiếp theo của nguồn (đọc lại cấu hình mới nhất để không ghi đè thay đổi của người dùng) */
  private async ztteam_saveDeepScanCursor(sourceId: string, cursor: number): Promise<void> {
    try {
      const fresh = await this.prisma.ztteam_crawl_sources.findUnique({ where: { id: sourceId }, select: { extract_rules_json: true } });
      if (!fresh) return;
      let rules: any = {};
      try { rules = JSON.parse(fresh.extract_rules_json || '{}'); } catch (e) {}
      rules.deepScanCursor = cursor;
      await this.prisma.ztteam_crawl_sources.update({ where: { id: sourceId }, data: { extract_rules_json: JSON.stringify(rules) } });
    } catch (e: any) {
      this.logger.warn(`Không lưu được vị trí cào sâu của nguồn ${sourceId}: ${e.message}`);
    }
  }

  /** Update SYNC_CHECK record to mark the last time we checked this source */
  private async ztteam_markSourceSyncTime(sourceId: string): Promise<void> {
    try {
      const syncUrl = 'SYNC_CHECK';
      await this.prisma.ztteam_crawl_history.deleteMany({
        where: { source_id: sourceId, url: syncUrl }
      });
      await this.prisma.ztteam_crawl_history.create({
        data: { source_id: sourceId, url: syncUrl, status: 'SYNC' }
      });
    } catch (e: any) {
      this.logger.warn(`Could not update SYNC_CHECK for source ${sourceId}: ${e.message}`);
    }
  }
}
