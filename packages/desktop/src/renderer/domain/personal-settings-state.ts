export type PersonalSettingsStatus = "loading" | "ready" | "error";

export type PersonalSettingsState = {
  /** 每次读取尝试递增的作用域；切换服务器或重试后，旧请求的结果会被丢弃。 */
  scope: number;
  status: PersonalSettingsStatus;
  prompt: string;
  contextEnabled: boolean;
  error: string | null;
  feedback: string | null;
  saving: boolean;
};

export type PersonalSettingsAction =
  | { type: "reload"; scope: number }
  | { type: "loaded"; scope: number; prompt: string; contextEnabled: boolean }
  | { type: "failed"; scope: number; message: string }
  | { type: "editPrompt"; value: string }
  | { type: "setContextEnabled"; value: boolean }
  | { type: "saveStarted"; scope: number }
  | { type: "saveSucceeded"; scope: number; message: string }
  | { type: "saveFailed"; scope: number; message: string };

export const initialPersonalSettingsState: PersonalSettingsState = {
  scope: 0,
  status: "loading",
  prompt: "",
  contextEnabled: true,
  error: null,
  feedback: null,
  saving: false,
};

/** 只有远程个人设置读取成功且当前没有保存请求时，才允许提交，避免用默认值覆盖服务端。 */
export function canSubmitPersonalSettings(state: PersonalSettingsState): boolean {
  return state.status === "ready" && !state.saving;
}

export function personalSettingsReducer(
  state: PersonalSettingsState,
  action: PersonalSettingsAction,
): PersonalSettingsState {
  switch (action.type) {
    case "reload":
      return {
        ...state,
        scope: action.scope,
        status: "loading",
        error: null,
        feedback: null,
        saving: false,
      };
    case "loaded":
      if (action.scope !== state.scope) return state;
      return {
        ...state,
        status: "ready",
        prompt: action.prompt,
        contextEnabled: action.contextEnabled,
        error: null,
        feedback: null,
      };
    case "failed":
      if (action.scope !== state.scope) return state;
      return { ...state, status: "error", error: action.message, saving: false };
    case "editPrompt":
      if (state.status !== "ready" || state.saving) return state;
      return { ...state, prompt: action.value, feedback: null };
    case "setContextEnabled":
      if (state.status !== "ready" || state.saving) return state;
      return { ...state, contextEnabled: action.value, feedback: null };
    case "saveStarted":
      if (action.scope !== state.scope || state.status !== "ready" || state.saving) {
        return state;
      }
      return { ...state, saving: true, error: null, feedback: null };
    case "saveSucceeded":
      if (action.scope !== state.scope) return state;
      return { ...state, saving: false, error: null, feedback: action.message };
    case "saveFailed":
      if (action.scope !== state.scope) return state;
      return { ...state, saving: false, error: action.message };
    default:
      return state;
  }
}
