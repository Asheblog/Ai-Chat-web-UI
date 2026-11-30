import { describe, expect, it } from "vitest";
import { resolveDevServerUrl } from "./dev-server";

describe("dev-server", () => {
  it("ignores VITE_DEV_SERVER_URL entirely in packaged builds", () => {
    expect(
      resolveDevServerUrl({
        isPackaged: true,
        envUrl: "https://cdn.attacker.test/app",
      }),
    ).toBeNull();
  });

  it("accepts a valid http(s) dev server URL outside packaged builds", () => {
    expect(
      resolveDevServerUrl({ isPackaged: false, envUrl: "http://localhost:5173" }),
    ).toBe("http://localhost:5173/");
    expect(
      resolveDevServerUrl({ isPackaged: false, envUrl: "  https://dev.example.test/app/  " }),
    ).toBe("https://dev.example.test/app/");
  });

  it("fails closed for empty, malformed, credentialed, or non-http URLs", () => {
    for (const envUrl of [
      "",
      "   ",
      undefined,
      null,
      "not a url",
      "file:///C:/Windows/System32/drivers/etc/hosts",
      "javascript:alert(1)",
      "https://user:secret@dev.example.test/",
    ]) {
      expect(resolveDevServerUrl({ isPackaged: false, envUrl })).toBeNull();
    }
  });

  it("drops query and fragment so the trusted origin stays stable", () => {
    expect(
      resolveDevServerUrl({
        isPackaged: false,
        envUrl: "http://127.0.0.1:5173/?token=leak#frag",
      }),
    ).toBe("http://127.0.0.1:5173/");
  });
});
