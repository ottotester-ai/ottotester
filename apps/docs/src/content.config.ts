import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { docsLoader } from '@astrojs/starlight/loaders';
import { docsSchema } from '@astrojs/starlight/schema';

// Astro 6 deprecated `import { z } from 'astro:content'` (removed in
// Astro 7) in favor of `astro/zod`. Migrated in an upgrade pass —
// matches Astro 6.x recommended import for schema authoring; the
// runtime zod surface is unchanged, only the module name moved.

// Help content lives in this app's native `src/content/docs/` directory
// and is read by Starlight's bundled `docsLoader()` (ADR 0023, superseding
// ADR 0013's repo-root `docs/help/` placement). The earlier glob-loader
// override existed only to point at `docs/help/`; moving the content into
// the app restores the native loader — and with it Starlight's
// last-commit-date feature — and lets help pages import Starlight
// components. The in-app HelpPanel is unaffected: it still fetches the
// built `/help/<slug>.json` endpoint over HTTP, which reads this same
// `docs` collection regardless of where the source files live.
export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({
      extend: z.object({
        summary: z
          .string()
          .min(40, 'summary must be at least 40 chars — HelpPanel renders this verbatim')
          .max(1200, 'summary should stay short — long-form belongs in the page body'),
        // Optional curated list of "things you'd want to do next from
        // this topic." Surfaced inline in the in-app HelpPanel drawer
        // as a tap-list under the summary so high-leverage entry
        // points don't require a click-through to the full docs site.
        // Currently populated only on `how-to.mdx` (the verb-first
        // hub the top-nav Help icon opens by default).
        // Other topics MAY add a `related`
        // block in future without changing this schema.
        //
        // Schema notes:
        // - `title` is short (≤ 64 chars) — drawer row header.
        // - `description` is one-liner copy (≤ 160 chars) — single
        //   line under the title.
        // - `href` is the docs-relative path the row links to,
        //   including any fragment (e.g. `/variants#add-a-variant`).
        //   The HelpPanel prepends `DOCS_BASE_URL` at render time
        //   the same way it does for in-body Markdown links.
        related: z
          .array(
            z.object({
              title: z.string().min(1).max(64),
              description: z.string().min(1).max(160),
              // Allowlisted href shapes — must match the resolver's
              // safe-form rules in `HelpPanel.tsx` (`resolveDocsHref`).
              // Blocks `javascript:`, `data:`, and other unsafe
              // schemes at the build layer so an unsafe href never
              // ships in the JSON payload regardless of what the
              // runtime resolver does.
              //
              // Allowed:
              //   `/path` or `/path#fragment` — docs-relative
              //   `#fragment` — anchor on the topic's canonical page
              //   `//host/path` — protocol-relative
              //   `http://...`, `https://...`, `mailto:...`, `tel:...`
              //
              // The regex is intentionally narrow — adding a new safe
              // form is one line, the cost of an accidental
              // `javascript:` shipping is much higher.
              href: z
                .string()
                .min(1)
                .regex(
                  /^(?:\/|#|\/\/|https?:|mailto:|tel:)/i,
                  'href must be docs-relative (/path), a fragment (#anchor), protocol-relative (//host), or a safe absolute URL (http://, https://, mailto:, tel:). Unsafe schemes (javascript:, data:) and bare relative paths are not allowed.',
                ),
            }),
          )
          .optional(),
      }),
    }),
  }),
};
