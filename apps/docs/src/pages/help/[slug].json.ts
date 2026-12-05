import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection, getEntry } from 'astro:content';

// Headers shared by every response. CORS is `*` because the help payload is
// genuinely public, unauthenticated, non-credentialed data — any frontend
// origin (localhost, staging, prod) needs to read it. Setting the header
// here also covers `astro dev` / `astro preview`, which don't serve
// `public/_headers`; in deployed builds Cloudflare Pages serves both, but
// duplicates with the same value are harmless.
const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

export const getStaticPaths: GetStaticPaths = async () => {
  const docs = await getCollection('docs');
  // Only emit JSON endpoints for top-level docs. Nested-slug docs
  // (e.g., `legal/privacy.mdx`) can't fit a single `[slug]` route
  // param — the `/` blows up at build time with "Missing
  // parameter: slug". The in-app HelpPanel surfaces tutorial /
  // how-to content, not legal pages or other static-policy
  // material, so the filter is a pragmatic gate rather than a
  // functional gap. If a nested-slug help endpoint is ever needed,
  // switch this route to `[...slug].json.ts` and consumers to a
  // rest-param URL shape.
  return docs
    .filter((doc) => !doc.id.includes('/'))
    .map((doc) => ({ params: { slug: doc.id } }));
};

export const GET: APIRoute = async ({ params }) => {
  const slug = params.slug;
  if (!slug) {
    return new Response(JSON.stringify({ error: 'slug required' }), {
      status: 400,
      headers: HEADERS,
    });
  }

  const entry = await getEntry('docs', slug);
  if (!entry) {
    return new Response(JSON.stringify({ error: 'not found', slug }), {
      status: 404,
      headers: HEADERS,
    });
  }

  // Only emit `related` when the topic both opted in AND has at
  // least one entry — empty arrays are truthy in JS, so a naive
  // `entry.data.related ? { related: ... } : {}` would emit
  // `related: []` for a topic that authored `related: []` (or had
  // every entry stripped). The HelpPanel drawer's contract is
  // "absence means no list", which the `.length` check preserves.
  const hasRelated =
    Array.isArray(entry.data.related) && entry.data.related.length > 0;
  const payload = {
    slug: entry.id,
    title: entry.data.title,
    summary: entry.data.summary,
    canonicalUrl: `/${entry.id}/`,
    // Optional curated next-actions list. Only present when the topic
    // author opted in via the `related` frontmatter block; consumers
    // (the HelpPanel drawer today) treat absence as "no list" — they
    // do not synthesize one from body content. Keeps the
    // editorial/structural surface single-sourced in the MDX.
    ...(hasRelated ? { related: entry.data.related } : {}),
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...HEADERS,
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400',
    },
  });
};
