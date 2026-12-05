/**
 * The migrated curated templates still produce valid TypeScript.
 *
 * The reach-the-form routine and the reuse short-circuit are now stamped in
 * from emitters. An emitter that produced malformed source — an unbalanced
 * brace, a stray backtick — would break every generated fixture spec at
 * compile time, which the string-shape assertions elsewhere cannot catch.
 * So this transpiles each provider's spec after placeholder substitution and
 * fails on any syntax diagnostic.
 */
import { describe, it, expect } from 'vitest'
import ts from 'typescript'
import { loginGovTemplate } from '@server/application/fixtures/library/loginGov.js'
import { oktaTemplate } from '@server/application/fixtures/library/okta.js'
import { substituteRolePlaceholders } from '@server/application/fixtures/librarySelector.js'

function syntaxDiagnostics(spec: string): string[] {
  const resolved = substituteRolePlaceholders(spec, 'Applicant')
  const out = ts.transpileModule(resolved, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  return (out.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  )
}

describe('migrated curated templates transpile cleanly', () => {
  it('Login.gov spec has no syntax errors after placeholder substitution', () => {
    expect(syntaxDiagnostics(loginGovTemplate.specTemplate)).toEqual([])
  })

  it('Okta spec has no syntax errors after placeholder substitution', () => {
    expect(syntaxDiagnostics(oktaTemplate.specTemplate)).toEqual([])
  })
})
