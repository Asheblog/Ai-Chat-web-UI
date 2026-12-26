import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const desktopRoot = path.resolve(__dirname, "../..");

describe("Windows NSIS installer upgrade hardening", () => {
  it("wires custom installer.nsh into electron-builder config", () => {
    const yaml = readFileSync(path.join(desktopRoot, "electron-builder.yml"), "utf8");
    expect(yaml).toMatch(/nsis:\s*[\s\S]*?include:\s*["']?build\/installer\.nsh["']?/);
  });
});
