/**
 * A split button: one default action, and a chevron beside it that opens a
 * menu of the others. The default stays one click; the rest are one more.
 *
 * ```tsx
 * <SplitButton size="sm">
 *   <SplitButtonAction asChild>
 *     <a href="#/new">New feature</a>
 *   </SplitButtonAction>
 *   <SplitButtonMenu label="More ways to start">
 *     <SplitButtonItem href="#/new/plan">New plan</SplitButtonItem>
 *     <SplitButtonItem disabled description="Turn prototyping on first.">
 *       New prototype
 *     </SplitButtonItem>
 *   </SplitButtonMenu>
 * </SplitButton>
 * ```
 *
 * Variant and size are set once on the group and shared by both halves. The
 * menu takes any of `dropdown-menu`'s parts; `SplitButtonItem` is an item that
 * can be a link and can carry a second line for what it does, or why it is
 * disabled.
 */
import type { VariantProps } from 'class-variance-authority'
import { ChevronDownIcon } from 'lucide-react'
import type { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui'
import type * as React from 'react'
import { createContext, useContext } from 'react'
import { cn } from '../lib/utils.ts'
import { Button, type buttonVariants } from './button.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './dropdown-menu.tsx'

type SplitButtonVariant = 'default' | 'outline' | 'secondary'
type SplitButtonSize = 'default' | 'xs' | 'sm' | 'lg'

const SplitButtonContext = createContext<{ variant: SplitButtonVariant; size: SplitButtonSize }>({
  variant: 'default',
  size: 'default',
})

/** The trigger is square, as tall as the action beside it. */
const TRIGGER_SIZE: Record<SplitButtonSize, VariantProps<typeof buttonVariants>['size']> = {
  default: 'icon',
  xs: 'icon-xs',
  sm: 'icon-sm',
  lg: 'icon-lg',
}

/** The seam between the halves: a filled button has no border to lean on. */
const SEAM: Record<SplitButtonVariant, string> = {
  default: 'border-l border-primary-foreground/25',
  secondary: 'border-l border-foreground/10',
  outline: '-ml-px',
}

function SplitButton({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<'div'> & { variant?: SplitButtonVariant; size?: SplitButtonSize }) {
  return (
    <SplitButtonContext.Provider value={{ variant, size }}>
      <div
        role="group"
        data-slot="split-button"
        data-variant={variant}
        data-size={size}
        className={cn('inline-flex items-stretch', className)}
        {...props}
      />
    </SplitButtonContext.Provider>
  )
}

/** The default action: any `Button` prop, `asChild` for a link. */
function SplitButtonAction({
  className,
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  const { variant, size } = useContext(SplitButtonContext)
  return (
    <Button
      data-slot="split-button-action"
      variant={variant}
      size={size}
      className={cn('rounded-r-none focus-visible:z-10', className)}
      {...props}
    />
  )
}

/**
 * The chevron and the menu it opens. `label` names the chevron, which has no
 * text; the children are the menu's items. Other props reach the chevron's
 * button, so a consumer can put its own hooks on it.
 */
function SplitButtonMenu({
  label,
  children,
  align = 'end',
  contentClassName,
  className,
  disabled,
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'children' | 'asChild'> & {
  label: string
  children: React.ReactNode
  align?: React.ComponentProps<typeof DropdownMenuPrimitive.Content>['align']
  contentClassName?: string
}) {
  const { variant, size } = useContext(SplitButtonContext)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          data-slot="split-button-trigger"
          variant={variant}
          size={TRIGGER_SIZE[size]}
          aria-label={label}
          title={label}
          className={cn('rounded-l-none focus-visible:z-10', SEAM[variant], className)}
          {...props}
        >
          <ChevronDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className={cn('min-w-56 max-w-80', contentClassName)}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * A menu item, a link when given `href`, with an optional second, quieter
 * line. A disabled item is never a link: it keeps its text and says why in
 * `description`, so an action is never silently missing.
 */
function SplitButtonItem({
  className,
  href,
  description,
  disabled,
  children,
  ...props
}: Omit<React.ComponentProps<typeof DropdownMenuItem>, 'asChild'> & {
  href?: string
  description?: React.ReactNode
}) {
  const body =
    description === undefined ? (
      children
    ) : (
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2">{children}</span>
        <span data-slot="split-button-item-description" className="text-xs text-muted-foreground">
          {description}
        </span>
      </span>
    )
  const classes = cn(description !== undefined && 'items-start', className)
  if (href !== undefined && disabled !== true) {
    return (
      <DropdownMenuItem asChild className={classes} {...props}>
        <a href={href}>{body}</a>
      </DropdownMenuItem>
    )
  }
  return (
    <DropdownMenuItem disabled={disabled === true} className={classes} {...props}>
      {body}
    </DropdownMenuItem>
  )
}

export { SplitButton, SplitButtonAction, SplitButtonItem, SplitButtonMenu }
