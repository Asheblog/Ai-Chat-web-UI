import { afterEach, describe, expect, it } from 'vitest'
import {
  handleUnauthorizedRedirect,
  resetUnauthorizedRedirectStateForTests,
  shouldRedirectToLogin,
} from '@/lib/api'

describe('shouldRedirectToLogin', () => {
  afterEach(() => {
    resetUnauthorizedRedirectStateForTests()
    window.localStorage.clear()
  })

  it('stays put on the login/register pages to avoid a reload loop', () => {
    expect(shouldRedirectToLogin('/auth/login')).toBe(false)
    expect(shouldRedirectToLogin('/auth/register')).toBe(false)
  })

  it('redirects every other route to the login page', () => {
    expect(shouldRedirectToLogin('/main')).toBe(true)
    expect(shouldRedirectToLogin('/main/12')).toBe(true)
    expect(shouldRedirectToLogin('/share/abc')).toBe(true)
  })

  it('clears persisted auth-storage when handleUnauthorizedRedirect runs', () => {
    window.localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 1 } } }))
    window.history.pushState({}, '', '/auth/login')
    handleUnauthorizedRedirect()
    expect(window.localStorage.getItem('auth-storage')).toBeNull()
  })
})
