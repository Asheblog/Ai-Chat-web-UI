import { create } from "zustand"
import { persist } from "zustand/middleware"
import { registerAccountResetHandler } from "@/store/account-reset"

interface PythonToolPreferenceState {
  lastSelection: boolean | null
  setLastSelection: (value: boolean) => void
  clear: () => void
}

export const usePythonToolPreferenceStore = create<PythonToolPreferenceState>()(
  persist(
    (set) => ({
      lastSelection: null,
      setLastSelection: (value) => set({ lastSelection: value }),
      clear: () => set({ lastSelection: null }),
    }),
    {
      name: "python-tool-preference",
      version: 1,
    },
  ),
)

registerAccountResetHandler(() => {
  usePythonToolPreferenceStore.getState().clear()
  try {
    usePythonToolPreferenceStore.persist?.clearStorage?.()
  } catch {
    // ignore
  }
})
