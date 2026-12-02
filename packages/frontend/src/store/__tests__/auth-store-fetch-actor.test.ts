import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActorContextDTO, User, UserActorProfile } from '@/types'

const mockAuthApi = vi.hoisted(() => ({
  getActorContext: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  register: vi.fn(),
}))

const mockRefresh = vi.hoisted(() => ({
  refreshWebSession: vi.fn(),
  notifyAuthSessionChanged: vi.fn(),
}))

const actualRefresh = vi.hoisted(() => ({
  notify: null as null | (() => Promise<void>),
}))

vi.mock('@/features/auth/api', () => mockAuthApi)

vi.mock('@/lib/http/auth-refresh', async () => {
  const actual = await vi.importActual<typeof import('@/lib/http/auth-refresh')>(
    '@/lib/http/auth-refresh',
  )
  actualRefresh.notify = actual.notifyAuthSessionChanged
  return {
    ...actual,
    refreshWebSession: mockRefresh.refreshWebSession,
    notifyAuthSessionChanged: mockRefresh.notifyAuthSessionChanged,
  }
})

import { useAuthStore } from '@/store/auth-store'
import { apiHttpClient } from '@/api/http'
import { login as loginEndpoint, register as registerEndpoint } from '@/api/auth'

const hydratedActor: UserActorProfile = {
  type: 'user',
  id: 7,
  username: 'alice',
  role: 'USER',
  status: 'ACTIVE',
  identifier: 'user:7',
}

const hydratedUser: User = {
  id: 7,
  username: 'alice',
  role: 'USER',
  status: 'ACTIVE',
  createdAt: '2026-01-01T00:00:00.000Z',
}

const anonymousContext: ActorContextDTO = {
  actor: { type: 'anonymous', key: 'anon-1', identifier: 'anon:1', expiresAt: null },
  quota: null,
  user: null,
}

const userContext: ActorContextDTO = {
  actor: hydratedActor,
  quota: null,
  user: hydratedUser,
}

const bobActor: UserActorProfile = {
  type: 'user',
  id: 8,
  username: 'bob',
  role: 'USER',
  status: 'ACTIVE',
  identifier: 'user:8',
}

const bobUser: User = {
  id: 8,
  username: 'bob',
  role: 'USER',
  status: 'ACTIVE',
  createdAt: '2026-01-02T00:00:00.000Z',
}

const bobContext: ActorContextDTO = {
  actor: bobActor,
  quota: null,
  user: bobUser,
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useAuthStore.fetchActor transient vs unauthorized handling', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockRefresh.notifyAuthSessionChanged.mockImplementation(() => actualRefresh.notify!())
    useAuthStore.setState({
      actor: hydratedActor,
      user: hydratedUser,
      quota: null,
      actorState: 'loading',
      isLoading: false,
      error: null,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('preserves hydrated user on transient network/5xx errors without downgrading to anonymous', async () => {
    mockAuthApi.getActorContext.mockRejectedValueOnce({
      message: 'Network Error',
      response: { status: 503, data: { error: 'Service unavailable' } },
    })

    await useAuthStore.getState().fetchActor()

    const state = useAuthStore.getState()
    expect(state.user).toEqual(hydratedUser)
    expect(state.actor).toEqual(hydratedActor)
    expect(state.actorState).toBe('authenticated')
    expect(state.isLoading).toBe(false)
    expect(state.error).toBe('Service unavailable')
  })

  it('preserves hydrated user when 401 failed due to transient refresh error', async () => {
    mockAuthApi.getActorContext.mockRejectedValueOnce({
      message: 'Unauthorized',
      response: { status: 401 },
      authRefreshOutcome: 'transient_error',
    })

    await useAuthStore.getState().fetchActor()

    const state = useAuthStore.getState()
    expect(state.user).toEqual(hydratedUser)
    expect(state.actorState).toBe('authenticated')
    expect(state.isLoading).toBe(false)
  })

  it('resets user and transitions to anonymous on unauthorized outcome or explicit terminal codes', async () => {
    mockAuthApi.getActorContext.mockRejectedValueOnce({
      message: 'Unauthorized',
      response: { status: 401 },
      authRefreshOutcome: 'unauthorized',
    })

    await useAuthStore.getState().fetchActor()

    let state = useAuthStore.getState()
    expect(state.user).toBeNull()
    expect(state.actor).toBeNull()
    expect(state.actorState).toBe('anonymous')
    expect(state.isLoading).toBe(false)

    useAuthStore.setState({
      actor: hydratedActor,
      user: hydratedUser,
      actorState: 'authenticated',
    })
    mockAuthApi.getActorContext.mockRejectedValueOnce({
      message: 'Forbidden',
      response: {
        status: 403,
        data: { code: 'AUTH_ACCOUNT_DISABLED', error: 'Account disabled' },
      },
    })

    await useAuthStore.getState().fetchActor()

    state = useAuthStore.getState()
    expect(state.user).toBeNull()
    expect(state.actorState).toBe('anonymous')

    useAuthStore.setState({
      actor: hydratedActor,
      user: hydratedUser,
      actorState: 'authenticated',
    })
    mockAuthApi.getActorContext.mockRejectedValueOnce({
      message: 'Account pending approval',
      response: {
        status: 423,
        data: { code: 'AUTH_ACCOUNT_PENDING', error: 'Account pending approval' },
      },
    })

    await useAuthStore.getState().fetchActor()

    state = useAuthStore.getState()
    expect(state.user).toBeNull()
    expect(state.actorState).toBe('anonymous')
  })

  it('preserves hydrated user for business, no-code and unknown-code 401/403', async () => {
    const cases = [
      {
        message: 'Current password is incorrect',
        response: {
          status: 401,
          data: { code: 'AUTH_PASSWORD_INCORRECT', error: 'Current password is incorrect' },
        },
      },
      {
        message: 'Forbidden',
        response: { status: 403, data: { error: 'Forbidden' } },
      },
      {
        message: 'Unauthorized',
        response: { status: 401, data: { code: 'AUTH_FUTURE_CODE', error: 'Unknown auth code' } },
      },
      {
        message: 'Forbidden',
        response: { status: 403, data: { code: 'AUTH_FUTURE_CODE', error: 'Unknown auth code' } },
      },
    ]

    for (const error of cases) {
      mockAuthApi.getActorContext.mockRejectedValueOnce(error)

      await useAuthStore.getState().fetchActor()

      const state = useAuthStore.getState()
      expect(state.user).toEqual(hydratedUser)
      expect(state.actor).toEqual(hydratedActor)
      expect(state.actorState).toBe('authenticated')
      expect(state.isLoading).toBe(false)
      expect(state.error).toBeTruthy()
    }
  })

  it('silently refreshes when guest-enabled /auth/actor returns anonymous for a previously signed-in user', async () => {
    mockAuthApi.getActorContext
      .mockResolvedValueOnce(anonymousContext)
      .mockResolvedValueOnce(userContext)
    mockRefresh.refreshWebSession.mockResolvedValueOnce('refreshed')

    await useAuthStore.getState().fetchActor()

    const state = useAuthStore.getState()
    expect(mockRefresh.refreshWebSession).toHaveBeenCalledTimes(1)
    expect(mockAuthApi.getActorContext).toHaveBeenCalledTimes(2)
    expect(state.actorState).toBe('authenticated')
    expect(state.user?.username).toBe('alice')
  })

  it('keeps hydrated user when guest-mode silent refresh hits transient_error, and drops on unauthorized', async () => {
    mockAuthApi.getActorContext.mockResolvedValueOnce(anonymousContext)
    mockRefresh.refreshWebSession.mockResolvedValueOnce('transient_error')

    await useAuthStore.getState().fetchActor()
    expect(useAuthStore.getState().actorState).toBe('authenticated')
    expect(useAuthStore.getState().user).toEqual(hydratedUser)

    mockAuthApi.getActorContext.mockResolvedValueOnce(anonymousContext)
    mockRefresh.refreshWebSession.mockResolvedValueOnce('unauthorized')

    await useAuthStore.getState().fetchActor()
    expect(useAuthStore.getState().actorState).toBe('anonymous')
    expect(useAuthStore.getState().user).toBeNull()
  })

  it('does not call refreshWebSession for pure anonymous visitors without a prior user snapshot', async () => {
    useAuthStore.setState({
      actor: null,
      user: null,
      quota: null,
      actorState: 'loading',
      isLoading: false,
      error: null,
    })
    mockAuthApi.getActorContext.mockResolvedValueOnce(anonymousContext)

    await useAuthStore.getState().fetchActor()

    expect(mockRefresh.refreshWebSession).not.toHaveBeenCalled()
    expect(useAuthStore.getState().actorState).toBe('anonymous')
  })

  it('sends X-Client-Type: web on login and register requests', async () => {
    const postSpy = vi.spyOn(apiHttpClient, 'post').mockResolvedValue({
      data: { success: true, data: { user: hydratedUser, token: 'jwt' } },
    } as any)

    await loginEndpoint('alice', 'pass1234')
    await registerEndpoint('alice', 'pass1234')

    expect(postSpy).toHaveBeenNthCalledWith(
      1,
      '/auth/login',
      { username: 'alice', password: 'pass1234' },
      { headers: { 'X-Client-Type': 'web' } },
    )
    expect(postSpy).toHaveBeenNthCalledWith(
      2,
      '/auth/register',
      { username: 'alice', password: 'pass1234' },
      { headers: { 'X-Client-Type': 'web' } },
    )
  })

  it('keeps the newly logged-in account when a pre-login actor probe resolves late', async () => {
    const pendingProbe = createDeferred<ActorContextDTO>()
    mockAuthApi.getActorContext.mockReturnValueOnce(pendingProbe.promise)
    const probe = useAuthStore.getState().fetchActor()

    mockAuthApi.login.mockResolvedValueOnce({ user: bobUser })
    mockAuthApi.getActorContext.mockResolvedValueOnce(bobContext)

    const login = useAuthStore.getState().login('bob', 'pass1234')
    pendingProbe.resolve(anonymousContext)
    await Promise.all([probe, login])

    const state = useAuthStore.getState()
    expect(state.user?.username).toBe('bob')
    expect(state.actorState).toBe('authenticated')
    expect(state.error).toBeNull()
  })

  it('ignores a late actor probe that resolves after logout', async () => {
    const pendingProbe = createDeferred<ActorContextDTO>()
    mockAuthApi.getActorContext.mockReturnValueOnce(pendingProbe.promise)
    const probe = useAuthStore.getState().fetchActor()

    mockAuthApi.logout.mockResolvedValueOnce(undefined)
    await useAuthStore.getState().logout()

    pendingProbe.resolve(userContext)
    await probe

    const state = useAuthStore.getState()
    expect(state.user).toBeNull()
    expect(state.actor).toBeNull()
    expect(state.actorState).toBe('anonymous')
  })

  it('waits for the in-flight refresh barrier before sending the login request', async () => {
    const barrier = createDeferred<void>()
    mockRefresh.notifyAuthSessionChanged.mockImplementationOnce(() =>
      actualRefresh.notify!().then(() => barrier.promise),
    )
    mockAuthApi.login.mockResolvedValueOnce({ user: bobUser })
    mockAuthApi.getActorContext.mockResolvedValueOnce(bobContext)

    const login = useAuthStore.getState().login('bob', 'pass1234')
    await Promise.resolve()
    expect(mockAuthApi.login).not.toHaveBeenCalled()

    barrier.resolve()
    await login

    expect(mockAuthApi.login).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState().user?.username).toBe('bob')
  })

  it('waits for the in-flight refresh barrier before sending the logout request', async () => {
    const barrier = createDeferred<void>()
    mockRefresh.notifyAuthSessionChanged.mockImplementationOnce(() =>
      actualRefresh.notify!().then(() => barrier.promise),
    )
    mockAuthApi.logout.mockResolvedValueOnce(undefined)

    const logout = useAuthStore.getState().logout()
    await Promise.resolve()
    expect(mockAuthApi.logout).not.toHaveBeenCalled()

    barrier.resolve()
    await logout

    expect(mockAuthApi.logout).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState().actorState).toBe('anonymous')
  })
})
