// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerProfile } from "../../shared/types";
import { resolveEndpointDraft } from "../domain/server-endpoint";
import { EndpointScreen } from "./EndpointScreen";

afterEach(() => {
  cleanup();
});

const savedProfiles: ServerProfile[] = [
  {
    id: "srv-1",
    name: "Studio Chat",
    endpoint: "https://chat.example.com",
    lastConnectedAt: "2026-11-30T10:00:00.000Z",
  },
  {
    id: "srv-2",
    name: "LAN Server",
    endpoint: "http://192.168.1.20:3001",
    lastConnectedAt: "2026-11-29T10:00:00.000Z",
  },
];

describe("EndpointScreen", () => {
  it("switches protocol, previews URL, and submits valid endpoint", () => {
    const onProtocolChange = vi.fn();
    const onEndpointChange = vi.fn();
    const onSaveEndpoint = vi.fn();

    render(
      <EndpointScreen
        activeProfileId="srv-1"
        canSubmit
        endpointInput="chat.example.com/subpath"
        endpointProtocol="https"
        errorMessage={null}
        isLoadingStored={false}
        normalizedPreview={resolveEndpointDraft("https", "chat.example.com/subpath")}
        onEndpointChange={onEndpointChange}
        onProtocolChange={onProtocolChange}
        onRemoveProfile={vi.fn()}
        onSaveEndpoint={onSaveEndpoint}
        onSelectProfile={vi.fn()}
        saveState="idle"
        savedProfiles={savedProfiles}
        successMessage={null}
      />,
    );

    expect(screen.getByText("将连接：https://chat.example.com/subpath")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "http://" }));
    expect(onProtocolChange).toHaveBeenCalledWith("http");

    fireEvent.click(screen.getByRole("button", { name: "检测并连接服务端" }));
    expect(onSaveEndpoint).toHaveBeenCalledTimes(1);
  });

  it("switches saved profile and confirms before removing profile", () => {
    const onSelectProfile = vi.fn();
    const onRemoveProfile = vi.fn();

    render(
      <EndpointScreen
        activeProfileId="srv-1"
        canSubmit={false}
        endpointInput=""
        endpointProtocol="https"
        errorMessage={null}
        isLoadingStored={false}
        normalizedPreview={resolveEndpointDraft("https", "")}
        onEndpointChange={vi.fn()}
        onProtocolChange={vi.fn()}
        onRemoveProfile={onRemoveProfile}
        onSaveEndpoint={vi.fn()}
        onSelectProfile={onSelectProfile}
        saveState="idle"
        savedProfiles={savedProfiles}
        successMessage={null}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /切换到服务器 LAN Server/ }));
    expect(onSelectProfile).toHaveBeenCalledWith(savedProfiles[1]);

    fireEvent.click(screen.getByRole("button", { name: "移除服务器 LAN Server" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    expect(onRemoveProfile).toHaveBeenCalledWith("srv-2");
  });

  it("toggles collapsible connection tips", () => {
    render(
      <EndpointScreen
        activeProfileId={null}
        canSubmit={false}
        endpointInput=""
        endpointProtocol="https"
        errorMessage={null}
        isLoadingStored={false}
        normalizedPreview={resolveEndpointDraft("https", "")}
        onEndpointChange={vi.fn()}
        onProtocolChange={vi.fn()}
        onRemoveProfile={vi.fn()}
        onSaveEndpoint={vi.fn()}
        onSelectProfile={vi.fn()}
        saveState="idle"
        savedProfiles={[]}
        successMessage={null}
      />,
    );

    const trigger = screen.getByRole("button", { name: /连接与部署子路径提示/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/反向代理地址/)).toBeInTheDocument();
  });
});
