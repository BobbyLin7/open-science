import { describe, expect, it, vi } from 'vitest'
import { createMessageSearch } from './message-search'
import type { PersistedChatSession, SessionSummary } from '../../shared/session-persistence'

const summary = (id: string, overrides = {}): SessionSummary =>
  ({
    id,
    projectId: 'p',
    title: id,
    number: 1,
    revision: 1,
    updatedAt: 10,
    activeMessageCount: 12,
    ...overrides
  }) as SessionSummary
const session = (id: string, overrides = {}): PersistedChatSession =>
  ({
    id,
    projectId: 'p',
    title: id,
    cwd: '/workspace',
    status: 'idle',
    createdAt: 1,
    updatedAt: 10,
    messages: Array.from({ length: 12 }, (_, i) => ({
      id: `${id}-${i}`,
      role: 'user',
      content: `before\nＡＩ [query] ${i}\nafter`,
      status: 'complete',
      createdAt: i,
      updatedAt: i,
      eventIds: []
    })),
    ...overrides
  }) as PersistedChatSession

describe('message body search', () => {
  it.each([false, true])(
    'does not cancel independent callers (explicit identities: %s)',
    async (identified) => {
      let release!: () => void
      const loadOne = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return session('s')
      })
      const search = createMessageSearch({
        list: async () => ({ sessions: [summary('s')] }),
        loadOne
      })
      const first = search({
        projectIds: ['p'],
        query: 'before',
        limit: 10,
        ...(identified ? { clientId: 'window-a' } : {})
      })
      await vi.waitFor(() => expect(loadOne).toHaveBeenCalledOnce())
      loadOne.mockImplementation(async () => session('s'))
      const second = search({
        projectIds: ['p'],
        query: 'after',
        limit: 10,
        ...(identified ? { clientId: 'window-b' } : {})
      })
      release()
      for (const page of await Promise.all([first, second]))
        expect(page).toMatchObject({ totalCount: 12, isComplete: true })
    }
  )

  it('continues after a deleted page anchor without skipping remaining messages', async () => {
    let revision = 1
    const transcript = session('s')
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s', { revision })] }),
      loadOne: async () => transcript
    })
    const request = { projectIds: ['p'], query: 'query', limit: 10 }
    const first = await search(request)
    expect(first.items.map((item) => item.messageId)).toEqual([
      's-11',
      's-10',
      's-9',
      's-8',
      's-7',
      's-6',
      's-5',
      's-4',
      's-3',
      's-2'
    ])
    transcript.messages = transcript.messages.filter((message) => message.id !== 's-2')
    revision++
    const second = await search({ ...request, cursor: first.nextCursor })
    expect(second.items.map((item) => item.messageId)).toEqual(['s-1', 's-0'])
    expect(second.nextCursor).toBeUndefined()
  })

  it('marks bounded search excerpts that need a complete detail read', async () => {
    const content = 'Heading\n' + 'Context\n'.repeat(1200) + 'needle\nFinal paragraph.'
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s')] }),
      loadOne: async () => session('s', { messages: [{ id: 'long', role: 'user', content }] })
    })
    const page = await search({ projectIds: ['p'], query: 'needle', limit: 10 })
    expect(page.items[0]).toMatchObject({ messageId: 'long', contentTruncated: true })
    expect(page.items[0]!.content).toContain('needle')
    expect(page.items[0]!.content.length).toBeLessThan(content.length)
  })

  it('rejects a cursor reused with another query, sort or project scope', async () => {
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s')] }),
      loadOne: async () => session('s')
    })
    const request = { projectIds: ['p'], query: 'query', limit: 10 }
    const first = await search(request)
    for (const changed of [
      { query: 'before' },
      { sort: 'recent' as const },
      { projectIds: ['other'] }
    ]) {
      await expect(search({ ...request, ...changed, cursor: first.nextCursor })).rejects.toThrow(
        /cursor/i
      )
    }
  })

  it('groups matching agent fragments by turn before counting and paging, retaining the best hit target', async () => {
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s')] }),
      loadOne: async () =>
        session('s', {
          messages: [
            { id: 'prompt', role: 'user', content: 'needle question', createdAt: 1 },
            {
              id: 'progress',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'Checking needle sources.',
              createdAt: 2
            },
            {
              id: 'answer',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'Answer heading\nneedle evidence and needle conclusion.',
              createdAt: 3
            },
            {
              id: 'follow-up',
              role: 'agent',
              responseToMessageId: 'another-prompt',
              content: 'Another needle answer.',
              createdAt: 4
            }
          ]
        })
    })
    const request = { projectIds: ['p'], query: 'needle', sort: 'relevance' as const, limit: 2 }
    const first = await search(request)
    expect(first).toMatchObject({
      totalCount: 3,
      nextCursor: expect.any(String),
      items: [
        {
          messageId: 'answer',
          title: 'Answer heading',
          content: 'Answer heading\nneedle evidence and needle conclusion.'
        },
        { messageId: 'follow-up' }
      ]
    })
    expect(await search({ ...request, cursor: first.nextCursor })).toMatchObject({
      totalCount: 3,
      nextCursor: undefined,
      items: [{ messageId: 'prompt', role: 'user' }]
    })
    expect(await search({ ...request, sort: 'recent' })).toMatchObject({
      totalCount: 3,
      items: [{ messageId: 'follow-up' }, { messageId: 'answer' }]
    })
  })

  it('prefers the later equally relevant fragment and applies filters before selecting a turn hit', async () => {
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s')] }),
      loadOne: async () =>
        session('s', {
          messages: [
            {
              id: 'strong',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'needle needle',
              createdAt: 1
            },
            {
              id: 'progress',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'needle progress',
              createdAt: 5
            },
            {
              id: 'final',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'needle final answer',
              createdAt: 5
            }
          ]
        })
    })
    const request = { projectIds: ['p'], query: 'needle', role: 'agent' as const, limit: 10 }
    expect(await search(request)).toMatchObject({ totalCount: 1, items: [{ messageId: 'strong' }] })
    expect(await search({ ...request, updatedAfter: 4 })).toMatchObject({
      totalCount: 1,
      items: [{ messageId: 'final', content: 'needle final answer' }]
    })
    expect(await search({ ...request, query: '' })).toMatchObject({
      totalCount: 1,
      items: [{ messageId: 'final' }]
    })
    expect(await search({ ...request, role: 'user' })).toMatchObject({ totalCount: 0, items: [] })
  })

  it('keeps unlinked messages separate and never groups turns across sessions', async () => {
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s1'), summary('s2')] }),
      loadOne: async ({ sessionId }) =>
        session(sessionId, {
          messages: [
            { id: 'legacy-1', role: 'agent', content: 'needle', createdAt: 1 },
            { id: 'legacy-2', role: 'agent', content: 'needle', createdAt: 2 },
            {
              id: 'progress',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'needle',
              createdAt: 3
            },
            {
              id: 'final',
              role: 'agent',
              responseToMessageId: 'prompt',
              content: 'needle',
              createdAt: 4
            }
          ]
        })
    })
    const result = await search({ projectIds: ['p'], query: 'needle', limit: 10 })
    expect(result.totalCount).toBe(6)
    for (const sessionId of ['s1', 's2']) {
      expect(
        result.items.filter((item) => item.sessionId === sessionId).map((item) => item.messageId)
      ).toEqual(['final', 'legacy-2', 'legacy-1'])
    }
  })

  it('filters senders and dates before pagination and ranks body matches when requested', async () => {
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s')] }),
      loadOne: async () =>
        session('s', {
          messages: [
            { id: 'old', role: 'user', content: 'needle needle needle', createdAt: 1 },
            { id: 'agent', role: 'agent', content: 'needle needle needle', createdAt: 9 },
            {
              id: 'relevant',
              role: 'user',
              content: 'Actual heading\nneedle needle',
              createdAt: 5
            },
            { id: 'recent', role: 'user', content: 'needle', createdAt: 8 }
          ]
        })
    })
    const request = {
      projectIds: ['p'],
      query: 'needle',
      limit: 1,
      updatedAfter: 4,
      role: 'user' as const,
      sort: 'relevance' as const
    }
    const first = await search(request)
    expect(first).toMatchObject({
      totalCount: 2,
      nextCursor: expect.any(String),
      items: [{ messageId: 'relevant', title: 'Actual heading' }]
    })
    expect(await search({ ...request, cursor: first.nextCursor })).toMatchObject({
      items: [{ messageId: 'recent' }],
      nextCursor: undefined
    })
    expect(await search({ ...request, sort: 'recent' })).toMatchObject({
      items: [{ messageId: 'recent' }]
    })
    expect(await search({ ...request, role: 'agent' })).toMatchObject({
      totalCount: 1,
      items: [{ messageId: 'agent' }]
    })
  })
  it('excludes sessions older than updatedAfter before loading and keeps exact boundaries', async () => {
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      if (sessionId === 'stale')
        return session('stale', {
          updatedAt: 99,
          messages: [{ id: 'stale-hit', role: 'user', content: 'needle stale', createdAt: 99 }]
        })
      if (sessionId === 'boundary')
        return session('boundary', {
          updatedAt: 100,
          messages: [
            { id: 'below', role: 'user', content: 'needle below', createdAt: 99 },
            { id: 'exact', role: 'user', content: 'needle exact', createdAt: 100 },
            { id: 'fallback', role: 'user', content: 'needle fallback' }
          ]
        })
      return session('fresh', {
        updatedAt: 150,
        messages: [{ id: 'fresh-hit', role: 'user', content: 'needle fresh', createdAt: 120 }]
      })
    })
    const search = createMessageSearch({
      list: async () => ({
        sessions: [
          summary('stale', { updatedAt: 99 }),
          summary('boundary', { updatedAt: 100 }),
          summary('fresh', { updatedAt: 150 })
        ]
      }),
      loadOne
    })
    const filtered = await search({
      projectIds: ['p'],
      query: 'needle',
      updatedAfter: 100,
      limit: 10
    })
    expect(loadOne.mock.calls.map(([request]) => request.sessionId).sort()).toEqual([
      'boundary',
      'fresh'
    ])
    expect(filtered).toMatchObject({ totalCount: 3, isComplete: true })
    expect(filtered.items.map((item) => item.messageId).sort()).toEqual([
      'exact',
      'fallback',
      'fresh-hit'
    ])
    expect(filtered.items.every((item) => item.createdAt >= 100)).toBe(true)
    const unfiltered = await search({ projectIds: ['p'], query: 'needle', limit: 10 })
    expect(unfiltered.totalCount).toBe(5)
  })
  it('reloads only the session whose streaming revision changed', async () => {
    let revisionA = 1
    let updatedAtA = 10
    let contentA = 'needle first'
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      if (sessionId === 'a')
        return session('a', {
          revision: revisionA,
          updatedAt: updatedAtA,
          messages: [{ id: 'a-msg', role: 'user', content: contentA, createdAt: updatedAtA }]
        })
      return session('b', {
        updatedAt: 20,
        messages: [{ id: 'b-msg', role: 'user', content: 'needle b', createdAt: 20 }]
      })
    })
    const search = createMessageSearch({
      list: async () => ({
        sessions: [
          summary('a', { revision: revisionA, updatedAt: updatedAtA }),
          summary('b', { updatedAt: 20 })
        ]
      }),
      loadOne
    })
    const request = { projectIds: ['p'], query: 'needle', limit: 10 }
    const first = await search(request)
    expect(first.items.map((item) => item.messageId).sort()).toEqual(['a-msg', 'b-msg'])
    expect(loadOne).toHaveBeenCalledTimes(2)
    revisionA = 2
    updatedAtA = 30
    contentA = 'needle updated'
    const second = await search(request)
    expect(loadOne).toHaveBeenCalledTimes(3)
    expect(loadOne.mock.calls.at(-1)![0]).toEqual({ projectId: 'p', sessionId: 'a' })
    expect(second.items.find((item) => item.messageId === 'a-msg')?.content).toBe('needle updated')
    expect(loadOne.mock.calls.filter(([request]) => request.sessionId === 'b')).toHaveLength(1)
    revisionA = 3
    updatedAtA = 40
    contentA = 'no longer matches'
    const third = await search(request)
    expect(third.items.map((item) => item.messageId)).toEqual(['b-msg'])
    expect(third.totalCount).toBe(1)
    expect(loadOne).toHaveBeenCalledTimes(4)
    expect(loadOne.mock.calls.filter(([request]) => request.sessionId === 'b')).toHaveLength(1)
  })
  it('pages after a streaming update without reloading unchanged sessions', async () => {
    let revisionB = 1
    let updatedAtB = 20
    let contentB1 = 'needle b1'
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      if (sessionId === 'a')
        return session('a', {
          updatedAt: 30,
          messages: [
            { id: 'a-1', role: 'user', content: 'needle a1', createdAt: 10 },
            { id: 'a-2', role: 'user', content: 'needle a2', createdAt: 30 }
          ]
        })
      return session('b', {
        revision: revisionB,
        updatedAt: updatedAtB,
        messages: [
          { id: 'b-1', role: 'user', content: contentB1, createdAt: 15 },
          { id: 'b-2', role: 'user', content: 'needle b2', createdAt: 20 }
        ]
      })
    })
    const search = createMessageSearch({
      list: async () => ({
        sessions: [
          summary('a', { updatedAt: 30 }),
          summary('b', { revision: revisionB, updatedAt: updatedAtB })
        ]
      }),
      loadOne
    })
    const request = { projectIds: ['p'], query: 'needle', limit: 2 }
    const first = await search(request)
    expect(first.items.map((item) => item.messageId)).toEqual(['a-2', 'b-2'])
    expect(first.nextCursor).toEqual(expect.any(String))
    expect(loadOne).toHaveBeenCalledTimes(2)
    revisionB = 2
    updatedAtB = 25
    contentB1 = 'needle b1 streamed'
    const second = await search({ ...request, cursor: first.nextCursor })
    expect(second.items).toMatchObject([
      { messageId: 'b-1', content: 'needle b1 streamed' },
      { messageId: 'a-1' }
    ])
    expect(second.nextCursor).toBeUndefined()
    expect(second.totalCount).toBe(4)
    expect(loadOne).toHaveBeenCalledTimes(3)
    expect(loadOne.mock.calls.at(-1)![0]).toEqual({ projectId: 'p', sessionId: 'b' })
    expect(loadOne.mock.calls.filter(([request]) => request.sessionId === 'a')).toHaveLength(1)
  })
  it('starts a fresh scan when an in-flight query is revisited after cancellation', async () => {
    const catalog = { sessions: [summary('s')] }
    let releaseRead!: () => void
    let releaseCatalog!: (value: typeof catalog) => void
    const loadOne = vi.fn(async () => session('s'))
    loadOne.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseRead = resolve
      })
      return session('s')
    })
    const list = vi.fn(async () => catalog)
    const search = createMessageSearch({ list, loadOne })
    const request = { clientId: 'same-window', projectIds: ['p'], query: 'query', limit: 10 }
    const first = search(request)
    await vi.waitFor(() => expect(loadOne).toHaveBeenCalledTimes(1))
    list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCatalog = resolve
        })
    )
    const middle = search({ ...request, query: 'other' })
    const latest = search(request)
    await Promise.resolve()
    releaseRead()
    releaseCatalog(catalog)
    await Promise.all([first, middle])
    expect(await latest).toMatchObject({ totalCount: 12, isComplete: true })
    expect(loadOne).toHaveBeenCalledTimes(2)
  })
  it('preserves incomplete catalog diagnostics and retries the catalog', async () => {
    const loadOne = vi.fn(async () => session('s'))
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s')], diagnostics: { isComplete: false } }),
      loadOne
    })
    const request = { projectIds: ['p'], query: 'query', limit: 10 }
    expect((await search(request)).isComplete).toBe(false)
    await search(request)
    expect(loadOne).toHaveBeenCalledTimes(2)
  })
  it('treats pending catalog hydration as incomplete and refreshes after completion', async () => {
    const loadOne = vi.fn(async () => session('s'))
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [summary('s')],
        diagnostics: { isComplete: true, catalogHydrationPending: true as const }
      })
      .mockResolvedValueOnce({
        sessions: [summary('s')],
        diagnostics: { isComplete: true }
      })
    const search = createMessageSearch({ list, loadOne })
    const request = { projectIds: ['p'], query: 'query', limit: 10 }

    expect((await search(request)).isComplete).toBe(false)
    expect((await search(request)).isComplete).toBe(true)
    expect(loadOne).toHaveBeenCalledTimes(2)
  })
  it('stops superseded scans and bounds concurrent reads across queries', async () => {
    let active = 0
    let maximum = 0
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      active++
      maximum = Math.max(maximum, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return session(sessionId)
    })
    const search = createMessageSearch({
      list: async () => ({ sessions: Array.from({ length: 12 }, (_, i) => summary(String(i))) }),
      loadOne
    })
    const first = search({ clientId: 'same-window', projectIds: ['p'], query: 'old', limit: 10 })
    await new Promise((resolve) => setTimeout(resolve, 1))
    const second = search({ clientId: 'same-window', projectIds: ['p'], query: 'query', limit: 10 })
    await Promise.all([first, second])
    expect(maximum).toBeLessThanOrEqual(4)
    expect(loadOne.mock.calls.length).toBeLessThan(24)
  })
  it('finds literal normalized body matches, pages deterministically and excludes archived/hidden messages', async () => {
    const loadOne = vi.fn(async ({ sessionId }: { sessionId: string }) => session(sessionId))
    const search = createMessageSearch({
      list: async () => ({
        sessions: [
          summary('s'),
          summary('archive', { archivedAt: 1 }),
          summary('other', { projectId: 'other' })
        ]
      }),
      loadOne
    })
    const request = { projectIds: ['p'], query: 'ai [query]', limit: 10 }
    const first = await search(request)
    expect(first.totalCount).toBe(12)
    expect(first.items).toHaveLength(10)
    expect(first.items[0]).toMatchObject({ messageId: 's-11', sessionId: 's', projectId: 'p' })
    const second = await search({ ...request, cursor: first.nextCursor })
    expect(second.items.map((item) => item.messageId)).toEqual(['s-1', 's-0'])
    expect(second.nextCursor).toBeUndefined()
    expect(loadOne).toHaveBeenCalledTimes(1)
  })
  it('invalidates revision caches and reports partial failures without losing healthy results', async () => {
    let revision = 1
    const search = createMessageSearch({
      list: async () => ({ sessions: [summary('s', { revision }), summary('broken')] }),
      loadOne: async ({ sessionId }) => {
        if (sessionId === 'broken') throw new Error('unreadable')
        return session('s', {
          messages: [
            { id: 'hidden', content: 'needle', role: 'user', turnIntent: 'save-as-skill' },
            { id: 'visible', content: revision === 1 ? 'needle' : 'changed', role: 'agent' }
          ]
        })
      }
    })
    expect(await search({ projectIds: ['p'], query: 'needle', limit: 10 })).toMatchObject({
      totalCount: 1,
      isComplete: false,
      items: [{ messageId: 'visible' }]
    })
    revision++
    expect(await search({ projectIds: ['p'], query: 'needle', limit: 10 })).toMatchObject({
      totalCount: 0
    })
    await expect(search({ projectIds: ['p'], query: 'x', limit: -1 })).rejects.toThrow()
  })
})
