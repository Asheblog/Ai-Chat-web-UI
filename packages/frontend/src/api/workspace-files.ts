import {
  DEFAULT_API_BASE_URL,
  fetchWithWebAuthRefresh,
  handleUnauthorizedRedirect,
} from '@/api/http'

export const uploadWorkspaceFileRequest = (sessionId: number, file: File): Promise<Response> =>
  fetchWithWebAuthRefresh(
    () => {
      const formData = new FormData()
      formData.append('file', file)
      return fetch(`${DEFAULT_API_BASE_URL}/chat/sessions/${sessionId}/files`, {
        method: 'POST',
        body: formData,
        credentials: 'include',
      })
    },
    {
      baseURL: DEFAULT_API_BASE_URL,
      onUnauthorized: handleUnauthorizedRedirect,
    },
  )

export const deleteWorkspaceFileRequest = (
  sessionId: number,
  workspacePath: string,
): Promise<Response> =>
  fetchWithWebAuthRefresh(
    () =>
      fetch(
        `${DEFAULT_API_BASE_URL}/chat/sessions/${sessionId}/files?path=${encodeURIComponent(workspacePath)}`,
        {
          method: 'DELETE',
          credentials: 'include',
        },
      ),
    {
      baseURL: DEFAULT_API_BASE_URL,
      onUnauthorized: handleUnauthorizedRedirect,
    },
  )
