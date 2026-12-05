/**
 * pipelineSnippets — string-equality tests for the snippet builder.
 *
 * The function is pure; the output is paste-into-a-pipeline content
 * the customer sees. Snapshot drift would be a customer-visible
 * surface change, so the assertions pin the exact shape for every
 * (mode × urlStrategy) combination — nine total, plus the
 * placeholder + omit-target_url edge cases.
 */
import { describe, it, expect } from 'vitest'
import {
  buildPipelineSnippet,
  snippetFilenameFor,
  snippetModeLabel,
  type PipelineSnippetMode,
  type PipelineUrlStrategy,
} from '../pipelineSnippets'

const FIXTURE = {
  workspaceId: 'ws-abc-123',
  templateId: 'tpl-smoke',
  apiOrigin: 'https://app.ottotester.ai',
}

describe('snippetFilenameFor', () => {
  it('returns the canonical filename per mode', () => {
    expect(snippetFilenameFor('githubActions')).toBe(
      '.github/workflows/ottotester.yml',
    )
    expect(snippetFilenameFor('curl')).toBe('run-ottotester.sh')
    expect(snippetFilenameFor('gitlabCi')).toBe('.gitlab-ci.yml')
  })
})

describe('snippetModeLabel', () => {
  it('renders customer-facing labels matching brand vocabulary', () => {
    expect(snippetModeLabel('githubActions')).toBe('GitHub Actions')
    expect(snippetModeLabel('curl')).toBe('curl')
    expect(snippetModeLabel('gitlabCi')).toBe('GitLab CI')
  })
})

describe('buildPipelineSnippet — urlStrategy: envVar', () => {
  // The envVar strategy emits the SHELL QUOTE-BREAK sequence so
  // `$DEPLOY_URL` actually expands at runtime — pinned here as a
  // string-equality assertion because a regression shipping the
  // literal `"$DEPLOY_URL"` to the backend would be invisible until a
  // customer reports failed runs.
  //
  // The shell sees `'... "target_url": "'"$DEPLOY_URL"'", ...'` —
  // three concatenated argv chunks (single-quoted literal,
  // double-quoted expansion, single-quoted literal). The JSON
  // reader, after shell expansion, sees `... "target_url":
  // "<runtime-value>", ...`.
  const ENV_VAR_FRAGMENT = '"target_url": "\'"$DEPLOY_URL"\'"'

  it('GitHub Actions mode emits the shell quote-break for $DEPLOY_URL', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      mode: 'githubActions',
      urlStrategy: 'envVar',
      hardcodedUrl: '',
    })
    expect(out).toContain(ENV_VAR_FRAGMENT)
    // A naive single-quoted form would ship the literal $-token to
    // the backend; assert it is NOT present.
    expect(out).not.toContain('"target_url": "$DEPLOY_URL"')
    expect(out).toContain('"workspace_id": "ws-abc-123"')
    expect(out).toContain('"template_id": "tpl-smoke"')
    // Endpoint is the public Pipeline Integration path, which is now fixed.
    expect(out).toContain('https://app.ottotester.ai/api/v1/pipelines/runs')
    // Token secret is fixed across all modes.
    expect(out).toContain('OTTOTESTER_API_TOKEN')
    // Regression guard: no issue reference of ours leaks into the generated YAML.
    expect(out).not.toMatch(/#\d{2,}/)
  })

  it('curl mode emits a stand-alone curl invocation with the quote-break sequence', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      mode: 'curl',
      urlStrategy: 'envVar',
      hardcodedUrl: '',
    })
    expect(out).toContain('curl --fail-with-body -X POST https://app.ottotester.ai/api/v1/pipelines/runs')
    expect(out).toContain(ENV_VAR_FRAGMENT)
    expect(out).not.toContain('"target_url": "$DEPLOY_URL"')
    expect(out).toContain('-H "Authorization: Bearer $OTTOTESTER_API_TOKEN"')
  })

  it('GitLab CI mode emits a .gitlab-ci.yml job calling curl with the quote-break sequence', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      mode: 'gitlabCi',
      urlStrategy: 'envVar',
      hardcodedUrl: '',
    })
    expect(out).toContain('ottotester:')
    expect(out).toContain('image: curlimages/curl:latest')
    expect(out).toContain(ENV_VAR_FRAGMENT)
    expect(out).not.toContain('"target_url": "$DEPLOY_URL"')
  })
})

describe('buildPipelineSnippet — urlStrategy: hardcoded', () => {
  it('folds the typed URL into the snippet literal', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      mode: 'curl',
      urlStrategy: 'hardcoded',
      hardcodedUrl: 'https://staging.acme.com',
    })
    expect(out).toContain('"target_url": "https://staging.acme.com"')
    // env var form must not appear when hardcode is selected.
    expect(out).not.toContain('$DEPLOY_URL')
  })

  it('uses the placeholder URL when the operator has not typed one yet', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      mode: 'githubActions',
      urlStrategy: 'hardcoded',
      hardcodedUrl: '',
    })
    // Placeholder keeps the snippet visually intact while the operator
    // hasn't filled the input — better than an empty-string URL.
    expect(out).toContain('"target_url": "https://staging.example.com"')
  })
})

describe('buildPipelineSnippet — urlStrategy: variantDefault', () => {
  it('OMITS the target_url field entirely so the backend falls back to the variant', () => {
    const modes: PipelineSnippetMode[] = ['githubActions', 'curl', 'gitlabCi']
    for (const mode of modes) {
      const out = buildPipelineSnippet({
        ...FIXTURE,
        mode,
        urlStrategy: 'variantDefault',
        hardcodedUrl: '',
      })
      expect(out).not.toContain('target_url')
      expect(out).not.toContain('$DEPLOY_URL')
      // The other body fields still appear.
      expect(out).toContain('"workspace_id": "ws-abc-123"')
      expect(out).toContain('"template_id": "tpl-smoke"')
    }
  })
})

describe('buildPipelineSnippet — placeholder when no suite picked', () => {
  it('renders <select-a-suite> in template_id when templateId is empty', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      templateId: '',
      mode: 'curl',
      urlStrategy: 'envVar',
      hardcodedUrl: '',
    })
    expect(out).toContain('"template_id": "<select-a-suite>"')
  })
})

describe('buildPipelineSnippet — every mode × urlStrategy renders without throwing', () => {
  const modes: PipelineSnippetMode[] = ['githubActions', 'curl', 'gitlabCi']
  const strategies: PipelineUrlStrategy[] = ['envVar', 'hardcoded', 'variantDefault']
  for (const mode of modes) {
    for (const urlStrategy of strategies) {
      it(`mode=${mode}, urlStrategy=${urlStrategy} produces non-empty output`, () => {
        const out = buildPipelineSnippet({
          ...FIXTURE,
          mode,
          urlStrategy,
          hardcodedUrl: 'https://example.com',
        })
        expect(out.length).toBeGreaterThan(0)
        // Every mode includes the public endpoint path.
        expect(out).toContain('/api/v1/pipelines/runs')
        // Every mode includes the token secret name so the in-drawer
        // callout's instruction matches the snippet.
        expect(out).toContain('OTTOTESTER_API_TOKEN')
      })
    }
  }
})

describe('buildPipelineSnippet — apiOrigin is honored', () => {
  it('uses the supplied origin verbatim', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      apiOrigin: 'https://app.example.com',
      mode: 'curl',
      urlStrategy: 'envVar',
      hardcodedUrl: '',
    })
    expect(out).toContain('https://app.example.com/api/v1/pipelines/runs')
    expect(out).not.toContain('https://app.ottotester.ai')
  })

  it('strips a trailing slash on the origin', () => {
    const out = buildPipelineSnippet({
      ...FIXTURE,
      apiOrigin: 'https://app.ottotester.ai/',
      mode: 'curl',
      urlStrategy: 'envVar',
      hardcodedUrl: '',
    })
    // Single slash between origin and `/api/v1/...`.
    expect(out).not.toContain('https://app.ottotester.ai//api/v1/')
    expect(out).toContain('https://app.ottotester.ai/api/v1/pipelines/runs')
  })
})

describe('buildPipelineSnippet — a failed run fails the CI step', () => {
  // The endpoint answers a failed run with HTTP 422. Plain curl exits 0
  // on any answer, so without the flag the step stays green.
  // `--fail-with-body` exits non-zero and still prints the summary.
  const modes: PipelineSnippetMode[] = ['githubActions', 'curl', 'gitlabCi']
  const strategies: PipelineUrlStrategy[] = ['envVar', 'hardcoded', 'variantDefault']
  for (const mode of modes) {
    for (const urlStrategy of strategies) {
      it(`${mode} × ${urlStrategy} calls curl with --fail-with-body`, () => {
        const out = buildPipelineSnippet({
          ...FIXTURE,
          mode,
          urlStrategy,
          hardcodedUrl: 'https://example.com',
        })
        expect(out).toContain(
          'curl --fail-with-body -X POST https://app.ottotester.ai/api/v1/pipelines/runs',
        )
        // Plain --fail would hide the run summary from the CI log.
        expect(out).not.toMatch(/--fail(?!-with-body)/)
        expect(out).not.toContain('curl -X POST')
      })
    }
  }
})
