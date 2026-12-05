/**
 * Deduplicator for error messages.
 *
 * Normalizes error messages to fingerprints and tracks which
 * errors we've already seen to avoid redundant analysis.
 */

/**
 * Create a fingerprint from an error message.
 * Normalizes variable parts (line numbers, paths, values) so
 * similar errors have the same fingerprint.
 */
export function fingerprint(error: string): string {
  return (
    error
      // Normalize line numbers
      .replace(/at line \d+/gi, 'at line N')
      .replace(/:\d+:\d+/g, ':N:N')
      .replace(/line \d+/gi, 'line N')

      // Normalize file paths
      .replace(/\/[^\s:]+\.(ts|js|tsx|jsx)/g, '/FILE.$1')
      .replace(/[A-Z]:\\[^\s:]+\.(ts|js|tsx|jsx)/gi, 'FILE.$1')

      // Normalize long strings (selectors, etc.)
      .replace(/'[^']{30,}'/g, "'...'")
      .replace(/"[^"]{30,}"/g, '"..."')

      // Normalize memory addresses and hex values
      .replace(/0x[0-9a-f]+/gi, '0xHEX')

      // Normalize numbers in error messages
      .replace(/\d+ elements/g, 'N elements')
      .replace(/Timeout \d+ms/gi, 'Timeout Nms')
      .replace(/resolved to \d+/g, 'resolved to N')

      // Normalize whitespace
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
  )
}

/**
 * Deduplicator class that tracks seen error fingerprints.
 */
export class Deduplicator {
  private seen = new Set<string>()

  /**
   * Check if we've already seen this error.
   * If not, mark it as seen and return false.
   * If yes, return true.
   */
  isDuplicate(error: string): boolean {
    const fp = fingerprint(error)
    if (this.seen.has(fp)) {
      return true
    }
    this.seen.add(fp)
    return false
  }

  /**
   * Check if we've seen this error without marking it.
   */
  hasSeen(error: string): boolean {
    return this.seen.has(fingerprint(error))
  }

  /**
   * Get the number of unique errors seen.
   */
  get size(): number {
    return this.seen.size
  }

  /**
   * Clear all seen fingerprints.
   */
  clear(): void {
    this.seen.clear()
  }
}
