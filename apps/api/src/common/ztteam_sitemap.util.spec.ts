/** linkedom kéo theo gói chỉ có ESM mà Jest không nạp được; các phép thử này không dùng tới */
jest.mock('linkedom', () => ({ parseHTML: jest.fn() }));

import { ztteam_articleSlugKey, ztteam_isPostSitemap, ztteam_parseSitemap } from './ztteam_sitemap.util';
import { ZTTeamFetcherService } from '../crawler/fetcher.service';

describe('sitemap', () => {
  it('reads a sitemap index', () => {
    const xml = '<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://a.com/sitemap-posts.xml</loc></sitemap><sitemap><loc>https://a.com/sitemap-tags.xml</loc></sitemap></sitemapindex>';
    const r = ztteam_parseSitemap(xml);
    expect(r.children.filter(ztteam_isPostSitemap)).toEqual(['https://a.com/sitemap-posts.xml']);
    expect(r.urls).toEqual([]);
  });
  it('sorts newest first and decodes entities', () => {
    const xml = '<urlset xmlns:image="x"><url><loc>https://a.com/old?a=1&amp;b=2</loc><lastmod>2026-01-01</lastmod><image:image><image:loc>https://a.com/i.jpg</image:loc></image:image></url><url><loc>https://a.com/new</loc><lastmod>2026-02-01</lastmod></url></urlset>';
    expect(ztteam_parseSitemap(xml).urls).toEqual(['https://a.com/new', 'https://a.com/old?a=1&b=2']);
  });
  it('returns nothing for HTML', () => {
    expect(ztteam_parseSitemap('<html><body>Just a moment...</body></html>')).toEqual({ children: [], urls: [] });
  });
  it.each([
    ['https://a.com/wp-sitemap-posts-post-1.xml', true],
    ['https://a.com/post-sitemap2.xml', true],
    ['https://a.com/wp-sitemap-posts-page-1.xml', false],
    ['https://a.com/wp-sitemap-taxonomies-category-1.xml', false],
    ['https://a.com/post_tag-sitemap.xml', false],
  ])('%s -> %s', (u, ok) => expect(ztteam_isPostSitemap(u)).toBe(ok));
  it('matches reposted slugs but keeps years', () => {
    expect(ztteam_articleSlugKey('https://a.com/blog/the-coffee-cup-1')).toBe(ztteam_articleSlugKey('https://b.com/blog/the-coffee-cup/'));
    expect(ztteam_articleSlugKey('https://a.com/blog/berlin-1945')).toBe('berlin-1945');
  });
});

describe('ztteam_isArticleUrl', () => {
  const f = new ZTTeamFetcherService();
  const is = (u: string) => f.ztteam_isArticleUrl(u, 'fablix.gigglelo.com');
  it.each(['/blog/1v3in5f', '/blog/ufwaaot', '/blog/the-preacher-who-organized-a-murder'])('accepts %s', (p) =>
    expect(is('https://fablix.gigglelo.com' + p)).toBe(true));
  it.each(['/', '/blog', '/category/game', '/tag/nextgengaming', '/terms-of-service', '/contact', '/blog/lifestyle', '/blog/page/2', '/ufwaaot'])(
    'rejects %s', (p) => expect(is('https://fablix.gigglelo.com' + p)).toBe(false));
});
