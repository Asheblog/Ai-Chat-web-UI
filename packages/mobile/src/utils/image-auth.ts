function getHttpOrigin(value: string): string | null {
  // React Native’s URL shim does not normalize HTTP origins consistently.
  // Read only a plain HTTP(S) authority; reject credentials and ambiguous separators.
  if (/[\\\s\u0000-\u001f\u007f]/.test(value)) return null;
  const match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(?=[/?#]|$)/i.exec(value);
  if (!match) return null;

  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  const port = match[3] === undefined ? (scheme === "https" ? 443 : 80) : Number(match[3]);
  if (port === 0 || port > 65535) return null;
  return `${scheme}://${host}:${port}`;
}

/** Only remote images on the configured server origin may carry the bearer token. */
export function shouldAttachImageAuthHeader(uri: string, endpoint?: string): boolean {
  const origin = endpoint ? getHttpOrigin(endpoint) : null;
  return origin !== null && getHttpOrigin(uri) === origin;
}
