import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, expect, test } from 'vitest'
import { DropdownMenuSeparator } from '../src/ui/dropdown-menu.tsx'
import {
  SplitButton,
  SplitButtonAction,
  SplitButtonItem,
  SplitButtonMenu,
} from '../src/ui/split-button.tsx'

beforeAll(() => {
  // Radix's popper measures its trigger; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(cleanup)

function Example({ disabled = false }: { disabled?: boolean }) {
  return (
    <SplitButton variant="default" size="sm">
      <SplitButtonAction asChild>
        <a href="#/new" data-action="primary">
          New feature
        </a>
      </SplitButtonAction>
      <SplitButtonMenu label="More ways to start" data-action="more" disabled={disabled}>
        <SplitButtonItem href="#/new/plan" data-action="plan">
          New plan
        </SplitButtonItem>
        <DropdownMenuSeparator />
        <SplitButtonItem disabled description="Turn prototyping on first." data-action="prototype">
          New prototype
        </SplitButtonItem>
      </SplitButtonMenu>
    </SplitButton>
  )
}

function open(trigger: Element) {
  fireEvent.keyDown(trigger, { key: 'Enter' })
}

test('the default action is a one-click link, and the menu is closed', () => {
  const { container } = render(<Example />)
  const action = container.querySelector('[data-action="primary"]')
  expect(action?.getAttribute('href')).toBe('#/new')
  expect(action?.getAttribute('data-slot')).toBe('split-button-action')
  expect(container.querySelector('[data-slot="split-button"]')?.getAttribute('role')).toBe('group')
  expect(document.querySelector('[data-action="plan"]')).toBeNull()
})

test('both halves share the group’s variant and size, and the chevron is named', () => {
  const { container } = render(<Example />)
  const action = container.querySelector('[data-slot="split-button-action"]')
  const trigger = screen.getByRole('button', { name: 'More ways to start' })
  expect(action?.getAttribute('data-size')).toBe('sm')
  expect(trigger.getAttribute('data-size')).toBe('icon-sm')
  expect(action?.getAttribute('data-variant')).toBe('default')
  expect(trigger.getAttribute('data-variant')).toBe('default')
  expect(trigger.getAttribute('data-action')).toBe('more')
})

test('the chevron opens the menu: a link item, and a disabled item that says why', () => {
  render(<Example />)
  open(screen.getByRole('button', { name: 'More ways to start' }))
  const plan = document.querySelector('[data-action="plan"]')
  expect(plan?.tagName).toBe('A')
  expect(plan?.getAttribute('href')).toBe('#/new/plan')
  expect(plan?.getAttribute('role')).toBe('menuitem')

  const prototype = document.querySelector('[data-action="prototype"]')
  expect(prototype?.tagName).not.toBe('A')
  expect(prototype?.hasAttribute('data-disabled')).toBe(true)
  expect(prototype?.querySelector('[data-slot="split-button-item-description"]')?.textContent).toBe(
    'Turn prototyping on first.',
  )
})

test('a disabled chevron does not open', () => {
  render(<Example disabled />)
  const trigger = screen.getByRole('button', { name: 'More ways to start' })
  expect(trigger.hasAttribute('disabled')).toBe(true)
  open(trigger)
  expect(document.querySelector('[data-action="plan"]')).toBeNull()
})
