# LaPis website

The LaPis landing page is a static site with no build step. It can be deployed from the repository root to either Cloudflare Workers Static Assets or Cloudflare Pages.

The page repeats claims and benchmark figures from the [main README](../README.md). When they change there, change them here too.

## Cloudflare Workers

The root [`wrangler.jsonc`](../wrangler.jsonc) points Workers Static Assets at this directory.

```bash
npx wrangler dev      # preview
npx wrangler deploy
```

For a Git-connected Worker, leave **Build command** empty and use `npx wrangler deploy` as the deploy command.

## Cloudflare Pages

Use these build settings for a Git-connected Pages project:

- **Framework preset:** None
- **Build command:** leave empty
- **Build output directory:** `website`
- **Root directory:** `/`

## Local preview

Any static file server can preview the site:

```bash
npx serve website
```

Opening `index.html` directly shows the page without styles, because its paths start at the root of the site.
