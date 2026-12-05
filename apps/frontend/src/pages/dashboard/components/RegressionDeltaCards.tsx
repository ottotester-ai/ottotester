/**
 * Three side-by-side cards on the run-detail page: newly failing,
 * still failing (persistent), newly passing. Each lists up to N
 * sample tests with truncation indicator.
 */
import type { ReactNode } from 'react'
import { ArrowDownCircle, ArrowUpCircle, MinusCircle } from 'lucide-react'
import { Card, CardContent } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { RegressionDeltaResponse } from '@/types'

interface RegressionDeltaCardsProps {
  delta: RegressionDeltaResponse
  /** Max sample tests to surface per card before truncating. */
  sampleLimit?: number
}

export function RegressionDeltaCards({
  delta,
  sampleLimit = 5,
}: RegressionDeltaCardsProps) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
      <DeltaCard
        title="Newly failing"
        accent="destructive"
        icon={<ArrowDownCircle className="h-5 w-5 text-destructive" />}
        total={delta.newlyFailing.length}
        sampleLimit={sampleLimit}
        items={delta.newlyFailing.map((t) => ({
          testName: t.testName,
          hint: t.errorType,
        }))}
        emptyText="No regressions vs prior run."
      />
      <DeltaCard
        title="Still failing"
        accent="muted"
        icon={<MinusCircle className="h-5 w-5 text-muted-foreground" />}
        total={delta.persistentlyFailing.length}
        sampleLimit={sampleLimit}
        items={delta.persistentlyFailing.map((t) => ({
          testName: t.testName,
          hint: `${t.runsFailedInARow}× streak${t.errorType ? ` · ${t.errorType}` : ''}`,
        }))}
        emptyText="No persistently failing tests."
      />
      <DeltaCard
        title="Newly passing"
        accent="success"
        icon={<ArrowUpCircle className="h-5 w-5 text-success" />}
        total={delta.newlyPassing.length}
        sampleLimit={sampleLimit}
        items={delta.newlyPassing.map((t) => ({
          testName: t.testName,
          hint: t.priorErrorType ? `fixed: ${t.priorErrorType}` : undefined,
        }))}
        emptyText="No new passes vs prior run."
      />
    </div>
  )
}

interface DeltaCardProps {
  title: string
  accent: 'destructive' | 'success' | 'muted'
  icon: ReactNode
  total: number
  sampleLimit: number
  items: Array<{ testName: string; hint?: string }>
  emptyText: string
}

function DeltaCard({
  title,
  accent,
  icon,
  total,
  sampleLimit,
  items,
  emptyText,
}: DeltaCardProps) {
  const sample = items.slice(0, sampleLimit)
  const truncated = items.length > sampleLimit
  return (
    <Card
      className={cn(
        'border-l-4',
        accent === 'destructive' && 'border-l-destructive',
        accent === 'success' && 'border-l-success',
        accent === 'muted' && 'border-l-muted-foreground/40',
      )}
    >
      <CardContent className="p-4">
        <div className="flex items-center gap-2 mb-3">
          {icon}
          <span className="text-sm font-semibold flex-1">{title}</span>
          <span className="text-2xl font-bold tabular-nums">{total}</span>
        </div>
        {total === 0 ? (
          <p className="text-xs text-muted-foreground">{emptyText}</p>
        ) : (
          <ul className="space-y-1.5">
            {sample.map((item, i) => (
              <li key={i} className="text-xs">
                <div className="font-mono truncate" title={item.testName}>
                  {item.testName}
                </div>
                {item.hint && (
                  <div className="text-[11px] text-muted-foreground truncate">
                    {item.hint}
                  </div>
                )}
              </li>
            ))}
            {truncated && (
              <li className="text-[11px] text-muted-foreground italic">
                +{items.length - sampleLimit} more
              </li>
            )}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
