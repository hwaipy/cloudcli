/**
 * The client's half of the JWT session: parsing, expiry, storage and the two
 * events the auth context listens to.
 *
 * Extracted from api.ts, which is meant to be the endpoint map plus its request
 * helpers. This is the security-sensitive part and it is what WebSocketContext,
 * AuthContext, the shell socket and the file-tree uploader actually import.
 */

import { getHubBackendId, getHubStorageKey, isHubRuntime } from '@/shared/utils';

export const AUTH_TOKEN_REFRESHED_EVENT = 'auth-token-refreshed';
export const AUTH_SESSION_EXPIRED_EVENT = 'auth-session-expired';

/** Hub login is global to the Hub account; direct installs retain the legacy backend-scoped credential behavior. */
export const getAuthTokenStorageKey = (backendId?: string | null): string =>
  isHubRuntime() ? 'auth-token:hub' : getHubStorageKey('auth-token', backendId ?? undefined);

// Only accept a refreshed token that has this app's issued JWT shape
// (three base64url segments). An attacker-injected/malformed header value
// must never overwrite the stored auth token.
export const isValidRefreshedToken = (token: unknown): token is string =>
  typeof token === 'string' &&
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

type TokenClaims = {
  issuedAt: number;
  expiresAt: number | null;
  isHubSession: boolean;
};

const readTokenClaims = (token: unknown): TokenClaims | null => {
  if (!isValidRefreshedToken(token)) {
    return null;
  }

  try {
    const encodedPayload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = encodedPayload.padEnd(
      encodedPayload.length + ((4 - (encodedPayload.length % 4)) % 4),
      '=',
    );
    const payload = JSON.parse(atob(paddedPayload)) as {
      iat?: unknown;
      exp?: unknown;
      iss?: unknown;
      hubUserId?: unknown;
    };

    if (
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      (payload.exp !== undefined && (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)))
    ) {
      return null;
    }

    return {
      issuedAt: payload.iat * 1000,
      expiresAt: typeof payload.exp === 'number' ? payload.exp * 1000 : null,
      isHubSession: payload.iss === 'cloudcli-hub' && typeof payload.hubUserId === 'string' && Boolean(payload.hubUserId),
    };
  } catch {
    return null;
  }
};

// Tolerance for client/server clock skew. The server's own jwt.verify is the
// real authority; this check only decides whether the client should discard a
// token locally. Without an allowance, a browser clock running slightly ahead
// reads a still-server-valid token as expired and drops the session.
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

export const isAuthTokenExpired = (token: unknown): boolean => {
  const claims = readTokenClaims(token);
  return claims?.expiresAt != null ? Date.now() >= claims.expiresAt + TOKEN_EXPIRY_SKEW_MS : false;
};

export const getAuthTokenRefreshDelay = (token: unknown): number | null => {
  const claims = readTokenClaims(token);
  if (!claims || claims.expiresAt === null) {
    return null;
  }

  const refreshAt = claims.issuedAt + ((claims.expiresAt - claims.issuedAt) / 2);
  return Math.max(0, refreshAt - Date.now());
};

export const expireAuthSession = (): void => {
  localStorage.removeItem(getAuthTokenStorageKey());
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(AUTH_SESSION_EXPIRED_EVENT));
  }
};

export const getStoredAuthToken = (backendId?: string | null): string | null => {
  const token = localStorage.getItem(getAuthTokenStorageKey(backendId));
  if (token && isAuthTokenExpired(token)) {
    if (isHubRuntime() || backendId === undefined || backendId === getHubBackendId()) {
      expireAuthSession();
    } else {
      localStorage.removeItem(getAuthTokenStorageKey(backendId));
    }
    return null;
  }
  return token;
};

export const storeAuthToken = (token: unknown, backendId?: string | null): boolean => {
  if (!isValidRefreshedToken(token)) {
    return false;
  }

  // Never let an expired token replace the stored one. A 304 replays the
  // headers of the cached response, so a stale X-Refreshed-Token from an
  // earlier session arrives again on every start; overwriting with it makes
  // the next getStoredAuthToken() discard a sign-in that was seconds old.
  if (isAuthTokenExpired(token)) {
    return false;
  }

  localStorage.setItem(getAuthTokenStorageKey(backendId), token);
  if (typeof window !== 'undefined' && (isHubRuntime() || backendId === undefined || backendId === getHubBackendId())) {
    window.dispatchEvent(new CustomEvent(AUTH_TOKEN_REFRESHED_EVENT, { detail: token }));
  }
  return true;
};

/** Used by AuthContext to recover sessions saved by Hub pages that previously used the standalone token key. */
export function restoreLegacyHubAuthToken(): void {
  if (!isHubRuntime()) return;
  const legacyToken = localStorage.getItem('auth-token');
  if (!readTokenClaims(legacyToken)?.isHubSession) return;
  if (!localStorage.getItem(getAuthTokenStorageKey())) {
    storeAuthToken(legacyToken);
  }
  localStorage.removeItem('auth-token');
}
