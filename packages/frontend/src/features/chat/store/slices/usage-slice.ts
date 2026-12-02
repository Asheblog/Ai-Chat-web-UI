import { getSessionsUsage, getUsage } from '@/features/chat/api'
import type { UsageSlice } from '../types'
import type { ChatSliceCreator } from '../types'

export const createUsageSlice: ChatSliceCreator<
  UsageSlice & {
    usageCurrent: import('@/types').UsageStats | null
    usageLastRound: import('@/types').UsageStats | null
    usageTotals: import('@/types').UsageTotals | null
    sessionUsageTotalsMap: Record<number, import('@/types').UsageTotals>
  }
> = (set, _get, runtime) => {
  let fetchSessionsUsageInFlight: Promise<void> | null = null
  let fetchSessionsUsageEpoch = -1

  return {
    usageCurrent: null,
    usageLastRound: null,
    usageTotals: null,
    sessionUsageTotalsMap: {},

    fetchSessionsUsage: async () => {
      const epochAtStart = runtime.getResetEpoch()
      if (fetchSessionsUsageInFlight && fetchSessionsUsageEpoch === epochAtStart) {
        return fetchSessionsUsageInFlight
      }
      fetchSessionsUsageEpoch = epochAtStart
      let task: Promise<void> | null = null
      task = (async () => {
        try {
          const res = await getSessionsUsage()
          if (epochAtStart !== runtime.getResetEpoch()) return
          const arr = res.data as Array<{ sessionId: number; totals: import('@/types').UsageTotals }>
          const map: Record<number, import('@/types').UsageTotals> = {}
          ;(arr || []).forEach((item) => {
            map[item.sessionId] = item.totals
          })
          set({ sessionUsageTotalsMap: map })
        } catch (error) {
          if (process.env.NODE_ENV !== 'production') {
            // eslint-disable-next-line no-console
            console.debug('[fetchSessionsUsage] error', (error as any)?.message || error)
          }
        } finally {
          if (fetchSessionsUsageInFlight === task) {
            fetchSessionsUsageInFlight = null
          }
        }
      })()
      fetchSessionsUsageInFlight = task
      return task
    },

    fetchUsage: async (sessionId: number) => {
      const epochAtStart = runtime.getResetEpoch()
      try {
        const res = await getUsage(sessionId)
        if (epochAtStart !== runtime.getResetEpoch()) return
        const data = res.data || {}
        set({
          usageTotals: data.totals || null,
          usageLastRound: data.last_round || null,
          usageCurrent: data.current || null,
        })
      } catch (error: any) {
        if (process.env.NODE_ENV !== 'production') {
          // eslint-disable-next-line no-console
          console.debug('[fetchUsage] error', error?.message || error)
        }
      }
    },
  }
}
