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
  const num = Number(maybeShopifyId);
  const looksShopify = Number.isFinite(num) && num > 1e12; // Shopify numeric IDs are large
  const tried = [];
  if (!looksShopify) return { id: String(maybeShopifyId), usedKey: 'jdgm_product_id', product: null };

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
      if (id) return { id: String(id), usedKey: key, product: prod };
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
    const withPhotos = req.query.with_photos; // optional passthrough
    const withVideos = req.query.with_videos; // optional passthrough

    if (!productId) return res.status(400).json({ error: 'Missing product_id' });
    if (!process.env.JUDGEME_API_TOKEN) return res.status(500).json({ error: 'Server missing JUDGEME_API_TOKEN' });
    if (!shopDomain) return res.status(400).json({ error: 'Missing shop_domain (query or env SHOPIFY_SHOP_DOMAIN)' });

    // NOTE: Judge.me API details may vary. Adjust endpoint/params as per your credentials & plan.
    const jdgmBase = process.env.JUDGEME_API_BASE || 'https://judge.me/api/v1';
    const resolution = await resolveJdgmProduct(jdgmBase, shopDomain, productId);
    let jdgmProductId = resolution.id;
    if (!jdgmProductId) {
      return res.status(400).json({
        error: 'Could not resolve Judge.me product_id from Shopify product ID',
        hint: 'Provide Judge.me product_id directly or ensure the product is synced in Judge.me',
        resolution,
      });
    }

    // Attempt common endpoint for reviews filtered by JDGM product_id
    const url = `${jdgmBase}/reviews`;

    const params = {
      api_token: process.env.JUDGEME_API_TOKEN,
      shop_domain: shopDomain,
      product_id: jdgmProductId,
      page,
      per_page: perPage,
      published: 1,
      ...(withPhotos ? { with_photos: withPhotos } : {}),
      ...(withVideos ? { with_videos: withVideos } : {}),
      // Additional filters can be applied if available, e.g., with_photos, with_videos
    };

    let { data } = await axios.get(url, { params, timeout: 20000 });

    // Fallback: some accounts use reviewable_id/type
    if (!data?.reviews?.length && !data?.data?.length) {
      const altParams = {
        ...params,
        reviewable_id: jdgmProductId,
        reviewable_type: 'Product',
      };
      try {
        const alt = await axios.get(url, { params: altParams, timeout: 20000 });
        if (alt.data) data = alt.data;
      } catch (e) {
        // ignore fallback error, keep original result
      }
    }
    if (req.query.debug === '1' || req.query.debug === 'true') {
      try { console.log('JDGM upstream /api/reviews response:', JSON.stringify(data)); }
      catch(_) { console.log('JDGM upstream /api/reviews response (non-JSON)'); }
    }

    // Normalize reviews to a consistent shape
    const normalized = (data.reviews || data.data || []).map(r => ({
      id: r.id || r.review_id || `${r.product_id || productId}-${r.id || 'unknown'}`,
      rating: r.rating || r.score || 0,
      title: r.title || '',
      body: r.body || r.content || '',
      author: r.reviewer ? (r.reviewer.name || r.reviewer) : (r.reviewer_name || 'Anonymous'),
      created_at: r.created_at || r.date || null,
      product_id: r.product_id || productId,
      media: extractMedia(r),
    }));

    const debug = req.query.debug === '1' || req.query.debug === 'true';
    res.json({ page, per_page: perPage, total: data.total || data.count || normalized.length, reviews: normalized, ...(debug ? { upstream: data } : {}) });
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
        media: extractMedia(r),
      });
    });

    const debug = req.query.debug === '1' || req.query.debug === 'true';
    res.json({ page, per_page: perPage, total: data.total || data.count || normalized.length, reviews: normalized, ...(debug ? { upstream: data } : {}) });
  } catch (err) {
    console.error('JDGM all-reviews error', err.response?.status, err.response?.data || err.message);
    res.status(502).json({ error: 'Upstream error', status: err.response?.status || 502, detail: err.response?.data || err.message });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`JDGM Review Grid server listening on http://localhost:${PORT}`);
});
