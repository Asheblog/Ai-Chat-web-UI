import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { AuthClientType, AuthPayload, JWTPayload } from '../types';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback-secret-key';

const DEFAULT_ACCESS_TTL_SECONDS = 60 * 60; // 1h
const MIN_ACCESS_TTL_SECONDS = 60;
const MAX_ACCESS_TTL_SECONDS = 30 * 24 * 60 * 60; // 30d

const DEFAULT_TOKEN_TTL_SECONDS = 24 * 60 * 60; // legacy default 24h
const MIN_TOKEN_TTL_SECONDS = 60;
const MAX_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60; // 365d

const DEFAULT_REFRESH_WEB_TTL_SECONDS = 14 * 24 * 60 * 60; // 14d
const DEFAULT_REFRESH_CLIENT_TTL_SECONDS = 90 * 24 * 60 * 60; // 90d
const MIN_REFRESH_TTL_SECONDS = 300; // 5m
const MAX_REFRESH_TTL_SECONDS = 365 * 24 * 60 * 60; // 365d

const DEFAULT_REFRESH_GRACE_SECONDS = 60;
const MIN_REFRESH_GRACE_SECONDS = 0;
const MAX_REFRESH_GRACE_SECONDS = 300;

/** 旧版登录态有效期（秒）：由 JWT_TTL_SECONDS 覆盖，非法值回落 24h */
export const resolveTokenTtlSeconds = (raw?: string | null): number => {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TOKEN_TTL_SECONDS;
  return Math.min(Math.max(parsed, MIN_TOKEN_TTL_SECONDS), MAX_TOKEN_TTL_SECONDS);
};

/**
 * Access JWT 有效期（秒）：
 * - 优先读 JWT_ACCESS_TTL_SECONDS（默认 3600s = 1h，钳制 [60s, 30d]）
 * - 未设置 JWT_ACCESS_TTL_SECONDS 且显式配置了旧版 JWT_TTL_SECONDS 时，兼容沿用 JWT_TTL_SECONDS（钳制 [60s, 365d]）
 */
export const resolveAccessTokenTtlSeconds = (
  accessRaw?: string | null,
  legacyRaw?: string | null,
): number => {
  const accessTrimmed = String(accessRaw ?? '').trim();
  if (accessTrimmed.length > 0) {
    const parsed = Number.parseInt(accessTrimmed, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_ACCESS_TTL_SECONDS;
    return Math.min(Math.max(parsed, MIN_ACCESS_TTL_SECONDS), MAX_ACCESS_TTL_SECONDS);
  }
  const legacyTrimmed = String(legacyRaw ?? '').trim();
  if (legacyTrimmed.length > 0) {
    const parsed = Number.parseInt(legacyTrimmed, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_ACCESS_TTL_SECONDS;
    return Math.min(Math.max(parsed, MIN_TOKEN_TTL_SECONDS), MAX_TOKEN_TTL_SECONDS);
  }
  return DEFAULT_ACCESS_TTL_SECONDS;
};

export const resolveRefreshWebTtlSeconds = (raw?: string | null): number => {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_REFRESH_WEB_TTL_SECONDS;
  return Math.min(Math.max(parsed, MIN_REFRESH_TTL_SECONDS), MAX_REFRESH_TTL_SECONDS);
};

export const resolveRefreshClientTtlSeconds = (raw?: string | null): number => {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_REFRESH_CLIENT_TTL_SECONDS;
  return Math.min(Math.max(parsed, MIN_REFRESH_TTL_SECONDS), MAX_REFRESH_TTL_SECONDS);
};

export const resolveRefreshGraceSeconds = (raw?: string | null): number => {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return DEFAULT_REFRESH_GRACE_SECONDS;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_REFRESH_GRACE_SECONDS;
  return Math.min(Math.max(parsed, MIN_REFRESH_GRACE_SECONDS), MAX_REFRESH_GRACE_SECONDS);
};

export const AUTH_ACCESS_TTL_SECONDS = resolveAccessTokenTtlSeconds(
  process.env.JWT_ACCESS_TTL_SECONDS,
  process.env.JWT_TTL_SECONDS,
);
/** 向后兼容别名：等同 AUTH_ACCESS_TTL_SECONDS */
export const AUTH_TOKEN_TTL_SECONDS = AUTH_ACCESS_TTL_SECONDS;
/** 剩余寿命不足一半即滑动续期（仅用于无 sid 的旧版 Cookie JWT 兼容） */
export const AUTH_TOKEN_RENEW_REMAINING_SECONDS = Math.floor(AUTH_ACCESS_TTL_SECONDS / 2);

export const AUTH_REFRESH_WEB_TTL_SECONDS = resolveRefreshWebTtlSeconds(
  process.env.AUTH_REFRESH_WEB_TTL_SECONDS,
);
export const AUTH_REFRESH_CLIENT_TTL_SECONDS = resolveRefreshClientTtlSeconds(
  process.env.AUTH_REFRESH_CLIENT_TTL_SECONDS,
);
export const AUTH_REFRESH_GRACE_SECONDS = resolveRefreshGraceSeconds(
  process.env.AUTH_REFRESH_GRACE_SECONDS,
);

export const AUTH_TOKEN_COOKIE = 'token';
export const AUTH_REFRESH_COOKIE = 'refresh_token';

export const resolveRefreshTtlSeconds = (clientType: AuthClientType): number =>
  clientType === 'web' ? AUTH_REFRESH_WEB_TTL_SECONDS : AUTH_REFRESH_CLIENT_TTL_SECONDS;

export interface AuthTokenCookieOptions {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Lax';
  path: string;
  maxAge: number;
}

export const buildAuthTokenCookieOptions = (
  secure: boolean,
  maxAge: number = AUTH_ACCESS_TTL_SECONDS,
): AuthTokenCookieOptions => ({
  httpOnly: true,
  secure,
  sameSite: 'Lax',
  path: '/',
  maxAge,
});

export const buildRefreshTokenCookieOptions = (
  secure: boolean,
  maxAge: number = AUTH_REFRESH_WEB_TTL_SECONDS,
): AuthTokenCookieOptions => ({
  httpOnly: true,
  secure,
  sameSite: 'Lax',
  path: '/api/auth',
  maxAge,
});

/**
 * 是否需要重签令牌（滑动续期判据，保留给无 sid 旧令牌兼容）：
 * - 有 exp：剩余寿命 <= 半个 TTL 就续（调大 TTL 后旧令牌会立刻升级）
 * - 只有 iat：已存活超过半个 TTL 就续
 * - 两者都没有：直接续
 */
export const shouldRenewAuthToken = (
  payload: Pick<JWTPayload, 'iat' | 'exp'> | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  ttlSeconds: number = AUTH_ACCESS_TTL_SECONDS,
): boolean => {
  const renewRemainingSeconds = Math.floor(ttlSeconds / 2);
  const exp = payload?.exp;
  if (typeof exp === 'number' && Number.isFinite(exp)) {
    return exp - nowSeconds <= renewRemainingSeconds;
  }
  const iat = payload?.iat;
  if (typeof iat === 'number' && Number.isFinite(iat)) {
    return nowSeconds - iat >= renewRemainingSeconds;
  }
  return true;
};

export type VerifyTokenResult =
  | { ok: true; payload: JWTPayload }
  | { ok: false; reason: 'expired' | 'invalid' };

export class AuthUtils {
  // 密码哈希
  static async hashPassword(password: string): Promise<string> {
    const saltRounds = 12;
    return bcrypt.hash(password, saltRounds);
  }

  // 验证密码
  static async verifyPassword(password: string, hashedPassword: string): Promise<boolean> {
    return bcrypt.compare(password, hashedPassword);
  }

  // 生成JWT Token
  static generateToken(
    payload: AuthPayload,
    ttlSeconds: number = AUTH_ACCESS_TTL_SECONDS,
  ): string {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const jwtPayload: JWTPayload = {
      userId: payload.userId,
      username: payload.username,
      role: payload.role,
      ...(payload.sid ? { sid: payload.sid } : {}),
      iat: nowSeconds,
      exp: nowSeconds + ttlSeconds,
    };

    return jwt.sign(jwtPayload, JWT_SECRET);
  }

  // 验证JWT Token（区分过期与非法签名/格式）
  static verifyTokenDetailed(token: string): VerifyTokenResult {
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as JWTPayload;
      return { ok: true, payload: decoded };
    } catch (error) {
      if (
        error instanceof jwt.TokenExpiredError ||
        (error as { name?: string } | null)?.name === 'TokenExpiredError'
      ) {
        return { ok: false, reason: 'expired' };
      }
      console.error('JWT verification failed:', error);
      return { ok: false, reason: 'invalid' };
    }
  }

  // 验证JWT Token（向后兼容接口）
  static verifyToken(token: string): JWTPayload | null {
    const result = AuthUtils.verifyTokenDetailed(token);
    return result.ok ? result.payload : null;
  }

  // 验证签名但忽略过期（仅用于登出时安全提取 sid，防止伪造令牌注销他人会话）
  static verifyTokenIgnoringExpiration(token: string): JWTPayload | null {
    try {
      return jwt.verify(token, JWT_SECRET, { ignoreExpiration: true }) as JWTPayload;
    } catch {
      return null;
    }
  }

  // 生成高熵不透明刷新令牌（base64url）
  static generateRefreshToken(): string {
    return randomBytes(48).toString('base64url');
  }

  // 刷新令牌 SHA-256 哈希（数据库仅存哈希，不存明文）
  static hashRefreshToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  // 从Authorization header中提取token
  static extractTokenFromHeader(authHeader?: string): string | null {
    if (!authHeader) return null;

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
      return null;
    }

    return parts[1];
  }

  // 验证用户名格式
  static validateUsername(username: string): boolean {
    // 用户名长度3-20字符，只能包含字母、数字、下划线
    const usernameRegex = /^[a-zA-Z0-9_]{3,20}$/;
    return usernameRegex.test(username);
  }

  // 验证密码强度
  static validatePassword(password: string): boolean {
    // 密码长度至少8字符，包含字母和数字
    return password.length >= 8 && /[a-zA-Z]/.test(password) && /[0-9]/.test(password);
  }

  // 验证URL格式
  static validateUrl(url: string): boolean {
    try {
      new URL(url);
      return true;
    } catch {
      return false;
    }
  }
}
