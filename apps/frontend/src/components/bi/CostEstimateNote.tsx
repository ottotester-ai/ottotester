/**
 * The note every screen that shows AI spend carries: the dollar figures
 * are estimates, the supplier's bill is the actual cost, and the token
 * counts behind the figures can differ from the supplier's own.
 *
 * Why it exists. The cost figures here are mostly worked out from each
 * supplier's published prices, and some are the supplier's own figure.
 * Neither is what a customer is billed: a hosted customer's bill comes
 * from OttoCloud, a self-hoster's from their own supplier. A dollar sign
 * reads as an invoice amount unless something says otherwise.
 *
 * The token counts are a reading of what each supplier reports, and
 * suppliers don't agree on how to count or split them up. Cached input is
 * the clearest case: some suppliers count it inside the input total and
 * others beside it, and the model's thinking is reported in different
 * ways too. So a count here can fairly differ from the one on the
 * supplier's dashboard, and the note says so rather than leaving it to
 * look like a bug.
 *
 * One component, so the words live in one place. Analytics, the run
 * drill-down and Org Settings › Usage all render this rather than their
 * own copy; a screen-specific variant would drift, and the point of the
 * note is that it says the same thing everywhere.
 *
 * Not `CostSourceNote`. That one tags a single figure as "as
 * billed", "estimated" or "part billed". This one speaks for the whole
 * screen, and the line under the headline keeps the distinction by
 * saying some figures are the supplier's own. Both stay.
 *
 * Lives in `components/bi/` rather than beside `CostSourceNote` in
 * `qualityReport/`, because Usage sits outside the analytics pages and
 * should not reach into the quality-report folder for it.
 *
 * Styling matches the hints already on these screens; the headline is
 * one step darker so it reads first. Spacing around it is the caller's,
 * passed as `className`, since each screen places it differently.
 */
export function CostEstimateNote({ className = '' }: { className?: string }) {
  return (
    <div className={`space-y-0.5 ${className}`.trim()}>
      <p className="text-xs font-medium text-foreground">
        Estimated. Check your model supplier for actual cost.
      </p>
      <p className="text-xs text-muted-foreground">
        These amounts are worked out from each AI supplier's published prices, or taken from the
        supplier's own figure when it gives one. Your bill from the supplier, or from OttoCloud if
        you buy AI from us, is the actual cost. The token counts behind them are our best estimate
        from what each supplier reports. Suppliers count and split up tokens differently,
        especially reused (cached) input and the model's thinking, so a count here can differ from
        the supplier's own.
      </p>
    </div>
  )
}
