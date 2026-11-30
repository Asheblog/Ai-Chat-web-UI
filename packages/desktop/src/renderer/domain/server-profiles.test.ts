import { describe, expect, it } from "vitest";

import type { ServerProfile } from "../../shared/types";
import { normalizeServerEndpointKey } from "./server-identity";
import {
  buildServerProfileId,
  deriveServerName,
  loadServerProfilesState,
  removeServerProfile,
  saveServerProfilesState,
  updateServerProfileBranding,
  upsertServerProfile,
  type ServerProfileStorageBridge,
} from "./server-profiles";

function createMemoryBridge(initial?: {
  profiles?: ServerProfile[];
  activeProfileId?: string | null;
}): ServerProfileStorageBridge & {
  state: { profiles: ServerProfile[]; activeProfileId: string | null };
} {
  const state = {
    profiles: initial?.profiles ?? [],
    activeProfileId: initial?.activeProfileId ?? null,
  };
  return {
    state,
    loadState: async () => ({
      profiles: [...state.profiles],
      activeProfileId: state.activeProfileId,
    }),
    saveState: async (profiles, activeProfileId) => {
      state.profiles = [...profiles];
      state.activeProfileId = activeProfileId;
    },
  };
}

describe("多服务器配置与迁移 (server-profiles)", () => {
  it("bridge 不可用时安全返回空列表且保存不报错", async () => {
    await expect(loadServerProfilesState(undefined)).resolves.toEqual({
      profiles: [],
      activeProfileId: null,
    });
    await expect(saveServerProfilesState([], null, undefined)).resolves.toBeUndefined();
  });

  it("过滤无效配置并在 activeProfileId 失效时回退到列表首项", async () => {
    const bridge = createMemoryBridge({
      profiles: [
        { id: "", name: "无效空 ID", endpoint: "http://bad.example.com", lastConnectedAt: "" },
        { id: "server-a", name: "A", endpoint: "http://a.example.com", lastConnectedAt: "" },
        { id: "server-b", name: "B", endpoint: "http://b.example.com", lastConnectedAt: "" },
      ],
      activeProfileId: "server-removed",
    });

    const state = await loadServerProfilesState(bridge);

    expect(state.profiles.map((p) => p.id)).toEqual(["server-a", "server-b"]);
    expect(state.activeProfileId).toBe("server-a");
  });

  it("支持新增、去重更新、allowInsecure 继承与删除服务器并切换活动项", () => {
    const first = upsertServerProfile([], {
      endpoint: "http://192.168.1.20:3001/",
      branding: { brand_text: "NAS", brand_primary: "#0F766E" },
      allowInsecure: true,
    });
    expect(first.profile.allowInsecure).toBe(true);

    const second = upsertServerProfile(first.profiles, {
      endpoint: "https://chat.example.com",
    });
    expect(second.profiles).toHaveLength(2);

    const updatedFirst = upsertServerProfile(second.profiles, {
      endpoint: "http://192.168.1.20:3001",
      name: "家庭 NAS",
    });
    expect(updatedFirst.profiles).toHaveLength(2);
    expect(updatedFirst.profile.name).toBe("家庭 NAS");
    expect(updatedFirst.profile.allowInsecure).toBe(true);

    const removed = removeServerProfile(
      updatedFirst.profiles,
      updatedFirst.profile.id,
      updatedFirst.profile.id,
    );
    expect(removed.profiles).toHaveLength(1);
    expect(removed.activeProfileId).toBe(second.profile.id);
  });

  it("同一服务器的地址大小写与尾斜杠差异不会新建配置", () => {
    const first = upsertServerProfile([], { endpoint: "HTTP://Host.Example.com:3001/" });
    const second = upsertServerProfile(first.profiles, {
      endpoint: "http://host.example.com:3001",
    });

    expect(second.profiles).toHaveLength(1);
    expect(second.profile.id).toBe(first.profile.id);
  });

  it("地址只归一协议、主机与尾斜杠，路径大小写视为不同服务器", () => {
    expect(normalizeServerEndpointKey("HTTP://Host.Example.com:3001/Path/")).toBe(
      "http://host.example.com:3001/Path",
    );
    expect(normalizeServerEndpointKey("http://host.example.com:3001")).toBe(
      normalizeServerEndpointKey("http://host.example.com:3001/"),
    );
    expect(normalizeServerEndpointKey("http://host.example.com/Path")).not.toBe(
      normalizeServerEndpointKey("http://host.example.com/path"),
    );

    const first = upsertServerProfile([], { endpoint: "HTTP://Host.Example.com:3001/Path/" });
    const sameServer = upsertServerProfile(first.profiles, {
      endpoint: "http://host.example.com:3001/Path",
    });
    const otherPath = upsertServerProfile(sameServer.profiles, {
      endpoint: "http://host.example.com:3001/path",
    });

    expect(sameServer.profiles).toHaveLength(1);
    expect(sameServer.profile.id).toBe(first.profile.id);
    expect(otherPath.profiles).toHaveLength(2);
    expect(otherPath.profile.id).not.toBe(first.profile.id);
  });

  it("派生 id 撞车时不得覆盖已有服务器条目", () => {
    const endpoint = "https://a.example.com";
    const collidingId = buildServerProfileId(endpoint);
    const legacyEntry: ServerProfile = {
      id: collidingId,
      name: "旧条目",
      endpoint: "https://legacy.example.com",
      lastConnectedAt: "",
    };

    const result = upsertServerProfile([legacyEntry], { endpoint });

    expect(result.profiles).toHaveLength(2);
    expect(result.profile.id).not.toBe(collidingId);
    expect(
      result.profiles.find((p) => p.endpoint === "https://legacy.example.com")?.name,
    ).toBe("旧条目");
  });

  it("共享超长前缀的不同服务器不会互相覆盖且 id 字符集安全", () => {
    const prefix = `https://gateway.example.com/${"x".repeat(60)}`;
    const alpha = `${prefix}/tenant-alpha`;
    const beta = `${prefix}/tenant-beta`;
    expect(alpha.slice(0, 80)).toBe(beta.slice(0, 80));

    const first = upsertServerProfile([], { endpoint: alpha });
    const second = upsertServerProfile(first.profiles, { endpoint: beta });

    expect(second.profiles).toHaveLength(2);
    expect(second.profile.id).not.toBe(first.profile.id);
    for (const id of [first.profile.id, second.profile.id]) {
      expect(id).toMatch(/^[a-z0-9._-]+$/);
      expect(id.length).toBeLessThanOrEqual(64);
    }
  });

  it("upsertServerProfile 裁剪 brand_text、支持显式清空、并在离线时不丢失已缓存品牌名", () => {
    const created = upsertServerProfile([], {
      endpoint: "https://chat.example.com",
      branding: { brand_text: "  星云智聊  ", brand_primary: "#0F766E" },
    });
    expect(created.profile.brandText).toBe("星云智聊");
    expect(created.profile.name).toBe("星云智聊");

    const offlinePreserved = upsertServerProfile(created.profiles, {
      endpoint: "https://chat.example.com",
      branding: null,
    });
    expect(offlinePreserved.profile.brandText).toBe("星云智聊");
    expect(offlinePreserved.profile.name).toBe("星云智聊");
    expect(offlinePreserved.profile.brandTheme?.brand_primary).toBe("#0F766E");

    const cleared = upsertServerProfile(offlinePreserved.profiles, {
      endpoint: "https://chat.example.com",
      branding: { brand_text: "   ", brand_primary: "#0F766E" },
    });
    expect(cleared.profile.brandText).toBeNull();
    expect(cleared.profile.name).toBe("chat.example.com");
    expect(deriveServerName("https://chat.example.com:8443/sub")).toBe("chat.example.com:8443");
  });

  it("前台同步仅更新指定站点，不改变最近连接顺序，并区分省略与清除", () => {
    const first = upsertServerProfile([], { endpoint: "https://alpha.example.com" });
    const { profiles } = upsertServerProfile(first.profiles, {
      endpoint: "https://beta.example.com",
      branding: { brand_text: "乙站", brand_primary: "#00AA55" },
    });
    const beta = profiles[0];
    expect(updateServerProfileBranding(profiles, beta.id, { brand_primary: "#00AA55" })).toBe(
      profiles,
    );
    expect(updateServerProfileBranding(profiles, "removed", { brand_text: "Other" })).toBe(
      profiles,
    );

    const refreshed = updateServerProfileBranding(profiles, first.profile.id, {
      brand_text: "甲站",
    });
    expect(refreshed.map((profile) => profile.id)).toEqual([beta.id, first.profile.id]);
    expect(refreshed[0]).toBe(beta);
    expect(refreshed[1]).toMatchObject({
      name: "甲站",
      brandText: "甲站",
      lastConnectedAt: first.profile.lastConnectedAt,
    });

    const reset = updateServerProfileBranding(refreshed, first.profile.id, {
      brand_text: "AIChat",
    });
    expect(reset[1]).toMatchObject({ name: "AIChat", brandText: "AIChat" });
    const cleared = updateServerProfileBranding(reset, first.profile.id, { brand_text: null });
    expect(cleared[1]).toMatchObject({ name: "alpha.example.com", brandText: null });
    const reconnected = updateServerProfileBranding(
      profiles,
      first.profile.id,
      { brand_text: "甲站" },
      true,
    );
    expect(reconnected.map((profile) => profile.id)).toEqual([first.profile.id, beta.id]);
  });
});
