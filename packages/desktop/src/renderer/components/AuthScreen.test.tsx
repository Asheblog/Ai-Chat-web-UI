// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { AuthScreen } from "./AuthScreen";

afterEach(() => {
  cleanup();
});

function createMockClient(overrides: Partial<DesktopApiClient> = {}): DesktopApiClient {
  return {
    login: vi.fn(),
    register: vi.fn(),
    ...overrides,
  } as unknown as DesktopApiClient;
}

describe("AuthScreen", () => {
  it("validates empty credentials and toggles password visibility", () => {
    const client = createMockClient();
    render(
      <AuthScreen
        apiClient={client}
        endpoint="https://chat.example.com"
        onAuthenticated={vi.fn()}
        onEditEndpoint={vi.fn()}
        serverName="Studio"
      />,
    );

    const passwordInput = screen.getByLabelText("密码") as HTMLInputElement;
    expect(passwordInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "显示密码" }));
    expect(passwordInput.type).toBe("text");

    fireEvent.click(screen.getByRole("button", { name: "安全登录" }));
    expect(screen.getByRole("alert")).toHaveTextContent("请输入用户名和密码。");
    expect(client.login).not.toHaveBeenCalled();
  });

  it("logs in successfully and invokes onAuthenticated", async () => {
    const session = {
      user: { id: 1, username: "alice", role: "USER" as const, status: "ACTIVE" as const },
    };
    const login = vi.fn().mockResolvedValue(session);
    const onAuthenticated = vi.fn();

    render(
      <AuthScreen
        apiClient={createMockClient({ login })}
        brandName="MyBrand"
        endpoint="https://chat.example.com"
        onAuthenticated={onAuthenticated}
        onEditEndpoint={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "登录到 MyBrand" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "  alice " } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "安全登录" }));

    await waitFor(() => {
      expect(login).toHaveBeenCalledWith("alice", "secret");
      expect(onAuthenticated).toHaveBeenCalledWith(session);
    });
  });

  it("shows pending-approval banner on pending registration and switches to login", async () => {
    const register = vi.fn().mockResolvedValue({
      kind: "pending",
      user: { id: 2, username: "bob", role: "USER", status: "PENDING" },
      message: "注册已提交，请等待管理员审批后再登录。",
    });

    render(
      <AuthScreen
        apiClient={createMockClient({ register })}
        endpoint="https://chat.example.com"
        onAuthenticated={vi.fn()}
        onEditEndpoint={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "注册新用户" }));
    expect(screen.getByRole("heading", { name: "创建新账号" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "pass123" } });
    fireEvent.click(screen.getByRole("button", { name: "提交注册" }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        "注册已提交，请等待管理员审批后再登录。",
      );
      expect(screen.getByRole("button", { name: "安全登录" })).toBeInTheDocument();
    });
  });

  it("renders session diagnostic notice banner and dismisses it on submit", async () => {
    const onDismissSessionNotice = vi.fn();
    const login = vi.fn().mockResolvedValue({
      user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
    });

    render(
      <AuthScreen
        apiClient={createMockClient({ login })}
        endpoint="https://chat.example.com"
        onAuthenticated={vi.fn()}
        onDismissSessionNotice={onDismissSessionNotice}
        onEditEndpoint={vi.fn()}
        sessionNotice={{ tone: "info", message: "登录状态已过期，请重新登录。" }}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("登录状态已过期，请重新登录。");
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "安全登录" }));

    await waitFor(() => {
      expect(onDismissSessionNotice).toHaveBeenCalledTimes(1);
    });
  });
});
