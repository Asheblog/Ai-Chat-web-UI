import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const desktopRoot = path.resolve(__dirname, "../..");

describe("Windows NSIS installer upgrade hardening", () => {
  it("wires custom installer.nsh into electron-builder config", () => {
    const yaml = readFileSync(path.join(desktopRoot, "electron-builder.yml"), "utf8");
    expect(yaml).toMatch(/nsis:\s*[\s\S]*?include:\s*["']?build\/installer\.nsh["']?/);
  });

  it("defines process termination, cross-drive upgrade handling, and icon cleanup macros", () => {
    const script = readFileSync(path.join(desktopRoot, "build", "installer.nsh"), "utf8");
    expect(script).toContain("!macro customCheckAppRunning");
    expect(script).toContain("!macro customRemoveFiles");
    expect(script).toContain("AICHAT_FIND_RUNNING");
    expect(script).toContain("AICHAT_KILL_RUNNING");
    expect(script).toContain("AICHAT_PREUNINSTALL_CROSS_DRIVE");
    expect(script).toContain("taskkill");
    expect(script).toContain("uninstallerIcon.ico");
    expect(script).toContain("SetFileAttributes");
    // Cross-drive pre-uninstall must not pass --updated or --delete-app-data.
    const preUninstallSection = script.match(/!macro AICHAT_PREUNINSTALL_CROSS_DRIVE[\s\S]*?!macroend/)?.[0] ?? "";
    expect(preUninstallSection).toContain("ExecWait");
    expect(preUninstallSection).not.toContain("--updated");
    expect(preUninstallSection).not.toContain("--delete-app-data");
    expect(preUninstallSection).toContain("/KEEP_APP_DATA");
    // Atomic rename must be gated by same-drive comparison.
    expect(script).toContain("${isUpdated}");
    expect(script).toContain("Call un.atomicRMDir");
    expect(script).toContain('StrCpy $R4 "$INSTDIR" 2');
    expect(script).toContain('StrCpy $R5 "$PLUGINSDIR" 2');
  });
});
