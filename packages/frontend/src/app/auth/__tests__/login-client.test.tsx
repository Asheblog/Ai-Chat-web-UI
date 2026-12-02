import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { LoginPageClient } from '@/app/auth/login/login-client'

const mockRouterReplace = vi.fn()
const mockLogin = vi.fn()
const mockClearError = vi.fn()
const mockBootstrapBrandText = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/store/auth-store', () => ({
  useAuthStore: () => ({
    login: mockLogin,
    user: null,
    error: null,
    clearError: mockClearError,
  }),
}))

vi.mock('@/store/settings-store', () => ({
  useSettingsStore: (selector: any) =>
    selector({
      bootstrapBrandText: mockBootstrapBrandText,
      publicBrandText: 'AIChat',
      systemSettings: null,
    }),
}))

describe('LoginPageClient credential safety', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it('removes legacy auth_saved on mount and never populates plaintext password', () => {
    window.localStorage.setItem(
      'auth_saved',
      JSON.stringify({ username: 'legacy-user', password: 'plaintext-secret' }),
    )
    window.localStorage.setItem(
      'auth_pref',
      JSON.stringify({ rememberLogin: true, savePassword: true }),
    )

    render(<LoginPageClient />)

    expect(window.localStorage.getItem('auth_saved')).toBeNull()
    const usernameInput = screen.getByLabelText('用户名') as HTMLInputElement
    const passwordInput = screen.getByLabelText('密码') as HTMLInputElement
    expect(usernameInput.value).toBe('')
    expect(passwordInput.value).toBe('')
    expect(usernameInput.getAttribute('autocomplete')).toBe('username')
    expect(passwordInput.getAttribute('autocomplete')).toBe('current-password')
    expect(screen.queryByLabelText('保存密码')).toBeNull()
  })

  it('stores username when rememberLogin is checked without storing plaintext password', async () => {
    mockLogin.mockResolvedValue(undefined)
    render(<LoginPageClient />)

    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'alice' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'secret-pass' } })
    fireEvent.click(screen.getByRole('button', { name: /登录/ }))

    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('alice', 'secret-pass')
    })

    expect(window.localStorage.getItem('auth_saved')).toBeNull()
    expect(window.localStorage.getItem('auth_username')).toBe('alice')
    expect(JSON.stringify(window.localStorage)).not.toContain('secret-pass')
    expect(JSON.stringify(window.sessionStorage)).not.toContain('secret-pass')
  })

  it('clears auth_username when rememberLogin is unchecked', async () => {
    mockLogin.mockResolvedValue(undefined)
    window.localStorage.setItem('auth_username', 'old-user')
    render(<LoginPageClient />)

    fireEvent.click(screen.getByLabelText('记住用户名'))
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'bob-pass' } })
    fireEvent.click(screen.getByRole('button', { name: /登录/ }))

    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('bob', 'bob-pass')
    })

    expect(window.localStorage.getItem('auth_username')).toBeNull()
    expect(window.localStorage.getItem('auth_saved')).toBeNull()
  })
})
