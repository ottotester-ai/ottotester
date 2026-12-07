import * as React from 'react'
import { Eye, EyeOff } from 'lucide-react'

import { useObjectRef } from 'react-aria'
import { cn } from '@/lib/utils'
import { TextField, type TextFieldProps } from './textField'
import { ToggleButton } from './toggleButton'

export interface PasswordInputProps
  extends Omit<TextFieldProps, 'type' | 'multiline' | 'rows' | 'clearable' | 'trailing'> {
  /** Noun used in the reveal toggle's aria-label, e.g. "current
   * password". Defaults to "password". Set it when a screen has more
   * than one password field so screen-reader users can tell the
   * toggles apart. */
  revealLabel?: string
  /** When true, the field re-masks automatically once focus moves
   * outside the input + its own reveal toggle. Off by default
   * so existing callers (sign-in, sign-up, change-password) keep the
   * behavior they ship today; opted into by the credential editor
   * under Test Data, where a revealed secret left on screen if the
   * operator walks away is the failure mode we want to prevent.
   * Focus moving between the input and the toggle does NOT re-mask —
   * clicking the toggle would otherwise immediately undo itself. */
  reMaskOnBlur?: boolean
}

/**
 * Password text input with a built-in show/hide reveal toggle.
 *
 * NIST SP 800-63B recommends letting users reveal the secret they're
 * typing — it catches typos without a second "confirm password"
 * field. This is the single component every password field in the app
 * uses, so the affordance is consistent everywhere (sign-in, sign-up,
 * reset, change-password).
 *
 * `show` is internal state — revealing is purely presentational and
 * no parent needs to drive it. To force a re-mask (e.g. after a
 * successful password change has cleared the field), remount the
 * component by giving it a `key` that changes on success.
 *
 * Built on `TextField`, so it takes the same props (`label`,
 * `errorMessage`, `onChange` with the text, `autoComplete`, `required`,
 * `minLength`, `disabled`, `aria-*`, …). `type` is owned by this
 * component and therefore omitted from the props. The show button is a
 * `ToggleButton`, so a screen reader hears whether it is pressed.
 *
 * `fieldClassName` goes on the element around the label, box and button.
 */
export const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ className, fieldClassName, disabled, revealLabel = 'password', reMaskOnBlur, ...props }, ref) => {
    const [show, setShow] = React.useState(false)
    const boxRef = useObjectRef(ref)

    // Re-mask when focus leaves the box and its button, not when it moves
    // between them. `relatedTarget` is the element gaining focus. The pair
    // is the box's own parent, which holds only the box and the button; a
    // link in the label or the help text below is outside it, so moving
    // there re-masks. One handler on the wrapper hears both the box and
    // the button, so reveal, then Tab away from the button, re-masks too.
    const handleBlur = (e: React.FocusEvent<HTMLDivElement>) => {
      if (!reMaskOnBlur || !show) return
      const next = e.relatedTarget as Node | null
      const pair = boxRef.current?.parentElement
      if (!next || !pair?.contains(next)) setShow(false)
    }

    const toggleLabel = show ? `Hide ${revealLabel}` : `Show ${revealLabel}`

    return (
      <div onBlur={handleBlur} className={fieldClassName}>
        <TextField
          ref={boxRef as React.Ref<HTMLInputElement & HTMLTextAreaElement>}
          type={show ? 'text' : 'password'}
          disabled={disabled}
          // pr-9 leaves room for the button so long values don't slide
          // under it.
          className={cn('pr-9', className)}
          {...props}
          trailing={
            <ToggleButton
              pressed={show}
              onPressedChange={setShow}
              disabled={disabled}
              aria-label={toggleLabel}
              title={toggleLabel}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm text-muted-foreground hover:text-foreground data-[disabled]:opacity-50 data-[disabled]:cursor-not-allowed"
            >
              {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </ToggleButton>
          }
        />
      </div>
    )
  },
)
PasswordInput.displayName = 'PasswordInput'
