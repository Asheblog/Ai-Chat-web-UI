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
import { mergePersistedAuthState } from '@/store/auth-persistence'
import {
  isTransientAuthRefreshError,
  refreshWebSession,
} from '@/lib/http/auth-refresh'

interface AuthStore extends AuthState {
  login: (username: string, password: string) => Promise<void>
  register: (username: string, password: string) => Promise<RegisterResponse>
  logout: () => Promise<void>
  fetchActor: () => Promise<void>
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
            await loginApi(username, password)
            await get().fetchActor()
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
            const result = await registerApi(username, password)
            if (result.token) {
              await get().fetchActor()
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
          try {
            await logoutApi()
          } catch {}
          useModelPreferenceStore.getState().clear()
          set({
            actor: null,
            user: null,
            quota: null,
            actorState: 'anonymous',
            isLoading: false,
            error: null,
          })
        },

        fetchActor: async () => {
          if (fetchActorInFlight) return fetchActorInFlight
          const hadUserSnapshot = get().actor?.type === 'user' || get().user !== null
          set({ isLoading: true })
          fetchActorInFlight = (async () => {
            try {
              let context = await fetchActorContext()
              if (context.actor.type === 'anonymous' && hadUserSnapshot) {
                const refreshOutcome = await refreshWebSession()
                if (refreshOutcome === 'refreshed') {
                  context = await fetchActorContext()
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
              console.error('Failed to fetch actor:', error)
              const status = error?.response?.status ?? error?.status
              const confirmedUnauthorized =
                !isTransientAuthRefreshError(error) && (status === 401 || status === 403)
              if (confirmedUnauthorized) {
                useModelPreferenceStore.getState().clear()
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
              fetchActorInFlight = null
            }
          })()
          return fetchActorInFlight
        },

        setActorContext: (context: ActorContextDTO | null) => {
          if (!context) {
            useModelPreferenceStore.getState().clear()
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
