/**
 * The refiner prompt: the default body carries the "not supported by the
 * source" removal, and the user prompt shows the source document ahead of
 * the candidates, marked when the source had images the refiner cannot
 * see. The removal logic itself is pinned in `refineCandidates.test.ts`.
 */
import { describe, it, expect, vi } from 'vitest'

// The shared recorder keeps each prompt's load-time registration, which a
// plain mock would lose when vitest clears mock calls before each test.
const hoisted = await vi.hoisted(async () => {
  const { promptRegistrationRecorder } = await import('@server/domain/prompts/__tests__/_promptRegistrations.js')
  return { getActive: vi.fn(), ...promptRegistrationRecorder() }
})

vi.mock('@server/domain/prompts/promptRepository.js', () => ({
  getActive: hoisted.getActive,
  registerPromptDefault: hoisted.registerPromptDefault,
}))

const { buildRefinerUserPrompt, REFINER_VERSION } = await import('../refinerPrompt.js')

type Raw = Parameters<typeof buildRefinerUserPrompt>[0][number]
const candidate = { name: 'Search Using XOR Operator', description: 'd', intent: 'happy-path', tags: [] } as unknown as Raw

const defaultBody = (): string => hoisted.bodyOf('refiner.system')

describe('refiner default body', () => {
  it('may drop a candidate the source never mentions, but not for lack of detail, and not when images were sent', () => {
    const body = defaultBody()
    expect(body).toMatch(/drop a WHOLE candidate whose feature the document text never mentions/)
    expect(body).toMatch(/Do NOT drop a candidate because the document is brief/)
    expect(body).toMatch(/images you cannot see, do not drop anything for this reason/)
  })

  it('keeps checks that compare what the page shows', () => {
    expect(defaultBody()).toMatch(/Comparing what the page shows is browser-observable[\s\S]*Do NOT remove such a check/)
  })

  it('is versioned past the first refiner', () => {
    expect(REFINER_VERSION).toBe('refine-candidates@2')
  })
})

describe('buildRefinerUserPrompt', () => {
  it('puts the source document before the candidates', () => {
    const out = buildRefinerUserPrompt([candidate], { documentText: 'Users can combine terms with AND and OR.' })
    expect(out).toContain('## SOURCE DOCUMENT')
    expect(out.indexOf('combine terms with AND')).toBeLessThan(out.indexOf('[0] Search Using XOR Operator'))
    expect(out).not.toMatch(/images you cannot see/)
  })

  it('says when the source had images, so nothing is dropped as unsupported', () => {
    const out = buildRefinerUserPrompt([candidate], { documentText: 'text', hadImages: true })
    expect(out).toMatch(/also had images you cannot see\. Do not drop any candidate as unsupported/)
  })

  it('shows no source block when there is no text, as before', () => {
    const out = buildRefinerUserPrompt([candidate])
    expect(out).not.toContain('SOURCE DOCUMENT')
    expect(out).toContain('[0] Search Using XOR Operator')
  })
})
