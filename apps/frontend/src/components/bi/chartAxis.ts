/**
 * chartAxis — shared ECharts axis helpers for the BI dashboards.
 *
 * `leftYAxisName` places a value-axis unit ROTATED on the left of the
 * chart (vertical, mid-axis) instead of ECharts' default top-end
 * placement. The top edge is where the scrolling model/agent legend
 * renders, so an 'end'-placed y-axis name overlaps it. Spread the
 * result into a `type: 'value'` yAxis, and pair with `grid.left >= 56`
 * (more when the tick labels are wide, e.g. `$0.00`) so the rotated name
 * clears the tick labels.
 */
export function leftYAxisName(name: string) {
  return {
    name,
    nameLocation: 'middle' as const,
    nameGap: 40,
    nameTextStyle: { fontSize: 10 },
  }
}
