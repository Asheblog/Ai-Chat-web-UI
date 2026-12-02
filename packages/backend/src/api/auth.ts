import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  actorMiddleware as defaultActorMiddleware,
  requireUserActor as defaultRequireUserActor,
} from '../middleware/auth';
import type {
  Actor,
  ActorContext,
  ApiResponse,
  AuthClientType,
  AuthResponse,
  AuthSessionsResponse,
  RefreshAuthResponse,
  RegisterResponse,
} from '../types';
import { serializeQuotaSnapshot } from '../services/quota/legacy-utils';
import { AuthServiceError, type AuthService } from '../services/auth/auth-service';
import type { AppConfig } from '../config/app-config';
import {
  AUTH_REFRESH_COOKIE,
  AUTH_TOKEN_COOKIE,
  AuthUtils,
  buildAuthTokenCookieOptions,
  buildRefreshTokenCookieOptions,
} from '../utils/auth';

export interface AuthApiDeps {
  authService: AuthService
  config: AppConfig
  actorMiddleware?: MiddlewareHandler
  requireUserActor?: MiddlewareHandler
}

const clientTypeSchema = z.enum(['web', 'desktop', 'mobile']);

// 注册schema
const registerSchema = z.object({
  username: z.string().min(3).max(20),
  password: z.string().min(8),
  clientType: clientTypeSchema.optional(),
  deviceName: z.string().max(120).optional(),
});

// 登录schema
const loginSchema = z.object({
  username: z.string(),
  password: z.string(),
  clientType: clientTypeSchema.optional(),
  deviceName: z.string().max(120).optional(),
});

const parseHeaderClientType = (raw?: string | null): AuthClientType | undefined => {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'web' || normalized === 'desktop' || normalized === 'mobile') {
    return normalized;
  }
  return undefined;
};

const extractClientIp = (c: Context): string | null => {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  return realIp || null;
};

const resolveClientMeta = (
  c: Context,
  body?: { clientType?: AuthClientType; deviceName?: string },
) => {
  const clientType: AuthClientType =
    body?.clientType ?? parseHeaderClientType(c.req.header('X-Client-Type')) ?? 'web';
  const deviceName =
    body?.deviceName?.trim() || c.req.header('X-Device-Name')?.trim() || null;
  const userAgent = c.req.header('User-Agent')?.trim() || null;
  const ipAddress = extractClientIp(c);
  return { clientType, deviceName, userAgent, ipAddress };
};

const buildAuthErrorPayload = (error: AuthServiceError): ApiResponse => {
  const payload: ApiResponse = {
    success: false,
    ...(error.code ? { code: error.code } : {}),
    error: error.message,
  };
  if (error.details) {
    payload.data = error.details as any;
  }
  return payload;
};

const TERMINAL_REFRESH_COOKIE_CODES = new Set([
  'AUTH_SESSION_REVOKED',
  'AUTH_REFRESH_INVALID',
  'AUTH_REFRESH_EXPIRED',
  'AUTH_ACCOUNT_DISABLED',
  'AUTH_ACCOUNT_PENDING',
]);

export const createAuthApi = (deps: AuthApiDeps) => {
  const router = new Hono();
  const appConfig = deps.config;
  const svc = deps.authService;
  const actorMiddleware = deps.actorMiddleware ?? defaultActorMiddleware;
  const requireUserActor = deps.requireUserActor ?? defaultRequireUserActor;

  router.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
    if (!c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', 'private, no-store');
    }
  });

  // 用户注册
  router.post('/register', zValidator('json', registerSchema), async (c) => {
    try {
      const { username, password, clientType, deviceName } = c.req.valid('json');
      const meta = resolveClientMeta(c, { clientType, deviceName });
      const result = await svc.register({
        username,
        password,
        clientType: meta.clientType,
        deviceName: meta.deviceName,
        userAgent: meta.userAgent,
        ipAddress: meta.ipAddress,
      });

      const resolvedClientType = result.clientType ?? meta.clientType;

      if (result.token && resolvedClientType === 'web') {
        try {
          setCookie(
            c,
            AUTH_TOKEN_COOKIE,
            result.token,
            buildAuthTokenCookieOptions(appConfig.server.cookieSecure),
          );
        } catch {}
        if (result.refreshToken) {
          try {
            setCookie(
              c,
              AUTH_REFRESH_COOKIE,
              result.refreshToken,
              buildRefreshTokenCookieOptions(appConfig.server.cookieSecure),
            );
          } catch {}
        }
      }

      const registerResponse: RegisterResponse = {
        user: {
          id: result.user.id,
          username: result.user.username,
          role: result.user.role,
          status: result.user.status,
          avatarUrl: result.user.avatarUrl ?? null,
        },
        ...(result.token ? { token: result.token } : {}),
        ...(result.accessExpiresAt ? { accessExpiresAt: result.accessExpiresAt } : {}),
        ...(resolvedClientType !== 'web' && result.refreshToken
          ? { refreshToken: result.refreshToken }
          : {}),
        ...(result.refreshExpiresAt ? { refreshExpiresAt: result.refreshExpiresAt } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      };

      return c.json<ApiResponse<RegisterResponse>>({
        success: true,
        data: registerResponse,
        message: result.token
          ? 'Registration successful'
          : 'Registration submitted. Await admin approval.',
      });
    } catch (error) {
      if (error instanceof AuthServiceError) {
        return c.json<ApiResponse>(buildAuthErrorPayload(error), error.statusCode as any);
      }
      console.error('Registration error:', error);
      return c.json<ApiResponse>({ success: false, error: 'Registration failed' }, 500);
    }
  });

  // 用户登录
  router.post('/login', zValidator('json', loginSchema), async (c) => {
    try {
      const { username, password, clientType, deviceName } = c.req.valid('json');
      const meta = resolveClientMeta(c, { clientType, deviceName });
      const result = await svc.login({
        username,
        password,
        request: c.req.raw,
        clientType: meta.clientType,
        deviceName: meta.deviceName,
        userAgent: meta.userAgent,
        ipAddress: meta.ipAddress,
      });

      const resolvedClientType = result.clientType ?? meta.clientType;

      if (resolvedClientType === 'web') {
        try {
          setCookie(
            c,
            AUTH_TOKEN_COOKIE,
            result.token,
            buildAuthTokenCookieOptions(appConfig.server.cookieSecure),
          );
        } catch {}
        if (result.refreshToken) {
          try {
            setCookie(
              c,
              AUTH_REFRESH_COOKIE,
              result.refreshToken,
              buildRefreshTokenCookieOptions(appConfig.server.cookieSecure),
            );
          } catch {}
        }
      }

      const response: AuthResponse = {
        user: {
          id: result.user.id,
          username: result.user.username,
          role: result.user.role,
          status: result.user.status,
          avatarUrl: result.user.avatarUrl ?? null,
        },
        token: result.token,
        ...(result.accessExpiresAt ? { accessExpiresAt: result.accessExpiresAt } : {}),
        ...(resolvedClientType !== 'web' && result.refreshToken
          ? { refreshToken: result.refreshToken }
          : {}),
        ...(result.refreshExpiresAt ? { refreshExpiresAt: result.refreshExpiresAt } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      };

      return c.json<ApiResponse<AuthResponse>>({
        success: true,
        data: response,
        message: 'Login successful',
      });
    } catch (error) {
      if (error instanceof AuthServiceError) {
        return c.json<ApiResponse>(buildAuthErrorPayload(error), error.statusCode as any);
      }
      console.error('Login error:', error);
      return c.json<ApiResponse>({ success: false, error: 'Login failed' }, 500);
    }
  });

  // 刷新登录令牌（支持 Web HttpOnly refresh_token Cookie 或桌面/移动端 JSON body）
  router.post('/refresh', async (c) => {
    let bodyRefreshToken: string | null = null;
    try {
      const parsed = (await c.req.json()) as { refreshToken?: unknown } | null;
      if (parsed && typeof parsed.refreshToken === 'string' && parsed.refreshToken.trim()) {
        bodyRefreshToken = parsed.refreshToken.trim();
      }
    } catch {}

    let cookieRefreshToken: string | null = null;
    try {
      cookieRefreshToken = getCookie(c, AUTH_REFRESH_COOKIE) || null;
    } catch {}

    const rawRefreshToken = bodyRefreshToken || cookieRefreshToken;
    const usedCookie = !bodyRefreshToken && Boolean(cookieRefreshToken);

    if (!rawRefreshToken) {
      return c.json<ApiResponse>(
        {
          success: false,
          code: 'AUTH_REFRESH_INVALID',
          error: 'Refresh token is required',
        },
        401,
      );
    }

    try {
      const result = await svc.refresh({
        rawRefreshToken,
        request: c.req.raw,
      });

      const isWebSession = result.clientType === 'web' || usedCookie;
      if (isWebSession) {
        try {
          setCookie(
            c,
            AUTH_TOKEN_COOKIE,
            result.token,
            buildAuthTokenCookieOptions(appConfig.server.cookieSecure),
          );
        } catch {}
        if (result.refreshToken) {
          try {
            setCookie(
              c,
              AUTH_REFRESH_COOKIE,
              result.refreshToken,
              buildRefreshTokenCookieOptions(appConfig.server.cookieSecure),
            );
          } catch {}
        }
      }

      const response: RefreshAuthResponse = {
        user: {
          id: result.user.id,
          username: result.user.username,
          role: result.user.role,
          status: result.user.status,
          avatarUrl: result.user.avatarUrl ?? null,
          preferredModel: result.user.preferredModel ?? null,
          personalPrompt: result.user.personalPrompt ?? null,
          contextEnabled: result.user.contextEnabled ?? true,
        },
        token: result.token,
        accessExpiresAt: result.accessExpiresAt,
        ...(result.clientType !== 'web' && result.refreshToken
          ? { refreshToken: result.refreshToken }
          : {}),
        refreshExpiresAt: result.refreshExpiresAt,
        sessionId: result.sessionId,
      };

      return c.json<ApiResponse<RefreshAuthResponse>>({
        success: true,
        data: response,
      });
    } catch (error) {
      if (error instanceof AuthServiceError) {
        if (usedCookie && error.code && TERMINAL_REFRESH_COOKIE_CODES.has(error.code)) {
          try {
            deleteCookie(c, AUTH_REFRESH_COOKIE, { path: '/api/auth' });
          } catch {}
          try {
            deleteCookie(c, AUTH_TOKEN_COOKIE, { path: '/' });
          } catch {}
        }
        return c.json<ApiResponse>(buildAuthErrorPayload(error), error.statusCode as any);
      }
      console.error('Token refresh error:', error);
      return c.json<ApiResponse>({ success: false, error: 'Token refresh failed' }, 500);
    }
  });

  router.get('/actor', actorMiddleware, async (c) => {
    const actor = c.get('actor') as Actor | undefined;
    if (!actor) {
      return c.json<ApiResponse>(
        {
          success: false,
          code: 'AUTH_TOKEN_MISSING',
          error: 'Actor unavailable',
        },
        401,
      );
    }

    try {
      const context = await svc.resolveActorContext(actor, c.req.raw);
      const preferredModel =
        actor.type === 'user'
          ? actor.preferredModel ?? context.preferredModel ?? null
          : null;

      return c.json<ApiResponse<ActorContext>>({
        success: true,
        data: {
          actor: context.actor,
          quota: context.quota ? serializeQuotaSnapshot(context.quota) : null,
          user: context.user,
          preferredModel,
          assistantAvatarUrl: context.assistantAvatarUrl,
        },
      });
    } catch (error) {
      console.error('Resolve actor context error:', error);
      return c.json<ApiResponse>(
        {
          success: false,
          error: 'Failed to resolve actor context',
        },
        500,
      );
    }
  });

  // 获取当前用户信息
  router.get('/me', actorMiddleware, requireUserActor, async (c) => {
    const user = c.get('user')!; // requireUserActor 已确保 user 存在

    return c.json<ApiResponse>({
      success: true,
      data: user,
    });
  });

  // 更新用户密码
  router.put(
    '/password',
    actorMiddleware,
    requireUserActor,
    zValidator(
      'json',
      z.object({
        currentPassword: z.string(),
        newPassword: z.string().min(8),
      }),
    ),
    async (c) => {
      try {
        const user = c.get('user')!; // requireUserActor 已确保 user 存在
        const actor = c.get('actor') as Actor | undefined;
        const { currentPassword, newPassword } = c.req.valid('json');
        const result = await svc.updatePassword({
          userId: user.id,
          currentPassword,
          newPassword,
          currentSessionId: actor?.type === 'user' ? actor.sessionId ?? null : null,
        });
        c.set('user', result.user);
        return c.json<ApiResponse<{ user: typeof result.user }>>({
          success: true,
          data: { user: result.user },
          message: 'Password updated successfully',
        });
      } catch (error) {
        if (error instanceof AuthServiceError) {
          return c.json<ApiResponse>(buildAuthErrorPayload(error), error.statusCode as any);
        }
        console.error('Password update error:', error);
        return c.json<ApiResponse>({ success: false, error: 'Password update failed' }, 500);
      }
    },
  );

  // 列出当前用户的活跃登录设备会话
  router.get('/sessions', actorMiddleware, requireUserActor, async (c) => {
    try {
      const actor = c.get('actor') as Actor;
      if (actor.type !== 'user') {
        return c.json<ApiResponse>(
          { success: false, code: 'AUTH_TOKEN_MISSING', error: 'Authentication required' },
          401,
        );
      }
      const sessions = await svc.listSessions(actor.id, actor.sessionId ?? null);
      return c.json<ApiResponse<AuthSessionsResponse>>({
        success: true,
        data: { sessions },
      });
    } catch (error) {
      console.error('List auth sessions error:', error);
      return c.json<ApiResponse>({ success: false, error: 'Failed to list auth sessions' }, 500);
    }
  });

  // 注销除当前设备外的所有其他会话
  router.post('/sessions/revoke-others', actorMiddleware, requireUserActor, async (c) => {
    try {
      const actor = c.get('actor') as Actor;
      if (actor.type !== 'user') {
        return c.json<ApiResponse>(
          { success: false, code: 'AUTH_TOKEN_MISSING', error: 'Authentication required' },
          401,
        );
      }
      const revokedCount = await svc.revokeOtherSessions(actor.id, actor.sessionId ?? null);
      return c.json<ApiResponse<{ revokedCount: number }>>({
        success: true,
        data: { revokedCount },
        message: 'Other sessions revoked',
      });
    } catch (error) {
      console.error('Revoke other auth sessions error:', error);
      return c.json<ApiResponse>(
        { success: false, error: 'Failed to revoke other sessions' },
        500,
      );
    }
  });

  // 注销指定设备会话
  router.delete('/sessions/:id', actorMiddleware, requireUserActor, async (c) => {
    try {
      const actor = c.get('actor') as Actor;
      if (actor.type !== 'user') {
        return c.json<ApiResponse>(
          { success: false, code: 'AUTH_TOKEN_MISSING', error: 'Authentication required' },
          401,
        );
      }
      const sessionId = (c.req.param('id') || '').trim();
      if (!sessionId) {
        return c.json<ApiResponse>({ success: false, error: 'Invalid session ID' }, 400);
      }
      const revoked = await svc.revokeSession(actor.id, sessionId);
      if (!revoked) {
        return c.json<ApiResponse>({ success: false, error: 'Session not found' }, 404);
      }
      return c.json<ApiResponse<{ id: string; revoked: boolean }>>({
        success: true,
        data: { id: sessionId, revoked: true },
        message: 'Session revoked',
      });
    } catch (error) {
      console.error('Revoke auth session error:', error);
      return c.json<ApiResponse>({ success: false, error: 'Failed to revoke session' }, 500);
    }
  });

  // 登出接口（服务端撤销会话并清除双 Cookie）
  router.post('/logout', async (c) => {
    let bodyRefreshToken: string | null = null;
    try {
      const parsed = (await c.req.json()) as { refreshToken?: unknown } | null;
      if (parsed && typeof parsed.refreshToken === 'string' && parsed.refreshToken.trim()) {
        bodyRefreshToken = parsed.refreshToken.trim();
      }
    } catch {}

    let cookieRefreshToken: string | null = null;
    try {
      cookieRefreshToken = getCookie(c, AUTH_REFRESH_COOKIE) || null;
    } catch {}

    let cookieAccessToken: string | null = null;
    try {
      cookieAccessToken = getCookie(c, AUTH_TOKEN_COOKIE) || null;
    } catch {}

    const headerAccessToken = AuthUtils.extractTokenFromHeader(c.req.header('Authorization'));
    const accessToken = headerAccessToken || cookieAccessToken || null;
    const rawRefreshToken = bodyRefreshToken || cookieRefreshToken || null;

    if (typeof svc.logout === 'function') {
      try {
        await svc.logout({ rawRefreshToken, accessToken });
      } catch (error) {
        console.error('Logout session revoke error:', error);
      }
    }

    try {
      deleteCookie(c, AUTH_TOKEN_COOKIE, { path: '/' });
    } catch {}
    try {
      deleteCookie(c, AUTH_REFRESH_COOKIE, { path: '/api/auth' });
    } catch {}
    return c.json<ApiResponse>({ success: true, message: 'Logged out' });
  });

  return router;
};

export default createAuthApi;
