/**
 * Shared look for the typed-parts fields (`DateField`, `TimeField`):
 * the box heights and the style of one part (month, hour, AM/PM).
 */

/** Heights that match the boxes a field sits beside: `default` is the
 * app's `Input` (36px), `sm` a compact filter row (32px), `xs` a dense
 * condition row (28px). */
export type FieldSize = 'default' | 'sm' | 'xs'

export const fieldSizes: Record<FieldSize, { box: string; button: string }> = {
  default: { box: 'h-9 text-sm', button: 'w-8' },
  sm: { box: 'h-8 text-xs', button: 'w-7' },
  xs: { box: 'h-7 text-xs', button: 'w-6' },
}

/** One typed part. Untyped parts show their placeholder (mm, dd, yyyy,
 * ––) in gray; the part being typed is marked in the primary color. */
export const segmentClass = [
  'rounded-sm px-px tabular-nums caret-transparent outline-hidden',
  'data-[placeholder]:text-muted-foreground data-[type=literal]:text-muted-foreground',
  'focus:bg-primary focus:text-primary-foreground data-[placeholder]:focus:text-primary-foreground',
].join(' ')
