import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App.tsx'
import { type Bridge, fakeBridge } from '../src/bridge.ts'
import { age, itemRef } from '../src/text.ts'

afterEach(cleanup)

async function mount(bridge: Bridge = fakeBridge()) {
  const view = render(<App bridge={bridge} />)
  await act(async () => {})
  return view
}

/** Clicks a project in the sidebar. */
async function pick(name: string) {
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Projects' })).getByText(name))
  await act(async () => {})
}

/** An open project's details: its page shows first, and its header goes to them. */
async function details(name: string) {
  await pick(name)
  fireEvent.click(screen.getByRole('button', { name: 'Details' }))
  await act(async () => {})
}

describe('the app window', () => {
  it('lists what is waiting across projects, and a row goes to its route', async () => {
    const bridge = fakeBridge()
    const show = vi.spyOn(bridge, 'showProject')
    await mount(bridge)

    const list = screen.getByLabelText('Waiting on you')
    expect(within(list).getByText('Waiting for the operator')).toBeTruthy()
    expect(within(list).getByText('node p3 in run r1')).toBeTruthy()

    fireEvent.click(within(list).getByRole('button'))
    expect(show).toHaveBeenCalledWith('p0000000000000001', '#/runs/r1/nodes/p3')
  })

  it('opens a closed project and shows its check, then its page', async () => {
    const bridge = fakeBridge()
    const show = vi.spyOn(bridge, 'showProject')
    await mount(bridge)
    await pick('billing-api')

    expect(screen.getByLabelText('Project check').textContent).toContain('a git repository')
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await act(async () => {})
    expect(show).toHaveBeenCalledWith('p0000000000000002')
    expect(screen.getByRole('heading', { name: 'billing-api' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Maestro' }).getAttribute('aria-selected')).toBe('true')
  })

  it('removes a project only after asking, and says nothing on disk changes', async () => {
    const bridge = fakeBridge()
    const remove = vi.spyOn(bridge, 'removeProject')
    await mount(bridge)
    await pick('billing-api')

    expect(screen.getByText(/Nothing in its folder changes/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove project' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove billing-api' }))
    await act(async () => {})
    expect(remove).toHaveBeenCalledWith('p0000000000000002')
    expect(screen.queryByText('billing-api')).toBeNull()
  })

  it('adds the folder the OS dialog returns, and shows a refusal', async () => {
    const bridge = fakeBridge()
    await mount(bridge)
    fireEvent.click(screen.getAllByRole('button', { name: 'Add project' })[0]!)
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'checkout-service' })).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: 'Add project' })[0]!)
    await act(async () => {})
    expect(screen.getByText('this project is already in the list')).toBeTruthy()
  })
})

describe('remote projects', () => {
  const paste = (address: string) => {
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: address } })
    fireEvent.click(screen.getByRole('button', { name: /^(Connect|Add and connect)$/ }))
  }

  it('adds one from a pasted loopback address and never lists its token', async () => {
    const bridge = fakeBridge()
    const add = vi.spyOn(bridge, 'addRemoteProject')
    await mount(bridge)
    fireEvent.click(screen.getByRole('button', { name: 'Add remote project' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'devbox shop' } })
    paste('http://127.0.0.1:47123/?token=secret')
    await act(async () => {})

    expect(add).toHaveBeenCalledWith('http://127.0.0.1:47123/?token=secret', 'devbox shop')
    // Connected, so its page shows; its details list the address, never the token.
    expect(screen.getByRole('heading', { name: 'devbox shop' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    await act(async () => {})
    expect(screen.getByText('http://127.0.0.1:47123')).toBeTruthy()
    expect(document.body.textContent).not.toContain('secret')
    // Its check runs on its own machine.
    expect(screen.queryByLabelText('Project check')).toBeNull()
  })

  it('refuses an address that is not loopback', async () => {
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add remote project' }))
    paste('http://10.0.0.5:47123/?token=t')
    await act(async () => {})
    expect(screen.getByText(/only a loopback address/)).toBeTruthy()
  })

  it('connects a listed one again from a fresh address instead of opening it', async () => {
    const bridge = fakeBridge()
    const id = await bridge.addRemoteProject('http://127.0.0.1:47123/?token=t', 'devbox')
    await bridge.closeProject(id)
    const connect = vi.spyOn(bridge, 'connectRemote')
    await mount(bridge)
    await pick('devbox')

    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
    paste('http://127.0.0.1:47200/?token=u')
    await act(async () => {})
    expect(connect).toHaveBeenCalledWith(id, 'http://127.0.0.1:47200/?token=u')
    expect(screen.getByRole('tab', { name: 'Maestro' })).toBeTruthy()
  })
})

describe('opening in a browser, and WSL projects', () => {
  it('opens an open project in the browser from its details, never with a token in the window', async () => {
    const bridge = fakeBridge()
    const open = vi.spyOn(bridge, 'openInBrowser')
    await mount(bridge)
    await pick('storefront')
    // The page's own header has no such button: the page already shows here.
    expect(screen.queryByRole('button', { name: 'Open in browser' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }))
    await act(async () => {})
    expect(open).toHaveBeenCalledWith('p0000000000000001')
  })

  it('adds a project from a listed distro and its Linux folder', async () => {
    const bridge = fakeBridge()
    const add = vi.spyOn(bridge, 'addWslProject')
    await mount(bridge)
    fireEvent.click(screen.getByRole('button', { name: 'Add WSL project' }))
    await act(async () => {})
    fireEvent.change(screen.getByLabelText('Distro'), { target: { value: 'Debian' } })
    fireEvent.change(screen.getByLabelText('Folder inside the distro'), { target: { value: '/home/dev/shop' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add this folder' }))
    await act(async () => {})
    expect(add).toHaveBeenCalledWith('Debian', '/home/dev/shop')
    expect(screen.getByRole('heading', { name: 'shop' })).toBeTruthy()
  })

  it('warns before closing a WSL project whose runs WSL may stop, and closes only when asked', async () => {
    const bridge = fakeBridge()
    const close = vi.spyOn(bridge, 'closeProject')
    await mount(bridge)
    await details('ledger')
    fireEvent.click(screen.getByRole('button', { name: 'Close project' }))
    await act(async () => {})
    expect(screen.getByText(/1 run is still going/)).toBeTruthy()
    expect(close).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Keep it open' }))
    expect(screen.queryByText(/1 run is still going/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Close project' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Close anyway' }))
    await act(async () => {})
    expect(close).toHaveBeenCalledWith('p0000000000000003')
  })

  it('closes a local project without asking', async () => {
    const bridge = fakeBridge()
    const close = vi.spyOn(bridge, 'closeProject')
    await mount(bridge)
    await details('storefront')
    fireEvent.click(screen.getByRole('button', { name: 'Close project' }))
    await act(async () => {})
    expect(close).toHaveBeenCalledWith('p0000000000000001')
  })
})

describe('one window', () => {
  it("shows an open project's page beside the project list, and switches projects from it", async () => {
    const bridge = fakeBridge()
    const show = vi.spyOn(bridge, 'showProject')
    const hide = vi.spyOn(bridge, 'hidePages')
    await mount(bridge)
    await pick('storefront')

    expect(show).toHaveBeenCalledWith('p0000000000000001')
    expect(screen.getByRole('heading', { name: 'storefront' })).toBeTruthy()
    const sidebar = screen.getByRole('navigation', { name: 'Projects' })
    expect(within(sidebar).getByText('storefront').closest('button')?.getAttribute('aria-current')).toBe('page')

    await pick('ledger')
    expect(show).toHaveBeenCalledWith('p0000000000000003')
    expect(screen.getByRole('heading', { name: 'ledger' })).toBeTruthy()

    // A closed project's details are this webview's own, so the page in front goes.
    await pick('billing-api')
    expect(hide).toHaveBeenCalled()
    expect(screen.getByLabelText('Project check')).toBeTruthy()

    fireEvent.click(within(sidebar).getByText('Settings'))
    await act(async () => {})
    expect(screen.queryByRole('tab', { name: 'Maestro' })).toBeNull()
  })

  it("leaves a project's page for Settings, and Settings stays", async () => {
    const bridge = fakeBridge()
    await mount(bridge)
    await pick('storefront')
    expect(screen.getByRole('tab', { name: 'Maestro' })).toBeTruthy()
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Projects' })).getByText('Settings'))
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Close project' })).toBeNull()
  })

  it('tells Rust where the page goes', async () => {
    const bridge = fakeBridge()
    const insets = vi.spyOn(bridge, 'setPageInsets')
    await mount(bridge)
    await pick('storefront')
    expect(insets).toHaveBeenCalled()
    const [measured] = insets.mock.calls.at(-1)!
    expect(Object.keys(measured).sort()).toEqual(['bottom', 'left', 'right', 'top', 'viewportHeight', 'viewportWidth'])
  })

  it("switches between a project's page and its prototype, and closes the prototype", async () => {
    const bridge = fakeBridge()
    const prototype = vi.spyOn(bridge, 'showPrototype')
    await mount(bridge)
    await pick('storefront')

    fireEvent.click(screen.getByRole('tab', { name: 'Prototype' }))
    await act(async () => {})
    expect(prototype).toHaveBeenCalledWith('p0000000000000001')
    expect(screen.getByRole('tab', { name: 'Prototype' }).getAttribute('aria-selected')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Close the prototype' }))
    await act(async () => {})
    expect(screen.queryByRole('tab', { name: 'Prototype' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Maestro' }).getAttribute('aria-selected')).toBe('true')
  })

  it("switches to a project's review canvas, and closes it", async () => {
    const bridge = fakeBridge()
    const review = vi.spyOn(bridge, 'showReview')
    await mount(bridge)
    await pick('storefront')

    fireEvent.click(screen.getByRole('tab', { name: 'Review' }))
    await act(async () => {})
    expect(review).toHaveBeenCalledWith('p0000000000000001')
    expect(screen.getByRole('tab', { name: 'Review' }).getAttribute('aria-selected')).toBe('true')
    // The prototype is still a tab beside it: the three pages are one project's.
    expect(screen.getByRole('tab', { name: 'Prototype' }).getAttribute('aria-selected')).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'Close the review' }))
    await act(async () => {})
    expect(screen.queryByRole('tab', { name: 'Review' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Maestro' }).getAttribute('aria-selected')).toBe('true')
  })

  it("leaves a closed project's page for its details", async () => {
    const bridge = fakeBridge()
    await mount(bridge)
    await pick('storefront')
    await act(() => bridge.closeProject('p0000000000000001'))
    expect(screen.queryByRole('tab', { name: 'Maestro' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy()
  })
})

describe('the sidebar and notifications', () => {
  it('collapses to a rail with the V that still switches projects, and remembers it', async () => {
    localStorage.clear()
    const bridge = fakeBridge()
    const show = vi.spyOn(bridge, 'showProject')
    await mount(bridge)

    fireEvent.click(screen.getByRole('button', { name: 'Collapse the sidebar' }))
    await act(async () => {})
    const rail = screen.getByRole('navigation', { name: 'Projects' })
    expect(rail.getAttribute('data-sidebar')).toBe('collapsed')
    expect(within(rail).queryByText('AI Maestro')).toBeNull()
    expect(within(rail).getByRole('img', { name: 'Vinta' })).toBeTruthy()
    fireEvent.click(within(rail).getByRole('button', { name: /^storefront/ }))
    await act(async () => {})
    expect(show).toHaveBeenCalledWith('p0000000000000001')

    cleanup()
    await mount(fakeBridge())
    expect(screen.getByRole('navigation', { name: 'Projects' }).getAttribute('data-sidebar')).toBe('collapsed')
    fireEvent.click(screen.getByRole('button', { name: 'Expand the sidebar' }))
    await act(async () => {})
    expect(screen.getByRole('navigation', { name: 'Projects' }).getAttribute('data-sidebar')).toBe('open')
    localStorage.clear()
  })

  it('turns notifications off and on for every project from Settings', async () => {
    const bridge = fakeBridge()
    const set = vi.spyOn(bridge, 'setNotifications')
    await mount(bridge)
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Projects' })).getByText('Settings'))
    await act(async () => {})
    expect(screen.getByText('Notifications are on')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    await act(async () => {})
    expect(set).toHaveBeenLastCalledWith(false)
    expect(screen.getByText('Notifications are off')).toBeTruthy()
    expect((screen.getByLabelText('What a notification says') as HTMLSelectElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Enable notifications' }))
    await act(async () => {})
    expect(set).toHaveBeenLastCalledWith(true)
  })
})

describe('text', () => {
  it('says ids and ages, nothing else', () => {
    expect(itemRef({ key: 'k', kind: 'interview', scope: { authoringId: 's2' }, since: 0, route: '#/', reason: 'interview waiting' })).toBe('session s2')
    expect(age(0, 3 * 60_000)).toBe('3 min')
    expect(age(0, 3 * 3_600_000)).toBe('3 h')
  })
})
