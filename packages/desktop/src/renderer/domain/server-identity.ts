/**
 * 服务器身份归一化：把用户输入或本地存储里的地址收敛成唯一的“同一台服务器”键。
 */
export function normalizeServerEndpointKey(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  try {
    return new URL(trimmed).href.replace(/\/+$/, "");
  } catch {
    return trimmed;
  }
}

const MAX_SLUG_LENGTH = 40;

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function buildServerProfileId(endpoint: string): string {
  const key = normalizeServerEndpointKey(endpoint);
  const slug = key
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/_+$/g, "")
    .toLowerCase();
  return `${slug || "server"}_${shortHash(key)}`;
}
