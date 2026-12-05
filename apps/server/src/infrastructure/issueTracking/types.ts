/** Provider-agnostic issue tracking interface */

export interface IssueResult {
  issueId: string
  url: string
}

export interface IssueTrackingProvider {
  /** Create an issue. Returns the created issue's ID and URL. */
  createIssue(repo: string, token: string, title: string, body: string, labels: string[]): Promise<IssueResult>

  /** Find an open issue by label (for dedup). Returns null if none found. */
  findOpenIssue(repo: string, token: string, label: string): Promise<IssueResult | null>

  /** Close an issue by ID */
  closeIssue(repo: string, token: string, issueId: string, comment?: string): Promise<void>
}
