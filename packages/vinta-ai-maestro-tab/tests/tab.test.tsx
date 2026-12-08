import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PrototypeLabApi } from 'vinta-prototype-lab'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type MaestroClient, MaestroRefused } from '../src/client.ts'
import { maestroTabs } from '../src/index.ts'
import { ConnectedTab } from '../src/MaestroTab.tsx'
import type { ChatEntry, MessageRequest, PrototypeView } from '../src/protocol.ts'
import { fakeApi } from './fake-api.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const config = { url: 'http://127.0.0.1:4317', session: 'proto-20261130-abcdef', token: 'scoped' }

const agent = (id: string, text: string): ChatEntry => ({
  id,
  from: 'agent',
  text,
  references: [],
  problems: [],
  at: '2026-11-30T00:00:00.000Z',
})

const baseView: PrototypeView = {
  session: config.session,
  status: 'awaiting_feedback',
  prototype: 'prototypes/order-tags',
  slug: 'order-tags',
  approved_at: null,
  server: { url: 'http://127.0.0.1:6007', entry: 'http://127.0.0.1:6007/#/p/order-tags' },
  chat: [
    agent(
      'm-1',
      'Built it. Open [the filter](prototype:?screen=list&component=tag-filter) or [the old one](prototype:?screen=gone).',
    ),
  ],
  queued: 0,
}

/** A client double: `push` delivers a new view as the stream would. */
function double(initial: PrototypeView = baseView) {
  let listener: ((view: PrototypeView) => void) | null = null
  let fail: ((error: unknown) => void) | null = null
  const sent: MessageRequest[] = []
  const client: MaestroClient = {
    view: async () => initial,
    send: vi.fn(async (message: MessageRequest) => {
      sent.push(message)
      return {
        id: `m-${sent.length + 1}`,
        from: 'person' as const,
        text: message.text,
        references: message.references,
        problems: message.problems,
        at: '2026-11-30T00:00:01.000Z',
      }
    }),
    approve: vi.fn(async () => {}),
    follow: (onView, onError) => {
      listener = onView
      fail = onError
      onView(initial)
      return () => {
        listener = null
      }
    },
  }
  return {
    client,
    sent,
    push: (view: PrototypeView) => act(() => listener?.(view)),
    fail: (error: unknown) => act(() => fail?.(error)),
  }
}

const mount = (api: PrototypeLabApi, client: MaestroClient) =>
  render(<ConnectedTab api={api} config={config} client={client} />)

/** The tab inside a scrolling panel, as prototype-lab mounts it, 1000px of content in 300. */
function mountInPanel(client: MaestroClient) {
  const panel = document.createElement('div')
  panel.style.overflowY = 'auto'
  Object.defineProperty(panel, 'scrollHeight', { configurable: true, get: () => 1000 })
  Object.defineProperty(panel, 'clientHeight', { configurable: true, get: () => 300 })
  let top = 0
  const moves: number[] = []
  Object.defineProperty(panel, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value
      moves.push(value)
    },
  })
  document.body.append(panel)
  const rendered = render(<ConnectedTab api={fakeApi()} config={config} client={client} />, {
    container: panel,
  })
  return {
    ...rendered,
    moves,
    /** The person scrolls the panel themself. */
    scrollTo: (value: number) => {
      top = value
      moves.length = 0
      fireEvent.scroll(panel)
    },
  }
}

describe('the Maestro tab (§22.4)', () => {
  it('says it was opened outside maestro when the server carries no session', () => {
    const [outside] = maestroTabs({})
    if (outside === undefined) throw new Error('no tab')
    const Outside = outside.component
    const { container } = render(<Outside api={fakeApi()} />)
    expect(container.querySelector('[data-maestro="outside"]')).not.toBeNull()
    expect(outside).toMatchObject({ id: 'maestro', label: 'Maestro' })
  })

  it('shows the conversation, and its prototype: links drive the viewer', () => {
    const api = fakeApi()
    const { container } = mount(api, double().client)
    expect(container.querySelector('[data-field="status"]')?.textContent).toContain(
      'Waiting for you',
    )

    const good = screen.getByText('the filter')
    expect(good.hasAttribute('data-missing')).toBe(false)
    fireEvent.click(good)
    expect(api.pickComponent).toHaveBeenCalledWith('tag-filter')

    const gone = screen.getByText('the old one')
    expect(gone.getAttribute('data-missing')).toBe('')
    expect(gone.getAttribute('title')).toBe('Not in the prototype: no screen "gone"')
    fireEvent.click(gone)
    expect(api.showToast).toHaveBeenCalledWith('Not in the prototype: no screen "gone"')
  })

  it('sends a message with what is on stage, minus what was left out, plus what was added', async () => {
    const api = fakeApi({
      component: 'tag-filter',
      viewport: 'mobile',
      deviceFrame: { width: 390, height: 844 },
    })
    api.prototype.issues.push('A note points at "lst".')
    const d = double()
    const { container } = mount(api, d.client)

    const chips = () =>
      [...container.querySelectorAll('[data-field="references"] .mpl-chip-label')].map(
        (chip) => chip.textContent,
      )
    expect(chips()).toEqual(['Orders', '#tag-filter', 'mobile 390×844'])
    fireEvent.click(screen.getByLabelText('Leave out mobile 390×844'))
    expect(chips()).toEqual(['Orders', '#tag-filter'])

    // Add pins the stage; the pinned references stay when the stage moves on.
    fireEvent.click(container.querySelector('[data-action="add-reference"]') as Element)
    expect(container.querySelectorAll('[data-field="references"] [data-stage]')).toHaveLength(0)

    fireEvent.change(screen.getByLabelText('Message to the agent'), {
      target: { value: 'Move the filter above the list' },
    })
    fireEvent.click(container.querySelector('[data-action="send"]') as Element)
    await waitFor(() => expect(d.sent).toHaveLength(1))
    expect(d.sent[0]).toMatchObject({
      text: 'Move the filter above the list',
      references: [
        { type: 'screen', screen: 'list' },
        {
          type: 'component',
          selector: 'tag-filter',
          source: 'prototypes/order-tags/screens/10-list.tsx:12',
        },
      ],
      problems: ['A note points at "lst".'],
    })
    await waitFor(() =>
      expect(container.querySelector('[data-from="person"]')?.textContent).toContain(
        'Move the filter',
      ),
    )
    expect((screen.getByLabelText('Message to the agent') as HTMLTextAreaElement).value).toBe('')
  })

  it('points at a screen with @, adding it as a reference', async () => {
    const api = fakeApi()
    const d = double()
    const { container } = mount(api, d.client)
    const box = screen.getByLabelText('Message to the agent') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Compare with @rev', selectionStart: 17 } })
    const options = container.querySelectorAll('[data-field="mentions"] [role="option"]')
    expect([...options].map((option) => option.textContent)).toEqual(['screenReview'])
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box.value).toBe('Compare with @review ')
    const pinned = [
      ...container.querySelectorAll('[data-field="references"] .mpl-chip:not([data-stage])'),
    ]
    expect(pinned.map((chip) => chip.querySelector('.mpl-chip-label')?.textContent)).toEqual([
      'Review',
    ])
  })

  it('leaves exactly one space after a picked mention, whatever is typed next', async () => {
    const api = fakeApi()
    const { container } = mount(api, double().client)
    const box = screen.getByLabelText('Message to the agent') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@rev', selectionStart: 4 } })
    expect(container.querySelectorAll('[data-field="mentions"] [role="option"]')).toHaveLength(1)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box.value).toBe('@review ')

    // The space the person types out of habit is the one already there.
    fireEvent.change(box, { target: { value: '@review  ', selectionStart: 9 } })
    expect(box.value).toBe('@review ')
    fireEvent.change(box, { target: { value: '@review w', selectionStart: 9 } })
    expect(box.value).toBe('@review w')
    // Only the first keystroke: a second space after that is the person's.
    fireEvent.change(box, { target: { value: '@review w ', selectionStart: 10 } })
    expect(box.value).toBe('@review w ')
  })

  it('drops the leading space of text pasted straight after a picked mention', () => {
    const api = fakeApi()
    mount(api, double().client)
    const box = screen.getByLabelText('Message to the agent') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '@rev', selectionStart: 4 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.change(box, { target: { value: '@review  wraps', selectionStart: 14 } })
    expect(box.value).toBe('@review wraps')
  })

  it('reuses the space that already follows a mention picked mid-sentence', () => {
    const api = fakeApi()
    mount(api, double().client)
    const box = screen.getByLabelText('Message to the agent') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'See @rev wraps', selectionStart: 8 } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box.value).toBe('See @review wraps')
  })

  it('renders a prototype: link inside bold as a link', async () => {
    const api = fakeApi()
    const reply =
      '**[Delete button](prototype:?screen=list&component=delete-todo&viewport=mobile):** now asks before it deletes.'
    const { container } = mount(api, double({ ...baseView, chat: [agent('m-1', reply)] }).client)
    const link = await waitFor(() => {
      const found = container.querySelector('[data-from="agent"] a')
      if (found === null) throw new Error('no link yet')
      return found as HTMLAnchorElement
    })
    expect(link.textContent).toBe('Delete button')
    expect(link.getAttribute('href')).toBe('prototype:?screen=list&component=delete-todo&viewport=mobile')
    const text = container.querySelector('[data-from="agent"]')?.textContent ?? ''
    expect(text).not.toContain('**')
    expect(text).not.toContain('](prototype:')
    expect(container.querySelector('[data-from="agent"] strong')?.textContent).toBe(':')

    fireEvent.click(link)
    expect(api.pickComponent).toHaveBeenCalledWith('delete-todo')
    expect(api.setViewport).toHaveBeenCalledWith('mobile')
  })

  it('renders bold inside a link’s text instead of its asterisks', async () => {
    const api = fakeApi()
    // The shape an agent wrote in the e2e run, aimed at what the fake prototype has.
    const reply = 'Added [**New list**](prototype:?screen=list&component=tag-filter) to the sidebar.'
    const { container } = mount(api, double({ ...baseView, chat: [agent('m-1', reply)] }).client)
    const link = await waitFor(() => {
      const found = container.querySelector('[data-from="agent"] a')
      if (found === null) throw new Error('no link yet')
      return found as HTMLAnchorElement
    })
    await waitFor(() => expect(link.querySelector('strong')?.textContent).toBe('New list'))
    expect(link.textContent).toBe('New list')
    expect(container.querySelector('[data-from="agent"]')?.textContent ?? '').not.toContain('*')

    fireEvent.click(link.querySelector('strong') as HTMLElement)
    expect(api.pickComponent).toHaveBeenCalledWith('tag-filter')
  })

  it('keeps the viewer’s single-key shortcuts out of the box', () => {
    const api = fakeApi()
    const onKey = vi.fn()
    document.addEventListener('keydown', onKey)
    mount(api, double().client)
    fireEvent.keyDown(screen.getByLabelText('Message to the agent'), { key: 'c' })
    expect(onKey).not.toHaveBeenCalled()
    document.removeEventListener('keydown', onKey)
  })

  it('approves after a confirmation, and closes once approved', async () => {
    const d = double()
    const { container } = mount(fakeApi(), d.client)
    fireEvent.click(container.querySelector('[data-action="approve"]') as Element)
    expect(d.client.approve).not.toHaveBeenCalled()
    fireEvent.click(container.querySelector('[data-action="confirm-approve"]') as Element)
    await waitFor(() => expect(d.client.approve).toHaveBeenCalledTimes(1))

    d.push({ ...baseView, approved_at: '2026-11-30T00:00:02.000Z', status: 'working' })
    expect(container.querySelector('[data-field="status"]')?.textContent).toContain(
      'Approved. The agent is closing the session',
    )
    expect(container.querySelector('[data-field="composer"]')).toBeNull()
    d.push({ ...baseView, approved_at: '2026-11-30T00:00:02.000Z', status: 'done' })
    expect(container.querySelector('[data-action="approve"]')).toBeNull()
  })

  it('shows the turn that is running: what the agent said and did, and that it is at it', () => {
    const d = double()
    const { container } = mount(fakeApi(), d.client)
    const working = () => container.querySelector('[data-field="working"]')
    expect(working()).toBeNull()

    const tool = (id: string, verb: string, target: string | null) =>
      ({ type: 'tool', id, verb, target }) as const
    d.push({
      ...baseView,
      status: 'working',
      activity: [
        { type: 'text', id: 's-1', text: 'Looking at [the list](prototype:?screen=list).' },
        tool('s-2', 'Read', 'prototypes/order-tags/screens/10-list.tsx'),
        tool('s-3', 'Grep', 'tag-filter'),
        tool('s-4', 'Edit', 'prototypes/order-tags/screens/10-list.tsx'),
        tool('s-5', 'Shell', 'npx prototype-lab build'),
        { type: 'text', id: 's-6', text: 'Moved it **up**.' },
      ],
    })
    expect(working()?.querySelector('[role="status"]')?.textContent).toBe('Working…')
    expect(working()?.textContent).toContain('Moved it up.')
    // A reply in progress is a reply: its links already drive the viewer.
    expect(screen.getByText('the list').getAttribute('title')).toBe('Show it')
    // A long run of tool calls shows its latest, and counts the rest.
    expect(
      [...container.querySelectorAll('[data-field="steps"] .mpl-step')].map((step) => step.textContent),
    ).toEqual([
      '1 earlier step',
      'Greptag-filter',
      'Editprototypes/order-tags/screens/10-list.tsx',
      'Shellnpx prototype-lab build',
    ])

    // The turn ends: its steps give way to the reply the conversation keeps.
    d.push({ ...baseView, chat: [...baseView.chat, agent('m-2', 'Moved it **up**.')] })
    expect(working()).toBeNull()
    expect(container.querySelectorAll('[data-from="agent"]')).toHaveLength(2)
  })

  it('says the agent is working from the moment a message is sent', async () => {
    const d = double()
    const { container } = mount(fakeApi(), d.client)
    fireEvent.change(screen.getByLabelText('Message to the agent'), {
      target: { value: 'Move the filter up' },
    })
    fireEvent.click(container.querySelector('[data-action="send"]') as Element)
    // Before the stream reports the turn, and from a maestro that reports no steps.
    await waitFor(() => expect(container.querySelector('[data-field="working"]')).not.toBeNull())
    expect(container.querySelector('[data-field="status"]')?.textContent).toContain(
      'The agent is working',
    )
    // Its turn is starting: it is not queued behind anything.
    expect(container.querySelector('[data-field="queued"]')).toBeNull()
    const entries = [...container.querySelectorAll('.mpl-entry')].map((entry) =>
      entry.getAttribute('data-from'),
    )
    expect(entries).toEqual(['agent', 'person', 'agent'])
  })

  it('does not say working for a message that waits on a Retry', () => {
    const d = double({ ...baseView, status: 'interrupted', queued: 1 })
    const { container } = mount(fakeApi(), d.client)
    expect(container.querySelector('[data-field="working"]')).toBeNull()
  })

  it('opens at the latest message and follows new ones, unless the person scrolled up', async () => {
    const d = double()
    const panel = mountInPanel(d.client)
    // On load: the panel's own end, which the composer does not cover.
    expect(panel.moves.at(-1)).toBe(1000)

    panel.scrollTo(700)
    d.push({ ...baseView, chat: [...baseView.chat, agent('m-2', 'More.')] })
    expect(panel.moves.at(-1)).toBe(1000)

    // Scrolled up to read: a reply in progress and a new message leave them there.
    panel.scrollTo(200)
    d.push({
      ...baseView,
      status: 'working',
      activity: [{ type: 'text', id: 's-1', text: 'On it.' }],
    })
    d.push({ ...baseView, chat: [...baseView.chat, agent('m-3', 'Done.')] })
    expect(panel.moves).toEqual([])

    // Sending is asking to see the answer.
    fireEvent.change(screen.getByLabelText('Message to the agent'), {
      target: { value: 'And the empty state?' },
    })
    fireEvent.click(panel.container.querySelector('[data-action="send"]') as Element)
    await waitFor(() => expect(panel.moves.at(-1)).toBe(1000))
  })

  it('names the package to update on a protocol mismatch', () => {
    const d = double()
    const { container } = mount(fakeApi(), d.client)
    d.fail(new MaestroRefused('protocol_mismatch', 409))
    expect(container.querySelector('[data-maestro="mismatch"]')?.textContent).toContain(
      'vinta-ai-maestro',
    )
  })

  it('shows queued messages and a stalled session', () => {
    const d = double({ ...baseView, status: 'stalled', queued: 2 })
    const { container } = mount(fakeApi(), d.client)
    expect(container.querySelector('[data-field="status"]')?.textContent).toContain(
      'Stalled. Retry it from the session in maestro',
    )
    expect(container.querySelector('[data-field="queued"]')?.textContent).toContain(
      '2 messages queued',
    )
  })
})
