/**
 * Button — the one button, and the one link drawn as a button. Built on
 * React Aria Components (`Button`, `Link`).
 *
 * `onPress` runs on a press by mouse, touch, pen, Enter or Space, when the
 * pointer is released over the button. A press doesn't travel on to the
 * elements around the button, so a button inside a clickable row doesn't
 * also press the row.
 *
 * - `href` makes it a link that looks like a button. In-app paths move
 *   through React Router, with no page load; Ctrl, Cmd and middle-click
 *   open a new tab.
 * - `variant="bare"` draws nothing but focus, for a button whose look is
 *   all in `className`.
 * - `title` is set on the element, since React Aria drops it.
 * - `disabled` can't be pressed or focused. A button that must keep its
 *   hover text while unusable takes `aria-disabled` instead.
 *
 * While the screens move to `onPress`, `onClick` still
 * works, and `type` is "submit" unless set, as the browser's own button
 * was. Both go in the slice's last PR.
 */
import * as React from 'react'
import {
  Button as AriaButton,
  type ButtonProps as AriaButtonProps,
  type PressEvent,
} from 'react-aria-components'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'
import { useTitle } from './useTitle'
import { RouterLink } from './routerLink'

const buttonVariants = cva(
  'inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground shadow-sm hover:bg-primary/90',
        destructive: 'bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90',
        outline: 'border border-input bg-background shadow-xs hover:bg-accent hover:text-accent-foreground',
        secondary: 'bg-secondary text-secondary-foreground shadow-xs hover:bg-secondary/80',
        ghost: 'hover:bg-accent hover:text-accent-foreground',
        link: 'text-primary underline-offset-4 hover:underline',
        success: 'bg-success text-success-foreground shadow-sm hover:bg-success/90',
        /** No look of its own: the screen's `className` draws it. */
        bare: '',
      },
      size: {
        default: 'h-9 px-4 py-2',
        sm: 'h-8 rounded-md px-3 text-xs',
        lg: 'h-10 rounded-md px-8',
        icon: 'h-9 w-9',
        'icon-sm': 'h-8 w-8',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
)

export interface ButtonProps
  extends Omit<AriaButtonProps, 'className' | 'children' | 'style' | 'isDisabled' | 'type' | 'onClick'>,
    VariantProps<typeof buttonVariants> {
  className?: string
  children?: React.ReactNode
  style?: React.CSSProperties
  disabled?: boolean
  /** Hover text, set on the element itself. */
  title?: string
  type?: 'button' | 'submit' | 'reset'
  /** Makes it a link that looks like a button. */
  href?: string
  target?: string
  rel?: string
  /** For a button that stays focusable, and keeps its hover text, but
   * can't be pressed. */
  'aria-disabled'?: boolean | 'true' | 'false'
  'data-testid'?: string
  /** Use `onPress`. Kept only while the screens move. */
  onClick?: (e: PressEvent) => void
}

/** `bare` has no look but its focus ring; the rest share the base look. */
function classes(variant: ButtonProps['variant'], size: ButtonProps['size'], className?: string) {
  if (variant === 'bare') {
    return cn(
      'outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring data-[disabled]:cursor-not-allowed',
      className,
    )
  }
  return cn(buttonVariants({ variant, size }), 'data-[disabled]:pointer-events-none data-[disabled]:opacity-50', className)
}

// The ref is the element drawn: the button, or the link with `href`.
const Button = React.forwardRef<HTMLElement, ButtonProps>(
  (
    { className, variant, size, disabled, title, type, href, target, rel, onPress, onClick, children, ...rest },
    ref,
  ) => {
    const titledButton = useTitle<HTMLButtonElement>(title)
    const titledLink = useTitle<HTMLAnchorElement>(title)
    React.useImperativeHandle(
      ref,
      () => (href !== undefined ? titledLink.current : titledButton.current) as HTMLElement,
      [href],
    )
    const press = onPress || onClick ? (e: PressEvent) => { onPress?.(e); onClick?.(e) } : undefined

    if (href !== undefined) {
      return (
        <RouterLink
          // The rest goes on too (aria-labelledby, aria-current and the
          // like); React Aria's Link keeps what a link can carry.
          {...(rest as React.ComponentProps<typeof RouterLink>)}
          ref={titledLink}
          href={href}
          target={target}
          rel={rel}
          isDisabled={disabled}
          onPress={press}
          className={classes(variant, size, className)}
        >
          {children}
        </RouterLink>
      )
    }
    return (
      <AriaButton
        {...rest}
        ref={titledButton}
        // The browser's own button submits a form unless told otherwise;
        // React Aria's doesn't. Kept as the browser's until the screens
        // all say what they mean.
        type={type ?? 'submit'}
        isDisabled={disabled}
        onPress={press}
        className={classes(variant, size, className)}
      >
        {children}
      </AriaButton>
    )
  }
)
Button.displayName = 'Button'

export { Button, buttonVariants }
