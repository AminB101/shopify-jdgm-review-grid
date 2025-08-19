# Shopify Judge.me Review Grid (Private App)

A beautiful Masonry grid that shows Judge.me product reviews with images, videos, text, and infinite scroll. Built as a minimal Express app + embeddable storefront snippet.

## Features
- Masonry layout with rounded cards similar to your reference
- Images and videos (with a video badge)
- Star ratings, title, and short text
- Infinite scroll to load all reviews (e.g., 300+)
- Small footprint: vanilla JS + CSS, no external libs

## Quick start
1. Install dependencies
   ```bash
   npm install
   ```
2. Create a `.env` from `.env.example` and fill values
   - `JUDGEME_API_TOKEN`: Your Judge.me API token
   - `SHOPIFY_SHOP_DOMAIN`: your-shop.myshopify.com (or pass from client)
   - Optionally restrict `ALLOWED_ORIGINS`
3. Run locally
   ```bash
   npm run dev
   ```
   Open http://localhost:3000/public/index.html to see the demo.

## Shopify theme integration
Add this container to your product template (e.g., `templates/product.liquid` or a section):
```liquid
<div
  data-jdgm-grid
  data-product-id="{{ product.id }}"
  data-shop-domain="{{ shop.permanent_domain }}"
  data-per-page="50"
></div>
```
Include the assets (host them from your app domain):
```liquid
<link rel="stylesheet" href="https://YOUR-APP-DOMAIN/public/jdgm-grid.css">
<script>
  window.JDGM_GRID_API_BASE = 'https://YOUR-APP-DOMAIN/api';
</script>
<script src="https://YOUR-APP-DOMAIN/public/jdgm-grid.js" defer></script>
```

### Via App Proxy (recommended)
If this is a Shopify private app, set up an App Proxy so your storefront calls a path like `/apps/jdgm-grid/reviews` that forwards to this server's `/api/reviews`.

## API
`GET /api/reviews?product_id=ID&page=1&per_page=50&shop_domain=your-shop.myshopify.com`
- Proxies to Judge.me and returns normalized JSON:
```json
{
  "page": 1,
  "per_page": 50,
  "total": 300,
  "reviews": [
    {
      "id": "...",
      "rating": 5,
      "title": "Great!",
      "body": "Loved it",
      "author": "Jane",
      "created_at": "2024-06-01",
      "product_id": 123456789,
      "media": [ { "type": "image", "url": "https://...", "thumbnail": "https://..." } ]
    }
  ]
}
```

> Note: Exact Judge.me fields depend on your plan and API. Adjust `server.js` mapping accordingly once you confirm your endpoint/params.

## Styling
Edit `public/jdgm-grid.css`. Key classes:
- `.jdgm-grid-wrap`
- `.jdgm-masonry`
- `.jdgm-card`, `.jdgm-media`, `.jdgm-body`
- `.jdgm-stars`, `.jdgm-star`, `.jdgm-title`, `.jdgm-text`

## Production
- Deploy behind HTTPS, configure `ALLOWED_ORIGINS`
- Use App Proxy for storefront XHR
- Cache pages server-side if needed to reduce API calls

## What I need from you
- Judge.me API token
- Store domain
- Example product ID with many reviews (images/videos)
- If you have specific brand colors/rounded sizes, share them and I’ll tune CSS
