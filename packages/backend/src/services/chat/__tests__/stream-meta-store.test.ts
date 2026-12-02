import { MemoryStreamMetaStore } from '../stream-meta-store'

describe('StreamMetaStore', () => {
  test('registers and retrieves stream meta by message id and client id', () => {
    const store = new MemoryStreamMetaStore()
    const meta = store.registerStreamMeta({
      sessionId: 1,
      actorIdentifier: 'user:1',
      clientMessageId: 'c1',
      assistantMessageId: 99,
    })
    expect(meta).toBeTruthy()
    expect(store.findStreamMetaByClientMessageId(1, 'c1')?.assistantMessageId).toBe(99)
    expect(store.findStreamMetaByMessageId(1, 99)?.clientMessageId).toBe('c1')
  })

  test('keeps simultaneous runs with the same client ID isolated between sessions', () => {
    const store = new MemoryStreamMetaStore()
    const first = store.registerStreamMeta({ sessionId: 1, actorIdentifier: 'user:1', clientMessageId: 'same' })
    const second = store.registerStreamMeta({ sessionId: 2, actorIdentifier: 'user:2', clientMessageId: 'same' })

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(store.findStreamMetaByClientMessageId(1, 'same')).toBe(first)
    expect(store.findStreamMetaByClientMessageId(2, 'same')).toBe(second)
    store.cancelAllStreamsForSession(1)
    expect(first?.runController.signal.aborted).toBe(true)
    expect(second?.runController.signal.aborted).toBe(false)
  })

  test('rejects a duplicate active run and ignores late updates and release from its predecessor', () => {
    const store = new MemoryStreamMetaStore()
    const params = { sessionId: 1, actorIdentifier: 'user:1', clientMessageId: 'same', maxActorStreams: 2 }
    const first = store.registerStreamMeta(params)
    expect(first).not.toBeNull()
    expect(store.registerStreamMeta(params)).toBeNull()
    store.cancelAllStreamsForSession(1)
    const next = store.registerStreamMeta(params)
    expect(next).not.toBeNull()
    store.updateStreamMetaController(first, new AbortController())
    store.persistStreamMeta(first)
    store.releaseStreamMeta(first)

    expect(store.getStreamMetaByKey(store.buildAgentStreamKey(1, 'same'))).toBe(next)
    expect(store.registerStreamMeta({ ...params, clientMessageId: 'other' })).not.toBeNull()
    expect(store.registerStreamMeta({ ...params, clientMessageId: 'excess' })).toBeNull()
  })

  test('assigns assistant client id and resolves derived ids', () => {
    const store = new MemoryStreamMetaStore()
    const derived = store.deriveAssistantClientMessageId('client-x')
    expect(derived.endsWith(':assistant')).toBe(true)
    const ensured = store.ensureAssistantClientMessageId(null)
    expect(ensured).toMatch(/assistant:/)
    const resolved = store.resolveAssistantClientIdFromRequest('client-x')
    expect(resolved?.endsWith(':assistant')).toBe(true)
  })

  test('handles pending cancel markers', () => {
    const store = new MemoryStreamMetaStore()
    store.registerPendingCancelMarker({
      sessionId: 2,
      clientMessageId: 'x',
      messageId: 5,
    })
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(2, 5))).toBe(true)
    store.clearPendingCancelMarkers({ sessionId: 2, messageId: 5, clientMessageId: 'x' })
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(2, 5))).toBe(false)
  })

  test('enforces actor concurrency limit', () => {
    const store = new MemoryStreamMetaStore()
    const first = store.registerStreamMeta({
      sessionId: 1,
      actorIdentifier: 'actor-1',
      clientMessageId: 'alpha',
      assistantMessageId: 10,
      maxActorStreams: 1,
    })
    expect(first).toBeTruthy()
    const blocked = store.registerStreamMeta({
      sessionId: 1,
      actorIdentifier: 'actor-1',
      clientMessageId: 'beta',
      assistantMessageId: 11,
      maxActorStreams: 1,
    })
    expect(blocked).toBeNull()
    store.releaseStreamMeta(first)
    const allowed = store.registerStreamMeta({
      sessionId: 1,
      actorIdentifier: 'actor-1',
      clientMessageId: 'gamma',
      assistantMessageId: 12,
      maxActorStreams: 1,
    })
    expect(allowed).toBeTruthy()
  })

  test('accepts stop tools only for a live run on the owning actor', () => {
    const store = new MemoryStreamMetaStore()
    expect(store.requestStopTools(null)).toEqual({ accepted: false, reason: 'no_active_run' })

    const meta = store.registerStreamMeta({
      sessionId: 3,
      actorIdentifier: 'user:3',
      clientMessageId: 'stop-1',
      assistantMessageId: 30,
    })
    expect(meta).toBeTruthy()
    expect(store.shouldStopTools(meta)).toBe(false)

    expect(store.requestStopTools(meta)).toEqual({ accepted: true, reason: 'stop_tools' })
    expect(store.shouldStopTools(meta)).toBe(true)
    expect(store.requestStopTools(meta)).toEqual({ accepted: true, reason: 'already_requested' })
    expect(meta?.cancelled).toBe(false)
  })

  test('stop tools state dies with the run and never leaks into the next run', () => {
    const store = new MemoryStreamMetaStore()
    const first = store.registerStreamMeta({
      sessionId: 4,
      actorIdentifier: 'user:4',
      clientMessageId: 'stop-2',
      assistantMessageId: 40,
    })
    store.requestStopTools(first)
    store.releaseStreamMeta(first)

    expect(store.requestStopTools(first)).toEqual({ accepted: false, reason: 'no_active_run' })

    const next = store.registerStreamMeta({
      sessionId: 4,
      actorIdentifier: 'user:4',
      clientMessageId: 'stop-3',
      assistantMessageId: 41,
    })
    expect(store.shouldStopTools(next)).toBe(false)

    const unrelated = store.registerStreamMeta({
      sessionId: 5,
      actorIdentifier: 'user:5',
      clientMessageId: 'stop-4',
    })
    store.requestStopTools(next)
    expect(store.shouldStopTools(unrelated)).toBe(false)
  })

  test('creates runController on registration and aborts both controllers on cancelStreamMeta', () => {
    const store = new MemoryStreamMetaStore()
    const meta = store.registerStreamMeta({
      sessionId: 6,
      actorIdentifier: 'user:6',
      clientMessageId: 'run-ctrl-1',
      assistantMessageId: 60,
    })
    expect(meta).toBeTruthy()
    expect(meta?.runController).toBeInstanceOf(AbortController)
    expect(meta?.runController.signal.aborted).toBe(false)

    const providerController = new AbortController()
    store.updateStreamMetaController(meta, providerController)

    expect(store.cancelStreamMeta(null)).toBe(false)
    expect(store.cancelStreamMeta(meta)).toBe(true)
    expect(meta?.cancelled).toBe(true)
    expect(providerController.signal.aborted).toBe(true)
    expect(meta?.runController.signal.aborted).toBe(true)
    // Idempotent second call returns false
    expect(store.cancelStreamMeta(meta)).toBe(false)
  })

  test('cancelAllStreamsForSession aborts runController and releaseStreamMeta does not', () => {
    const store = new MemoryStreamMetaStore()
    const normalMeta = store.registerStreamMeta({
      sessionId: 7,
      actorIdentifier: 'user:7',
      clientMessageId: 'normal-1',
      assistantMessageId: 70,
    })
    const providerController = new AbortController()
    store.updateStreamMetaController(normalMeta, providerController)
    store.releaseStreamMeta(normalMeta)
    expect(normalMeta?.controller).toBeNull()
    expect(normalMeta?.runController.signal.aborted).toBe(false)
    expect(providerController.signal.aborted).toBe(false)

    const cancelMeta = store.registerStreamMeta({
      sessionId: 8,
      actorIdentifier: 'user:8',
      clientMessageId: 'cancel-all-1',
      assistantMessageId: 80,
    })
    const cancelledCount = store.cancelAllStreamsForSession(8)
    expect(cancelledCount).toBe(1)
    expect(cancelMeta?.cancelled).toBe(true)
    expect(cancelMeta?.runController.signal.aborted).toBe(true)
  })

  test('expires pending cancel markers after 5m TTL and enforces max entry bound', () => {
    let clock = 1_000
    const store = new MemoryStreamMetaStore({
      pendingCancelTtlMs: 300_000,
      pendingCancelMaxEntries: 3,
      now: () => clock,
    })

    store.registerPendingCancelMarker({ sessionId: 1, messageId: 1 })
    store.registerPendingCancelMarker({ sessionId: 1, messageId: 2 })
    store.registerPendingCancelMarker({ sessionId: 1, messageId: 3 })
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(1, 1))).toBe(true)

    // Adding a 4th key evicts the LRU key (#2 was accessed? No, #1 was accessed above, so #2 is LRU)
    store.registerPendingCancelMarker({ sessionId: 1, messageId: 4 })
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(1, 2))).toBe(false)
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(1, 4))).toBe(true)

    // Advance past 5m TTL -> remaining keys expire
    clock += 300_001
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(1, 1))).toBe(false)
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(1, 3))).toBe(false)
    expect(store.hasPendingStreamCancelKey(store.buildPendingCancelKeyByMessageId(1, 4))).toBe(false)
  })
})
