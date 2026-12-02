import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { AuthState, User, ActorContextDTO, RegisterResponse } from '@/types'
import {
  getActorContext as fetchActorContext,
  login as loginApi,
  logout as logoutApi,
  register as registerApi,
} from '@/features/auth/api'
import { useModelPreferenceStore } from '@/store/model-preference-store'
import { runAccountResetHandlers } from '@/store/account-reset'
import { mergePersistedAuthState } from '@/store/auth-persistence'
import {
  classifyAuthFailureCode,
  getAuthSessionGeneration,
  isTransientAuthRefreshError,
  notifyAuthSessionChanged,
  refreshWebSession,
} from '@/lib/http/auth-refresh'

interface AuthStore extends AuthState {
  login: (username: string, password: string) => Promise<void>
  register: (username: string, password: string) => Promise<RegisterResponse>
  logout: () => Promise<void>
  fetchActor: (options?: { force?: boolean }) => Promise<void>
  setActorContext: (context: ActorContextDTO | null) => void
  updateQuota: (quota: ActorContextDTO['quota']) => void
  setError: (error: string | null) => void
  clearError: () => void
}

export const useAuthStore = create<AuthStore>()(
  persist(
    (set, get) => {
      let fetchActorInFlight: Promise<void> | null = null

      return {
        actor: null,
        user: null,
        quota: null,
        actorState: 'loading',
        isLoading: false,
        error: null,

        login: async (username: string, password: string) => {
          set({ isLoading: true, error: null })
          try {
            // 先等旧会话在途刷新结算，再发登录请求，避免迟到的刷新 Set-Cookie 覆盖新会话
            await notifyAuthSessionChanged()
            await loginApi(username, password)
            // 账号可能已切换：强制按新会话重取 actor
            await get().fetchActor({ force: true })
          } catch (error: any) {
            const status = error.response?.data?.data?.status
            const rejectionReason = error.response?.data?.data?.rejectionReason
            let errorMessage = error.response?.data?.error || error.message || '登录失败'
            if (status === 'PENDING') {
              errorMessage = '账户正在等待管理员审批，暂时无法登录'
            } else if (status === 'DISABLED') {
              errorMessage = rejectionReason
                ? `账户已被禁用：${rejectionReason}`
                : '账户已被禁用，请联系管理员'
            }
            set({
              error: errorMessage,
              isLoading: false,
            })
            throw error
          }
        },

        register: async (username: string, password: string) => {
          set({ isLoading: true, error: null })
          try {
            await notifyAuthSessionChanged()
            const result = await registerApi(username, password)
            if (result.token) {
              await get().fetchActor({ force: true })
            } else {
              set({ isLoading: false })
            }
            return result
          } catch (error: any) {
            const errorMessage = error.response?.data?.error || error.message || '注册失败'
            set({
              error: errorMessage,
              isLoading: false,
            })
            throw error
          }
        },

        logout: async () => {
          // 先等旧会话在途刷新结算，再发登出请求，保证清理 Cookie 的响应最后生效
          await notifyAuthSessionChanged()
          const generationAtStart = getAuthSessionGeneration()
          try {
            await logoutApi()
          } catch {}
          if (generationAtStart !== getAuthSessionGeneration()) return
          useModelPreferenceStore.getState().clear()
          runAccountResetHandlers()
          set({
            actor: null,
            user: null,
            quota: null,
            actorState: 'anonymous',
            isLoading: false,
            error: null,
          })
        },

        fetchActor: async (options) => {
          const force = options?.force === true
          if (!force && fetchActorInFlight) return fetchActorInFlight
          const generation = getAuthSessionGeneration()
          const isCurrentSession = () => generation === getAuthSessionGeneration()
          const hadUserSnapshot = get().actor?.type === 'user' || get().user !== null
          set({ isLoading: true })
          let task: Promise<void> | null = null
          task = (async () => {
            try {
              let context = await fetchActorContext()
              if (!isCurrentSession()) return
              if (context.actor.type === 'anonymous' && hadUserSnapshot) {
                const refreshOutcome = await refreshWebSession()
                if (!isCurrentSession()) return
                if (refreshOutcome === 'refreshed') {
                  context = await fetchActorContext()
                  if (!isCurrentSession()) return
                } else if (refreshOutcome === 'transient_error') {
                  set((state) => ({
                    actorState:
                      state.actorState === 'loading'
                        ? (state.actor?.type === 'user' ? 'authenticated' : 'anonymous')
                        : state.actorState,
                    isLoading: false,
                    error: '暂时无法验证登录状态，请稍后重试',
                  }))
                  return
                }
              }
              get().setActorContext(context)
            } catch (error: any) {
              if (!isCurrentSession()) return
              console.error('Failed to fetch actor:', error)
              // 真实终态由 interceptor 标注 unauthorized（含 404/405 旧版回落），
              // 或响应携带已知终态码（含 423 待审批）；业务/网关/无码/未知码 401/403
              // 由 interceptor 原样透出，不能清掉本地登录态。
              const terminalCode =
                classifyAuthFailureCode(error?.response?.data?.code) === 'terminal'
              const confirmedUnauthorized =
                !isTransientAuthRefreshError(error) &&
                (error?.authRefreshOutcome === 'unauthorized' || terminalCode)
              if (confirmedUnauthorized) {
                useModelPreferenceStore.getState().clear()
                runAccountResetHandlers()
                set({
                  actor: null,
                  user: null,
                  quota: null,
                  actorState: 'anonymous',
                  isLoading: false,
                  error: null,
                })
                return
              }
              const errorMessage =
                error?.response?.data?.error ||
                error?.message ||
                '暂时无法验证登录状态，请稍后重试'
              set((state) => ({
                actorState:
                  state.actorState === 'loading'
                    ? (state.actor?.type === 'user' ? 'authenticated' : 'anonymous')
                    : state.actorState,
                isLoading: false,
                error: errorMessage,
              }))
            } finally {
              if (task !== null && fetchActorInFlight === task) {
                fetchActorInFlight = null
              }
            }
          })()
          fetchActorInFlight = task
          return task
        },

        setActorContext: (context: ActorContextDTO | null) => {
          if (!context) {
            useModelPreferenceStore.getState().clear()
            runAccountResetHandlers()
            set({
              actor: null,
              user: null,
              quota: null,
              actorState: 'anonymous',
              isLoading: false,
              error: null,
            })
            return
          }
          const currentState = get()
          const prevUserId =
            currentState.user?.id ??
            (currentState.actor?.type === 'user' ? currentState.actor.id : null)
          const nextUserId =
            context.actor.type === 'user'
              ? (context.user?.id ?? context.actor.id)
              : null
          // 只要账号身份发生变化就重置账号域状态。
          // prevUserId 为 null 的路径（401 整页刷新后首次登录、清理 Cookie 后重登）同样要清扫，
          // 否则上一个账号留在 localStorage/sessionStorage 的账号域键会带进新账号。
          if (prevUserId !== nextUserId) {
            runAccountResetHandlers()
          }
          const actorState = context.actor.type === 'user' ? 'authenticated' : 'anonymous'
          useModelPreferenceStore.getState().hydrateFromServer(context.preferredModel ?? null)
          let user: User | null = null
          if (context.actor.type === 'user') {
            const profile = context.user ?? null
            const createdAtSource = profile?.createdAt ?? null
            const createdAt = createdAtSource ? new Date(createdAtSource).toISOString() : new Date().toISOString()
            const actorAvatar = context.actor.type === 'user' ? context.actor.avatarUrl ?? null : null
            const actorPersonalPrompt = context.actor.personalPrompt ?? null
            const resolvedPersonalPrompt = profile?.personalPrompt ?? actorPersonalPrompt ?? null
            user = {
              id: profile?.id ?? context.actor.id,
              username: profile?.username ?? context.actor.username,
              role: profile?.role ?? context.actor.role,
              status: profile?.status ?? context.actor.status,
              createdAt,
              avatarUrl: profile?.avatarUrl ?? actorAvatar ?? null,
              personalPrompt: resolvedPersonalPrompt,
              contextEnabled:
                profile?.contextEnabled ??
                (context.actor.type === 'user' ? context.actor.contextEnabled ?? true : true),
            }
          }
          set({
            actor: context.actor,
            user,
            quota: context.quota ?? null,
            actorState,
            isLoading: false,
            error: null,
          })
        },

        updateQuota: (quota) => {
          set((state) => ({
            quota: quota ?? null,
            actorState:
              state.actorState === 'loading'
                ? (state.actor?.type === 'user' ? 'authenticated' : 'anonymous')
                : state.actorState,
          }))
        },

        setError: (error: string | null) => {
          set({ error })
        },

        clearError: () => {
          set({ error: null })
        },
      }
    },
    {
      name: 'auth-storage',
      // actorState 不落盘：登录态每次启动都必须由 /auth/actor 重新判定，
      // 否则 Cookie 过期后本地快照会让 UI 假装还登录着。
      partialize: (state) => ({
        actor: state.actor,
        user: state.user,
        quota: state.quota,
      }),
      merge: mergePersistedAuthState,
    }
  )
)
