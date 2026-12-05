/**
 * What "Check this source" says about a zip of existing tests: what may be
 * wrong, and how to fix it. The same words whatever the cause, so they are
 * written once, here, and nothing that shows them words its own.
 *
 * A file of its own rather than part of `ReferenceDocsSection`, whose row
 * shows it, so the Add existing tests window uses the words without that
 * whole list.
 */
import type { ReactNode } from 'react'

/** A file's name inside the sentence. */
function FileName({ children }: { children: ReactNode }) {
  return <code className="rounded bg-muted px-1">{children}</code>
}

export function SourceCheckMessage({
  className,
  cantPropose,
  next = 'Then remove this zip and add the new one.',
}: {
  className?: string
  /** How many of a zip's tests can't be proposed, when it isn't added yet.
   * Said only when some can't. */
  cantPropose?: { tests: number; of: number }
  /** What to do with the new zip, where that isn't replacing one added. */
  next?: string
}) {
  return (
    <p className={className}>
      <strong className="font-semibold text-foreground">Some tests may be missing, or missing checks.</strong>{' '}
      {cantPropose && cantPropose.tests > 0 && (
        <>
          {cantPropose.tests} of {cantPropose.of} tests can&apos;t be proposed from this zip.{' '}
        </>
      )}
      This happens when OttoTester could not find or read all the code your tests use, or your Playwright config. To fix
      it, zip your tests with all the code they use, plus your <FileName>playwright.config</FileName>,{' '}
      <FileName>tsconfig.json</FileName> and <FileName>package.json</FileName>. {next}
    </p>
  )
}
