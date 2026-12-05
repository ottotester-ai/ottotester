/**
 * Renders a React Email component to both HTML and plain-text strings.
 * Each Phase 3a template (Verify, PasswordReset, Welcome) is a JSX
 * component that this helper turns into the strings sendEmail() needs.
 */
import { render } from '@react-email/render'
import type { ReactElement } from 'react'

export interface RenderedEmail {
  html: string
  text: string
}

export async function renderEmail(component: ReactElement): Promise<RenderedEmail> {
  const [html, text] = await Promise.all([
    render(component, { pretty: false }),
    render(component, { plainText: true }),
  ])
  return { html, text }
}
