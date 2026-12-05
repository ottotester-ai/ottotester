/**
 * Shared MCP catalog-trimming helper.
 *
 * Every agent runner that consumes the MCP catalog applies the same
 * pattern: take ALL the tool names the MCP server exposes, filter to
 * the agent's allowlist, exclude the rest from the client, log a
 * trim summary at debug level. Before extraction this lived inline
 * in `agents/planner.ts` and `agents/generator.ts` as near-identical
 * 6-7 line blocks. Centralizing means the log shape, the filter
 * predicate, and the early-return-on-empty rule all live once.
 *
 * Why this matters: the MCP catalog exposes 80+ tools by default
 * (full Playwright surface + auth helpers + our own extensions).
 * Per-agent allowlists trim that to ~10-25 to save ~10-20K tokens
 * per iteration on tool schema the agent doesn't use. Every new
 * agent should call this rather than reimplementing the loop.
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions'

/** Minimal MCP-client surface the trimmer needs. Structural typing
 * means real `PlaywrightMcpClient` instances satisfy it without
 * a cast — kept narrow so test stubs are easy to construct. */
export interface McpCatalogClient {
  getSdkToolSchemas(): ChatCompletionTool[]
  excludeTools(names: string[]): void
}

/**
 * Trim the MCP client's tool catalog to the supplied allowlist. Calls
 * `excludeTools` with everything NOT in the allowlist, then logs a
 * one-line summary at debug level (`<Tag> MCP catalog trimmed: kept/
 * total tools kept (excluded N)`).
 *
 * No-op when the allowlist already covers every tool (zero exclusions)
 * — the early return avoids both a redundant `excludeTools([])` call
 * and a misleading "0 excluded" log line.
 *
 * `tag` is purely cosmetic — appears in the log message as the
 * capitalized agent label ("Planner", "Generator"). Pass whatever
 * reads naturally in operator log scraping.
 */
export function trimMcpCatalog(
  client: McpCatalogClient,
  allowlist: ReadonlySet<string>,
  tag: string,
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void,
): void {
  const allMcpToolNames = client.getSdkToolSchemas()
    .map(t => ('function' in t ? t.function.name : ''))
    .filter(Boolean)
  const toExclude = allMcpToolNames.filter(name => !allowlist.has(name))
  if (toExclude.length > 0) {
    client.excludeTools(toExclude)
    log(
      'debug',
      `${tag} MCP catalog trimmed: ${allMcpToolNames.length - toExclude.length}/${allMcpToolNames.length} tools kept (excluded ${toExclude.length})`,
    )
  }
}
