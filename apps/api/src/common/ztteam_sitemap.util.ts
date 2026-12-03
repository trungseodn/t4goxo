import * as cheerio from 'cheerio';

export interface ZTTeamSitemap {
  /** Sitemap con (khi file là sitemap index) */
  children: string[];
  /** Link trong sitemap, mới nhất trước */
  urls: string[];
}

export function ztteam_parseSitemap(xml: string): ZTTeamSitemap {
  const $ = cheerio.load(xml || '', { xmlMode: true });
  const children = $('sitemapindex > sitemap > loc')
    .map((_, el) => $(el).text().trim())
    .get()
    .filter(Boolean);

  const entries = $('urlset > url')
    .map((_, el) => ({
      loc: $(el).children('loc').text().trim(),
      time: Date.parse($(el).children('lastmod').text().trim()) || 0,
    }))
    .get()
    .filter((e) => e.loc);
  entries.sort((a, b) => b.time - a.time);

  return { children, urls: entries.map((e) => e.loc) };
}

/** Chỉ giữ sitemap chứa bài viết (bỏ trang tĩnh, chuyên mục, thẻ, tác giả...) */
export function ztteam_isPostSitemap(url: string): boolean {
  const file = (url.split('?')[0].split('/').pop() || '').toLowerCase();
  return /(post|article|stor(y|ies)|blog|news)/.test(file) && !/(categor|tag|author|page|format|taxonom)/.test(file);
}

/** Khóa nhận diện bài trùng: cùng slug, bỏ hậu tố "-1", "-2" do CMS tự thêm khi đăng lại */
export function ztteam_articleSlugKey(url: string): string {
  try {
    const slug = new URL(url).pathname.replace(/\/+$/, '').split('/').pop() || '';
    return slug.toLowerCase().replace(/-\d{1,2}$/, '');
  } catch {
    return url;
  }
}
