// generate-rss.js
const fs = require('fs');

const SEARCH_TERMS = ['刘怡伶', 'Tasha Low'];
const SITE_URL = 'https://woshita1.github.io/CustomRSS/';
const FEED_URL = `${SITE_URL}feed.xml`;
const USER_AGENT = 'Mozilla/5.0 (compatible; CustomRSS/1.0; +https://github.com/WoShiTa1/CustomRSS)';

const escapeXml = (s = '') =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

// CDATA can't contain "]]>", so split it across two sections if present
const cdata = (s = '') => `<![CDATA[${String(s).replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...options.headers },
  });
  if (!response.ok) throw new Error(`${url} responded ${response.status} ${response.statusText}`);
  return response.json();
}

// 联合早报 site search. Article shape: { id, title, timestamp (unix seconds), thumbnail, category_label, summary, href }
async function searchZaobao(term) {
  const json = await fetchJson('https://www.zaobao.com.sg/_plat/api/v2/client/site-search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ searchTerm: term, page: 1, pageSize: 100, sort: 'date' }),
  });
  const articles = json?.data?.articles;
  if (!Array.isArray(articles)) throw new Error(`Unexpected zaobao response: ${JSON.stringify(json).slice(0, 500)}`);
  return articles.map(a => ({
    guid: `zaobao-${a.id}`,
    source: '联合早报',
    title: a.title,
    link: a.href,
    date: new Date(a.timestamp * 1000),
    category: a.category_label,
    summary: a.summary,
    thumbnail: a.thumbnail,
  }));
}

// ICON Singapore / Nuyou share the same SPH search API (max 20 per page; only the newest page is fetched,
// as requesting further pages returns a server error).
// Result shape: { id, path, title, description?, publishDate (ISO), sections: [{ name, nameZH }], image: { crops: { landscape: { src } } } }
const TEASER_SITES = [
  { key: 'icon', source: 'ICON Singapore', origin: 'https://www.iconsingapore.com' },
  { key: 'nuyou', source: 'Nuyou 女友', origin: 'https://www.nuyou.com.sg' },
];

async function searchTeaserSite({ key, source, origin }, term) {
  const json = await fetchJson(`${origin}/_plat/api/teaser/search?size=20&sort=latest&q=${encodeURIComponent(term)}`);
  if (!Array.isArray(json?.results)) throw new Error(`Unexpected ${source} response: ${JSON.stringify(json).slice(0, 500)}`);
  return json.results.map(r => {
    const section = r.sections?.[0];
    return {
      guid: `${key}-${r.id}`,
      source,
      title: r.title,
      link: `${origin}${r.path}`,
      date: new Date(r.publishDate),
      category: section?.nameZH || section?.name?.trim(),
      summary: r.description || '',
      thumbnail: r.image?.crops?.landscape?.src,
    };
  });
}

// Muse Singapore is a Wix site. Its site search needs the public visitor token Wix gives every visitor,
// and its matching is loose (single characters, partial words), so results are filtered to exact mentions.
const MUSE_ORIGIN = 'https://www.musesingapore.com';
const WIX_SITE_SEARCH_APP = '1484cb44-49cd-5b39-9681-75188ab429de';
let museToken;

async function searchMuse(term) {
  museToken ??= fetchJson(`${MUSE_ORIGIN}/_api/v1/access-tokens`).then(json => {
    const token = json?.apps?.[WIX_SITE_SEARCH_APP]?.instance;
    if (!token) throw new Error('Muse Singapore: no site search token in access-tokens response');
    return token;
  });
  const json = await fetchJson(`${MUSE_ORIGIN}/_api/search-services-sitesearch/v1/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: await museToken },
    body: JSON.stringify({
      documentType: 'public/blog/posts',
      query: term,
      paging: { skip: 0, limit: 50 },
      includeSeoHidden: false,
      ordering: { ordering: [{ fieldName: 'publishDate', direction: 'DESC' }] },
      language: 'en',
      properties: [],
      fuzzy: false,
    }),
  });
  if (!Array.isArray(json?.documents)) throw new Error(`Unexpected Muse response: ${JSON.stringify(json).slice(0, 500)}`);
  const terms = SEARCH_TERMS.map(t => t.toLowerCase());
  return json.documents
    .filter(d => terms.some(t => `${d.title} ${d.description}`.toLowerCase().includes(t)))
    .map(d => ({
      guid: `muse-${d.id}`,
      source: 'Muse Singapore',
      title: d.title,
      link: `${MUSE_ORIGIN}${d.url}`,
      date: new Date(d.publishDate),
      category: d.tags?.[0],
      summary: d.description?.length > 200 ? `${d.description.slice(0, 200)}…` : d.description,
      thumbnail: d.documentImage?.name,
    }));
}

// Muse sits behind Cloudflare bot protection, so a failure there shouldn't block the other sources
const warnAndSkip = source => error => {
  console.log(`::warning::${source} skipped: ${error.message}`);
  return [];
};

async function buildFeed() {
  try {
    const results = await Promise.all(
      SEARCH_TERMS.flatMap(term => [searchZaobao(term), ...TEASER_SITES.map(site => searchTeaserSite(site, term)), searchMuse(term).catch(warnAndSkip('Muse Singapore'))])
    );

    // Merge, de-duplicate across search terms, newest first
    const byGuid = new Map();
    for (const item of results.flat()) if (!byGuid.has(item.guid)) byGuid.set(item.guid, item);
    const items = [...byGuid.values()].sort((a, b) => b.date - a.date);

    const itemsXml = items
      .map(item => `
    <item>
      <title>${cdata(item.title)}</title>
      <link>${escapeXml(item.link)}</link>
      <guid isPermaLink="false">${escapeXml(item.guid)}</guid>
      <pubDate>${item.date.toUTCString()}</pubDate>
      <source url="${escapeXml(FEED_URL)}">${escapeXml(item.source)}</source>${item.category ? `
      <category>${escapeXml(item.category)}</category>` : ''}
      <description>${cdata(item.summary || item.title)}</description>${item.thumbnail ? `
      <media:thumbnail url="${escapeXml(item.thumbnail)}" />` : ''}
    </item>`)
      .join('');

    // Use the newest article's date so the file only changes when there is new content
    const lastBuildDate = items.length ? items[0].date : new Date();
    const terms = SEARCH_TERMS.map(escapeXml).join(' / ');

    const rssFeed = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>${terms} · 联合早报, ICON, Nuyou &amp; Muse</title>
    <link>${SITE_URL}</link>
    <description>联合早报, ICON Singapore, Nuyou and Muse Singapore search results for ${terms}</description>
    <language>zh-cn</language>
    <lastBuildDate>${lastBuildDate.toUTCString()}</lastBuildDate>
    <atom:link href="${FEED_URL}" rel="self" type="application/rss+xml" />${itemsXml}
  </channel>
</rss>
`;

    fs.writeFileSync('feed.xml', rssFeed);
    const counts = items.reduce((acc, i) => ({ ...acc, [i.source]: (acc[i.source] || 0) + 1 }), {});
    console.log(`RSS feed generated with ${items.length} items.`, counts);
  } catch (error) {
    console.error('Error generating feed:', error);
    process.exit(1);
  }
}

buildFeed();
