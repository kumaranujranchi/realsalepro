/**
 * Meta Graph API requests with the token in the Authorization header, never in the URL: URLs end up
 * in proxy logs, error messages and monitoring. Graph accepts `Authorization: Bearer <token>`.
 */
export function graphFetch(url, accessToken, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  return fetch(url, { ...init, headers });
}
