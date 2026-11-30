import type { TokenStore } from "./token-store";

/**
 * 凭据与档案同生命周期：档案被删除（或规范化后不再存在）时，其令牌必须一起清除，
 * 否则残留凭据可被指向任意源的请求复用（ADR 0053 按档案隔离）。
 */
export async function pruneOrphanCredentials(params: {
  tokenStore: Pick<TokenStore, "listProfileIds" | "clearToken">;
  profiles: readonly { id: string }[];
}): Promise<string[]> {
  const savedIds = new Set(params.profiles.map((profile) => profile.id));
  const storedIds = await params.tokenStore.listProfileIds();
  const removed: string[] = [];
  for (const profileId of storedIds) {
    if (savedIds.has(profileId)) continue;
    await params.tokenStore.clearToken(profileId);
    removed.push(profileId);
  }
  return removed;
}
