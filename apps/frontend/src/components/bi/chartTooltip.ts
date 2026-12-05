/**
 * Shared helper for the analytics charts' custom tooltips.
 *
 * ECharts renders a tooltip formatter's string return as HTML. A chart that
 * writes its own formatter and puts a stored value into that string (a model
 * name, an agent name, a run id) would have any markup in the value parsed
 * rather than shown. ECharts' own default tooltip already escapes names and
 * values, so only custom formatters need this.
 *
 * The rule: a custom tooltip formatter passes every stored value through
 * `escapeForTooltip` before putting it into markup. Numbers the formatter
 * produces itself (`toFixed` output, counts) don't need it.
 *
 * Lives beside the charts (`components/bi/`) because they are the only
 * places that build tooltip markup by hand.
 */

/** Make a stored string safe to put into tooltip markup: every character
 * that could start a tag, an attribute or an entity becomes an entity. */
export function escapeForTooltip(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
