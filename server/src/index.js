import http from 'node:http';
import * as cheerio from 'cheerio';

const port = Number(process.env.PORT || 3000);
const allowedOrigin = process.env.ALLOWED_ORIGIN || '*';
const requestTimeout = Number(process.env.REQUEST_TIMEOUT_MS || 15000);
const cacheTtl = Number(process.env.CACHE_TTL_MINUTES || 1440) * 60 * 1000;
const cache = new Map();
const rateLimits = new Map();

const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9'
};

function clean(value = '') {
  return String(value).replace(/\s+/g, ' ').trim();
}

function normalizeOe(value = '') {
  return String(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function inferFilterType(value = '') {
  const text = clean(value).toUpperCase();
  const patterns = ['CABIN AIR', 'CABIN', 'HYDRAULIC', 'TRANSMISSION', 'COOLANT', 'FUEL', 'AIR', 'OIL', 'T AIR'];
  for (const pattern of patterns) {
    if (new RegExp(`\\b${pattern}\\s+FILTER\\b`).test(text)) {
      return `${pattern.charAt(0)}${pattern.slice(1).toLowerCase()} Filter`;
    }
  }
  return '';
}

async function fetchResource(url, accept = 'text/html,application/xhtml+xml') {
  const response = await fetch(url, {
    headers: { ...headers, Accept: accept },
    redirect: 'follow',
    signal: AbortSignal.timeout(requestTimeout)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function fetchHtml(url) {
  const response = await fetchResource(url);
  return { html: await response.text(), url: response.url };
}

async function fetchPhoto(url) {
  if (!url) return null;
  try {
    const response = await fetchResource(url, 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*');
    const mime = (response.headers.get('content-type') || 'image/jpeg').split(';')[0];
    if (!mime.startsWith('image/')) return null;
    const buffer = await response.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength > 8 * 1024 * 1024) return null;
    return { url, dataUrl: `data:${mime};base64,${Buffer.from(buffer).toString('base64')}` };
  } catch {
    return null;
  }
}

function readAttributeRows($) {
  const attributes = {};
  $('tr').each((_, row) => {
    const label = clean($(row).find('th, td').first().text()).replace(/:$/, '');
    const valueNode = $(row).find('[itemprop="value"]').first();
    const unit = clean($(row).find('[itemprop="unitText"]').first().text());
    const value = valueNode.length
      ? `${clean(valueNode.text())}${unit ? ` ${unit}` : ''}`
      : clean($(row).find('td').last().text());
    if (label && value && label !== value) attributes[label.toLowerCase()] = value;
  });
  return attributes;
}

function formatSize(attributes, order) {
  return order
    .filter(([key]) => attributes[key])
    .map(([key, label]) => `${label}: ${attributes[key]}`)
    .join('\n');
}

async function queryQinzhu(oe) {
  const searchUrl = `https://qinzhuautoparts.com/?s=${encodeURIComponent(oe)}&post_type=product`;
  let page = await fetchHtml(searchUrl);
  let $ = cheerio.load(page.html);
  if (!$('h1.product-title').length) {
    const productLink = $('a[href*="/product/"]').toArray()
      .map((element) => $(element).attr('href'))
      .find((href) => normalizeOe(href).includes(normalizeOe(oe)));
    if (!productLink) throw new Error('未找到产品');
    page = await fetchHtml(productLink);
    $ = cheerio.load(page.html);
  }

  const title = clean($('h1.product-title').first().text() || $('meta[property="og:title"]').attr('content'));
  if (!title || !normalizeOe($.root().text()).includes(normalizeOe(oe))) throw new Error('未找到对应 OE 号');
  const attributes = readAttributeRows($);
  const size = formatSize(attributes, [
    ['outer diameter', 'Outer Diameter'],
    ['inner diameter', 'Inner Diameter'],
    ['height', 'Height'],
    ['length', 'Length'],
    ['width', 'Width'],
    ['outer diameter 1', 'Outer Diameter 1'],
    ['outer diameter 2', 'Outer Diameter 2']
  ]);
  const breadcrumbType = clean($('.woocommerce-breadcrumb a').last().text());
  const filterType = inferFilterType(breadcrumbType) || inferFilterType(title);
  const imageUrl = $('.wp-post-image').first().attr('src') || $('meta[property="og:image"]').attr('content') || $('.wp-post-image').first().attr('data-src');
  const photo = await fetchPhoto(imageUrl);
  return {
    found: true,
    source: 'qinzhu',
    sourceName: '秦铸官网',
    sourceUrl: page.url,
    title,
    size,
    filterType,
    photo
  };
}

async function querySpareto(oe) {
  const oeUrl = `https://spareto.com/oe/${encodeURIComponent(oe)}`;
  const page = await fetchHtml(oeUrl);
  const $ = cheerio.load(page.html);
  const title = clean($('h1').first().text());
  if (!title || !normalizeOe(title).includes(normalizeOe(oe))) throw new Error('未找到对应 OE 号');
  const cards = $('.card-product').toArray().slice(0, 3);
  if (!cards.length) throw new Error('没有匹配产品');

  let size = '';
  let filterType = inferFilterType(title);
  let imageUrl = '';
  let sourceUrl = oeUrl;
  for (const card of cards) {
    const image = $(card).find('img').first();
    imageUrl = imageUrl || image.attr('src');
    const href = $(card).find('a[href*="/products/"]').first().attr('href');
    if (!href) continue;
    try {
      const detail = await fetchHtml(new URL(href, 'https://spareto.com').href);
      const detailPage = cheerio.load(detail.html);
      const attributes = readAttributeRows(detailPage);
      size = formatSize(attributes, [
        ['length', 'Length'],
        ['width', 'Width'],
        ['height', 'Height'],
        ['outer diameter', 'Outer Diameter'],
        ['inner diameter', 'Inner Diameter'],
        ['diameter', 'Diameter'],
        ['thread size', 'Thread Size']
      ]);
      filterType = filterType || inferFilterType(clean(detailPage('h1').first().text()));
      imageUrl = detailPage('meta[property="og:image"]').attr('content') || imageUrl;
      sourceUrl = detail.url;
      if (size) break;
    } catch {
      continue;
    }
  }
  const photo = await fetchPhoto(imageUrl);
  return {
    found: true,
    source: 'spareto',
    sourceName: 'Spareto',
    sourceUrl,
    title,
    size,
    filterType,
    photo
  };
}

async function lookup(oe) {
  const normalized = normalizeOe(oe);
  const cached = cache.get(normalized);
  if (cached && Date.now() - cached.time < cacheTtl) return cached.result;
  const attempts = [];
  for (const query of [queryQinzhu, querySpareto]) {
    try {
      const result = await query(oe);
      attempts.push({ source: result.source, found: true });
      const response = { oe, ...result, attempts };
      cache.set(normalized, { time: Date.now(), result: response });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      return response;
    } catch (error) {
      attempts.push({ source: query === queryQinzhu ? 'qinzhu' : 'spareto', found: false, message: error.message });
    }
  }
  return { oe, found: false, size: '', filterType: '', photo: null, attempts };
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
}

function sendJson(response, status, data) {
  response.writeHead(status, { ...corsHeaders(), 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function isRateLimited(ip) {
  const now = Date.now();
  const record = rateLimits.get(ip) || { start: now, count: 0 };
  if (now - record.start > 60 * 1000) {
    record.start = now;
    record.count = 0;
  }
  record.count++;
  rateLimits.set(ip, record);
  return record.count > 120;
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (request.method === 'OPTIONS') {
    response.writeHead(204, corsHeaders());
    response.end();
    return;
  }
  if (url.pathname === '/api/health') {
    sendJson(response, 200, { ok: true, sources: ['qinzhu', 'spareto'], google: false });
    return;
  }
  if (url.pathname === '/api/lookup') {
    const ip = request.headers['x-forwarded-for']?.split(',')[0] || request.socket.remoteAddress || 'unknown';
    if (isRateLimited(ip)) {
      sendJson(response, 429, { error: '查询过于频繁，请稍后重试。' });
      return;
    }
    const oe = clean(url.searchParams.get('oe'));
    if (!oe || oe.length > 60 || !/^[A-Za-z0-9][A-Za-z0-9 ./+_-]+$/.test(oe)) {
      sendJson(response, 400, { error: 'OE 号格式不正确。' });
      return;
    }
    try {
      sendJson(response, 200, await lookup(oe));
    } catch (error) {
      sendJson(response, 500, { error: '查询服务暂时不可用。', detail: error.message });
    }
    return;
  }
  sendJson(response, 404, { error: 'Not found' });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`util box lookup API listening on port ${port}`);
});
