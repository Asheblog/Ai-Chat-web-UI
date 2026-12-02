import type { AuthErrorCode } from '../../types'

export class AuthServiceError extends Error {
  statusCode: number
  details?: unknown
  code?: AuthErrorCode

  constructor(message: string, statusCode = 400, details?: unknown, code?: AuthErrorCode) {
    super(message)
    this.name = 'AuthServiceError'
    this.statusCode = statusCode
    this.details = details
    this.code = code
  }
}
