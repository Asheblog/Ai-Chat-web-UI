import { describe, expect, it, vi } from "vitest";
import { pruneOrphanCredentials } from "./credential-retention";

describe("credential-retention", () => {
  it("clears stored tokens whose server profile no longer exists", async () => {
    const tokenStore = {
      listProfileIds: vi.fn().mockResolvedValue(["kept-id", "removed-id", "legacy-id"]),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };

    const removed = await pruneOrphanCredentials({
      tokenStore,
      profiles: [{ id: "kept-id" }],
    });

    expect(removed).toEqual(["removed-id", "legacy-id"]);
    expect(tokenStore.clearToken).toHaveBeenCalledTimes(2);
    expect(tokenStore.clearToken).toHaveBeenNthCalledWith(1, "removed-id");
    expect(tokenStore.clearToken).toHaveBeenNthCalledWith(2, "legacy-id");
  });

  it("keeps every credential when all profiles are present", async () => {
    const tokenStore = {
      listProfileIds: vi.fn().mockResolvedValue(["a", "b"]),
      clearToken: vi.fn().mockResolvedValue(undefined),
    };

    await expect(
      pruneOrphanCredentials({ tokenStore, profiles: [{ id: "a" }, { id: "b" }] }),
    ).resolves.toEqual([]);
    expect(tokenStore.clearToken).not.toHaveBeenCalled();
  });
});
