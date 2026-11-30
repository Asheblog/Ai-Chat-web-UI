import { describe, expect, it } from "vitest";
import { IPC_CHANNELS } from "../shared/ipc-contract";
import { parseStreamLines } from "./api/chat-stream-parser";
import { DesktopApiClient, normalizeSystemSettings } from "./api/desktop-api-client";
import { ChatStreamCoordinator } from "./domain/chat-stream-coordinator";
import { buildServerProfileId, normalizeServerEndpointKey } from "./domain/server-identity";

describe("desktop wave 1 foundation contracts", () => {
  it("resolves shared stream parser and system settings codec", () => {
    const settings = normalizeSystemSettings({
      python_tool_enable: true,
      web_search_agent_enable: true,
      web_search_enabled_engines: ["tavily"],
      reasoning_effort_fallback: "high",
    });
    expect(settings.pythonToolEnable).toBe(true);
    expect(settings.openaiReasoningEffort).toBe("high");

    const parsed = parseStreamLines('data: {"type":"content","content":"hi"}\n');
    expect(parsed.chunks).toEqual([{ type: "content", content: "hi" }]);
  });

  it("derives stable server profile ids and coordinates single-flight streams", () => {
    const idA = buildServerProfileId(normalizeServerEndpointKey("https://CHAT.example.com/"));
    const idB = buildServerProfileId(normalizeServerEndpointKey("https://chat.example.com"));
    expect(idA).toBe(idB);

    const coord = new ChatStreamCoordinator();
    const g1 = coord.begin(42);
    expect(g1).toBe(1);
    expect(coord.begin(42)).toBeNull();
    expect(coord.release(g1!)).toBe(true);
    expect(coord.activeSessionId).toBeNull();
  });

  it("exposes IPC channel constants and constructs DesktopApiClient", () => {
    expect(IPC_CHANNELS.API_REQUEST).toBe("desktop:api:request");
    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com/",
    });
    expect(client.resolveMediaUrl("/uploads/a.png")).toBe("https://chat.example.com/uploads/a.png");
  });
});
