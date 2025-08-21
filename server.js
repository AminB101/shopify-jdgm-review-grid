/*
  Shopify Private App - Judge.me Review Grid
  Minimal Express server that serves a frontend snippet and proxies Judge.me API
*/
const express = require('express');
const path = require('path');
const axios = require('axios');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(compression());
app.use(express.json());
app.use(morgan('tiny'));

// CORS - allow your Shopify domain(s)
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: function (origin, cb) {
    if (!origin || allowedOrigins.length === 0) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    return cb(null, true); // fallback: allow, or tighten as needed
  }
}));

// Static assets (frontend snippet)
app.use('/public', express.static(path.join(__dirname, 'public'), {
  maxAge: '1d'
}));

app.get('/health', (_, res) => res.json({ ok: true }));

// Serve demo at root for convenience
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

/*
  Proxy endpoint to fetch reviews by product from Judge.me API.
  Query params:
    - product_id: required (Shopify product ID)
    - page: default 1
    - per_page: default 50 (Judge.me may enforce limits)
    - shop_domain: optional if fixed via env
*/
// Helper: resolve JDGM product
async function resolveJdgmProduct(jdgmBase, shopDomain, maybeShopifyId) {
  const tried = [];
  const candidates = ['shopify_product_id', 'external_id', 'platform_product_id', 'product_external_id'];
  for (const key of candidates) {
    tried.push(key);
    try {
      const { data } = await axios.get(`${jdgmBase}/products`, {
        params: {
          api_token: process.env.JUDGEME_API_TOKEN,
          shop_domain: shopDomain,
          [key]: String(maybeShopifyId),
          per_page: 1,
        },
        timeout: 15000,
      });
      const list = data?.products || data?.data || (data?.product ? [data.product] : []);
      const prod = Array.isArray(list) ? list[0] : null;
      const id = prod?.id || prod?.product_id;
      if (id) return { id: String(id), usedKey: key, product: prod, tried };
    } catch (e) {
      // continue
    }
  }
  return { id: null, usedKey: null, product: null, tried };
}

// Normalize media arrays from various Judge.me response shapes
function extractMedia(r){
  const out = [];
  const push = (arr) => { if(Array.isArray(arr)) out.push(...arr); };
  push(r.media);
  push(r.photos);
  push(r.attachments);
  push(r.review_photos);
  push(r.review_videos);
  push(r.pictures);
  // Some APIs nest photos as { urls: { original, small, ... } }
  return out
    .map(m => {
      const urls = m.urls || {};
      const candidates = [m.url, m.src, m.image_url, m.video_url, urls.original, urls.full, urls.large, urls.medium, urls.small, urls.thumb, urls.thumbnail];
      const url = (candidates.find(Boolean) || '').toString();
      const thumb = (m.thumbnail_url || m.thumb || m.thumbnail || urls.small || urls.thumb || urls.thumbnail || url || '').toString();
      const t = (m.type || m.kind || m.media_type || '').toString().toLowerCase();
      const isVideo = t.includes('video') || !!m.video_url || /\.(mp4|mov|webm|m4v)(\?|$)/i.test(url);
      return url ? { type: isVideo ? 'video' : 'image', url, thumbnail: thumb } : null;
    })
    .filter(Boolean);
}

// Debug endpoint to inspect resolution
app.get('/api/debug/resolve', async (req, res) => {
  const shopDomain = (req.query.shop_domain || process.env.SHOPIFY_SHOP_DOMAIN || '').trim();
  const productId = req.query.product_id;
  if (!shopDomain || !productId) return res.status(400).json({ error: 'Missing shop_domain or product_id' });
  const jdgmBase = process.env.JUDGEME_API_BASE || 'https://judge.me/api/v1';
  const result = await resolveJdgmProduct(jdgmBase, shopDomain, productId);
  res.json({ input: { product_id: productId, shop_domain: shopDomain }, resolution: result });
});

app.get('/api/reviews', async (req, res) => {
  try {
    const productId = req.query.product_id; // Shopify numeric ID or Judge.me product_id
    const page = parseInt(req.query.page || '1', 10);
    const perPage = Math.min(parseInt(req.query.per_page || '50', 10), 100);
    const shopDomain = (req.query.shop_domain || process.env.SHOPIFY_SHOP_DOMAIN || '').trim();
    const withPhotos = req.query.with_photos; // optional passthrough (not used for product-specific by default)
    const withVideos = req.query.with_videos; // optional passthrough (not used for product-specific by default)
    const forceKey = (req.query.force_key || '').toString(); // e.g., 'reviewable_id','product_id','shopify_product_id','external_id','product_external_id','platform_product_id'
    const publishedParam = req.query.published;
    const published = publishedParam !== undefined ? publishedParam : 1;

    if (!productId) return res.status(400).json({ error: 'Missing product_id' });
    if (!process.env.JUDGEME_API_TOKEN) return res.status(500).json({ error: 'Server missing JUDGEME_API_TOKEN' });
    if (!shopDomain) return res.status(400).json({ error: 'Missing shop_domain (query or env SHOPIFY_SHOP_DOMAIN)' });

    // NOTE: Judge.me API details may vary. Adjust endpoint/params as per your credentials & plan.
    const jdgmBase = process.env.JUDGEME_API_BASE || 'https://judge.me/api/v1';
    const resolution = await resolveJdgmProduct(jdgmBase, shopDomain, productId);
    const jdgmProductId = resolution.id || null;
    const resolutionFailed = !resolution.id;

    const url = `${jdgmBase}/reviews`;
    const pathsTried = [];
    let data = { reviews: [] };

    // 1) Prefer direct reviewable_id=Shopify product id (accounts like yours return results for this)
    if (!forceKey || forceKey === 'reviewable_id') {
      const paramsA = {
        api_token: process.env.JUDGEME_API_TOKEN,
        shop_domain: shopDomain,
        page,
        per_page: perPage,
        published,
        reviewable_id: String(productId),
        reviewable_type: 'Product',
      };
      try {
        const respA = await axios.get(url, { params: paramsA, timeout: 20000 });
        if (respA.data) data = respA.data;
      } catch (e) {
        // continue
      }
      pathsTried.push({ path: 'reviews?reviewable_id+type (shopify_id)', ok: !!(data?.reviews?.length || data?.data?.length) });
    }

    // 2) If we resolved a true Judge.me product_id, try product_id=jdgmProductId (prefer this even if previous path had results)
    if ((!forceKey || forceKey === 'product_id') && jdgmProductId) {
      const paramsB = {
        api_token: process.env.JUDGEME_API_TOKEN,
        shop_domain: shopDomain,
        product_id: jdgmProductId,
        page,
        per_page: perPage,
        published,
      };
      let okB = false;
      try {
        const respB = await axios.get(url, { params: paramsB, timeout: 20000 });
        const tmp = respB.data;
        okB = !!(tmp && ((tmp.reviews && tmp.reviews.length) || (tmp.data && tmp.data.length)));
        if (okB) data = tmp; // only override if product_id actually returns items
      } catch (e) {
        // continue
      }
      pathsTried.push({ path: 'reviews?product_id (jdgm_id)', ok: okB });
    }

    // 3) If still empty, try known external/platform keys with the Shopify product ID
    if (!data?.reviews?.length && !data?.data?.length && (!forceKey || ['platform_product_id','external_id','product_external_id','shopify_product_id'].includes(forceKey))) {
      const keys = forceKey ? [forceKey] : ['platform_product_id', 'external_id', 'product_external_id', 'shopify_product_id'];
      for (const key of keys) {
        const paramsC = {
          api_token: process.env.JUDGEME_API_TOKEN,
          shop_domain: shopDomain,
          page,
          per_page: perPage,
          published,
          [key]: String(productId),
        };
        try {
          const alt2 = await axios.get(url, { params: paramsC, timeout: 20000 });
          if (alt2.data) data = alt2.data;
        } catch (e) {
          // continue
        }
        const ok = !!(data?.reviews?.length || data?.data?.length);
        pathsTried.push({ path: `reviews?${key}`, ok });
        if (ok) break;
      }
    }

    // 4) As last resort, try reviewable_id using resolved JDGM product id (if available)
    if (!data?.reviews?.length && !data?.data?.length && jdgmProductId && (!forceKey || forceKey === 'reviewable_id')) {
      const paramsD = {
        api_token: process.env.JUDGEME_API_TOKEN,
        shop_domain: shopDomain,
        page,
        per_page: perPage,
        published,
        reviewable_id: jdgmProductId,
        reviewable_type: 'Product',
      };
      try {
        const alt = await axios.get(url, { params: paramsD, timeout: 20000 });
        if (alt.data) data = alt.data;
      } catch (e) {
        // ignore fallback error, keep original result
      }
      pathsTried.push({ path: 'reviews?reviewable_id+type (jdgm_id)', ok: !!(data?.reviews?.length || data?.data?.length) });
    }
    if (req.query.debug === '1' || req.query.debug === 'true') {
      try { console.log('JDGM upstream /api/reviews response:', JSON.stringify({ data, pathsTried })); }
      catch(_) { console.log('JDGM upstream /api/reviews response (non-JSON)'); }
    }

    // Normalize reviews to a consistent shape
    // Extra safety: filter for the intended product if upstream returns mixed/sitewide
    const upstreamList = (data.reviews || data.data || []);
    const listForProduct = upstreamList.filter(r => {
      const pid = (r.product_id != null) ? String(r.product_id) : '';
      const rid = (r.reviewable_id != null) ? String(r.reviewable_id) : '';
      const alt1 = (r.product_external_id != null) ? String(r.product_external_id) : '';
      const alt2 = (r.platform_product_id != null) ? String(r.platform_product_id) : '';
      const alt3 = (r.shopify_product_id != null) ? String(r.shopify_product_id) : '';
      // Nested product object fields, if present
      const np = r.product || {};
      const npid = (np.id != null) ? String(np.id) : ((np.product_id != null) ? String(np.product_id) : '');
      const nalt = (np.external_id != null) ? String(np.external_id)
                 : (np.shopify_product_id != null) ? String(np.shopify_product_id)
                 : (np.platform_product_id != null) ? String(np.platform_product_id)
                 : (np.product_external_id != null) ? String(np.product_external_id)
                 : '';
      const wantShopify = String(productId);
      const wantJdgm = jdgmProductId ? String(jdgmProductId) : '';
      return (
        (wantJdgm && (pid === wantJdgm || rid === wantJdgm || npid === wantJdgm)) ||
        pid === wantShopify || rid === wantShopify || alt1 === wantShopify || alt2 === wantShopify || alt3 === wantShopify || npid === wantShopify || nalt === wantShopify
      );
    });
    const source = listForProduct; // do NOT fall back to upstreamList; empty means no reviews for this product
    const normalized = source.map(r => {
      const media = extractMedia(r);
      const hasPicsRaw = (r.has_published_pictures ?? r.has_published_photos ?? r.has_photos ?? r.photos_published ?? r.pictures_published ?? r.with_photos);
      const hasVidsRaw = (r.has_published_videos ?? r.has_videos ?? r.videos_published ?? r.with_videos);
      const toBool = (v) => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'boolean') return v;
        const s = String(v).toLowerCase();
        return s === '1' || s === 'true' || s === 'yes' || s === 'on';
      };
      const has_published_pictures = toBool(hasPicsRaw);
      const has_published_videos = toBool(hasVidsRaw);
      return ({
        id: r.id || r.review_id || `${r.product_id || productId}-${r.id || 'unknown'}`,
        rating: r.rating || r.score || 0,
        title: r.title || '',
        body: r.body || r.content || '',
        author: r.reviewer ? (r.reviewer.name || r.reviewer) : (r.reviewer_name || 'Anonymous'),
        created_at: r.created_at || r.date || null,
        product_id: r.product_id || productId,
        media,
        has_published_pictures,
        has_published_videos,
      });
    });

    const debug = req.query.debug === '1' || req.query.debug === 'true';
    res.json({ page, per_page: perPage, total: data.total || data.count || normalized.length, reviews: normalized, ...(debug ? { upstream: data, resolution, resolutionFailed, pathsTried, input: { product_id: productId, shop_domain: shopDomain } } : {}) });
  } catch (err) {
    console.error('JDGM proxy error', err.response?.status, err.response?.data || err.message);
    res.status(502).json({ error: 'Upstream error', status: err.response?.status || 502, detail: err.response?.data || err.message });
  }
});

// Fetch reviews across all products
app.get('/api/reviews/all', async (req, res) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const perPage = Math.min(parseInt(req.query.per_page || '50', 10), 100);
    const shopDomain = (req.query.shop_domain || process.env.SHOPIFY_SHOP_DOMAIN || '').trim();
    const withPhotos = req.query.with_photos; // optional passthrough
    const withVideos = req.query.with_videos; // optional passthrough

    if (!process.env.JUDGEME_API_TOKEN) return res.status(500).json({ error: 'Server missing JUDGEME_API_TOKEN' });
    if (!shopDomain) return res.status(400).json({ error: 'Missing shop_domain (query or env SHOPIFY_SHOP_DOMAIN)' });

    const jdgmBase = process.env.JUDGEME_API_BASE || 'https://judge.me/api/v1';
    const url = `${jdgmBase}/reviews`;
    const params = {
      api_token: process.env.JUDGEME_API_TOKEN,
      shop_domain: shopDomain,
      page,
      per_page: perPage,
      published: 1,
      ...(withPhotos ? { with_photos: withPhotos } : {}),
      ...(withVideos ? { with_videos: withVideos } : {}),
    };

    const { data } = await axios.get(url, { params, timeout: 20000 });
    if (req.query.debug === '1' || req.query.debug === 'true') {
      try { console.log('JDGM upstream /api/reviews/all response:', JSON.stringify(data)); }
      catch(_) { console.log('JDGM upstream /api/reviews/all response (non-JSON)'); }
    }
    const normalized = (data.reviews || data.data || []).map(r => {
      const media = extractMedia(r);
      // Pass-through upstream media-published flags when available
      const hasPicsRaw = (r.has_published_pictures ?? r.has_published_photos ?? r.has_photos ?? r.photos_published ?? r.pictures_published ?? r.with_photos);
      const hasVidsRaw = (r.has_published_videos ?? r.has_videos ?? r.videos_published ?? r.with_videos);
      const toBool = (v) => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'boolean') return v;
        const s = String(v).toLowerCase();
        return s === '1' || s === 'true' || s === 'yes' || s === 'on';
      };
      const has_published_pictures = toBool(hasPicsRaw);
      const has_published_videos = toBool(hasVidsRaw);
      const jdgmProductId = r.product_id || r.reviewable_id || r.product?.id || r.product?.product_id || null;
      const shopifyExternalId = r.product?.external_id || r.product_external_id || r.platform_product_id || null;
      const productTitle = r.product?.title || r.product_title || r.reviewable_title || null;
      const productHandle = r.product?.handle || r.product_handle || null;
      const productImage = r.product?.image_url || r.product?.image || r.product?.featured_image || r.product?.main_image || null;
      const productUrl = r.product?.url || null;
      const variantTitle = r.product?.variant_title || r.variant_title || null;
      return ({
        id: r.id || r.review_id || `all-${r.id || 'unknown'}`,
        rating: r.rating || r.score || 0,
        title: r.title || '',
        body: r.body || r.content || '',
        author: r.reviewer ? (r.reviewer.name || r.reviewer) : (r.reviewer_name || 'Anonymous'),
        created_at: r.created_at || r.date || null,
        product_id: jdgmProductId,
        product: {
          jdgm_product_id: jdgmProductId,
          shopify_product_id: shopifyExternalId,
          title: productTitle,
          handle: productHandle,
          image_url: productImage,
          url: productUrl,
          variant_title: variantTitle,
        },
        media,
        has_published_pictures,
        has_published_videos,
      });
    });

    const debug = req.query.debug === '1' || req.query.debug === 'true';
    res.json({ page, per_page: perPage, total: data.total || data.count || normalized.length, reviews: normalized, ...(debug ? { upstream: data } : {}) });
  } catch (err) {
    console.error('JDGM all-reviews error', err.response?.status, err.response?.data || err.message);
    res.status(502).json({ error: 'Upstream error', status: err.response?.status || 502, detail: err.response?.data || err.message });
  }
});

// Raw passthrough for full upstream reviews payload (debug/inspection)
app.get('/api/raw/reviews', async (req, res) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const perPage = Math.min(parseInt(req.query.per_page || '50', 10), 100);
    const shopDomain = (req.query.shop_domain || process.env.SHOPIFY_SHOP_DOMAIN || '').trim();
    if (!process.env.JUDGEME_API_TOKEN) return res.status(500).json({ error: 'Server missing JUDGEME_API_TOKEN' });
    if (!shopDomain) return res.status(400).json({ error: 'Missing shop_domain (query or env SHOPIFY_SHOP_DOMAIN)' });

    const jdgmBase = process.env.JUDGEME_API_BASE || 'https://judge.me/api/v1';
    const url = `${jdgmBase}/reviews`;
    const params = {
      api_token: process.env.JUDGEME_API_TOKEN,
      shop_domain: shopDomain,
      page,
      per_page: perPage,
    };
    const allowedKeys = [
      'product_id',
      'reviewable_id', 'reviewable_type',
      'platform_product_id', 'external_id', 'product_external_id', 'shopify_product_id',
      'with_photos', 'with_videos', 'published'
    ];
    for (const k of allowedKeys) if (req.query[k] !== undefined) params[k] = req.query[k];

    const { data } = await axios.get(url, { params, timeout: 20000 });
    if (req.query.debug === '1' || req.query.debug === 'true') {
      try { console.log('JDGM upstream /api/raw/reviews response:', JSON.stringify(data)); }
      catch(_) { console.log('JDGM upstream /api/raw/reviews response (non-JSON)'); }
    }
    res.json({ upstream: data, input: { params } });
  } catch (err) {
    console.error('JDGM raw-reviews error', err.response?.status, err.response?.data || err.message);
    res.status(502).json({ error: 'Upstream error', status: err.response?.status || 502, detail: err.response?.data || err.message });
  }
});

// Raw passthrough for full upstream products payload (debug/inspection)
app.get('/api/raw/products', async (req, res) => {
  try {
    const shopDomain = (req.query.shop_domain || process.env.SHOPIFY_SHOP_DOMAIN || '').trim();
    if (!process.env.JUDGEME_API_TOKEN) return res.status(500).json({ error: 'Server missing JUDGEME_API_TOKEN' });
    if (!shopDomain) return res.status(400).json({ error: 'Missing shop_domain (query or env SHOPIFY_SHOP_DOMAIN)' });

    const jdgmBase = process.env.JUDGEME_API_BASE || 'https://judge.me/api/v1';
    const url = `${jdgmBase}/products`;
    const params = {
      api_token: process.env.JUDGEME_API_TOKEN,
      shop_domain: shopDomain,
      per_page: Math.min(parseInt(req.query.per_page || '50', 10), 100),
      page: parseInt(req.query.page || '1', 10),
    };
    const allowedKeys = ['id', 'product_id', 'shopify_product_id', 'external_id', 'platform_product_id', 'product_external_id'];
    for (const k of allowedKeys) if (req.query[k] !== undefined) params[k] = req.query[k];

    const { data } = await axios.get(url, { params, timeout: 20000 });
    if (req.query.debug === '1' || req.query.debug === 'true') {
      try { console.log('JDGM upstream /api/raw/products response:', JSON.stringify(data)); }
      catch(_) { console.log('JDGM upstream /api/raw/products response (non-JSON)'); }
    }
    res.json({ upstream: data, input: { params } });
  } catch (err) {
    console.error('JDGM raw-products error', err.response?.status, err.response?.data || err.message);
    res.status(502).json({ error: 'Upstream error', status: err.response?.status || 502, detail: err.response?.data || err.message });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`JDGM Review Grid server listening on http://localhost:${PORT}`);
});
