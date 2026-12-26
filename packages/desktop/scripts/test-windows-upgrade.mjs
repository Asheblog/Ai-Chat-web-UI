import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, Platform } from "electron-builder";

// From the repo root: node packages/desktop/scripts/test-windows-upgrade.mjs <install-root>
// Run in PowerShell 7 on Windows; install-root must be writable and on a different volume from TEMP.
const installRoot = path.resolve(process.argv[2]);
assert.notEqual(path.parse(installRoot).root.toLowerCase(), path.parse(tmpdir()).root.toLowerCase());

const desktop = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), "aichat-nsis-test-"));
const destination = mkdtempSync(path.join(installRoot, "aichat-nsis-test-"));
const productName = `AI Chat NSIS Test ${randomUUID()}`;
const appId = `org.asheblog.nsis-test.${randomUUID()}`;
const exeName = `${productName}.exe`;
const installDir = path.join(destination, productName);
const data = path.join(process.env.APPDATA, productName);
const legacyInstaller = "aichat-nsis-fixture-legacy.exe";
const currentInstaller = "aichat-nsis-fixture-current.exe";
const oldOnly = path.join(installDir, "old-version-only.txt");
const icon = path.join(installDir, "uninstallerIcon.ico");
const userMarker = path.join(data, "user-data.txt");
const processes = [];
let uninstaller;

async function buildInstaller({ include } = {}) {
  const payload = path.join(scratch, "payload");
  mkdirSync(payload, { recursive: true });
  writeFileSync(path.join(payload, exeName), "NSIS test fixture payload");
  writeFileSync(path.join(scratch, "package.json"), JSON.stringify({
    name: appId, packageManager: "pnpm@8.15.0", version: include ? "2.0.0" : "1.0.0", description: "NSIS test fixture", author: "AI Chat Team",
  }));
  await build({
    projectDir: scratch,
    prepackaged: payload,
    targets: Platform.WINDOWS.createTarget("nsis"),
    publish: "never",
    config: {
      appId, productName, electronVersion: "45.4.1", artifactName: include ? currentInstaller : legacyInstaller,
      directories: { output: "out" }, win: { signAndEditExecutable: false },
      nsis: {
        oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, include, packElevateHelper: false,
        createDesktopShortcut: false, createStartMenuShortcut: false, runAfterFinish: false,
        uninstallerIcon: path.join(desktop, "build", "icon.ico"),
      },
    },
  });
}

function runInstaller(installer, ...args) {
  execFileSync(path.join(scratch, "out", installer), ["/S", "/currentuser", ...args, `/D=${installDir}`], {
    timeout: 60_000, windowsVerbatimArguments: true,
  });
}

async function startProcess(exe, args, options) {
  const child = spawn(exe, args, { windowsHide: true, ...options });
  processes.push(child);
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error("Fixture process exited: " + code)));
    child.stdout.once("data", resolve);
  });
  return child;
}

function runFixtureProcess(directory) {
  const exe = path.join(directory, exeName);
  copyFileSync(process.execPath, exe);
  return startProcess(exe, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"]);
}

async function stopFixtureProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill();
  });
}

function uninstall() {
  return spawnSync(uninstaller, ["/S", "/currentuser", `_?=${installDir}`], {
    timeout: 60_000, windowsVerbatimArguments: true,
  });
}

try {
  await buildInstaller();
  runInstaller(legacyInstaller);
  uninstaller = path.join(scratch, "uninstall.exe");
  const installedUninstaller = path.join(installDir, `Uninstall ${productName}.exe`);
  copyFileSync(installedUninstaller, uninstaller);
  assert.ok(existsSync(icon));
  execFileSync("attrib.exe", ["+R", icon]);
  writeFileSync(oldOnly, "legacy install");
  mkdirSync(data);
  writeFileSync(userMarker, "preserved settings");

  const installed = await runFixtureProcess(installDir);
  await buildInstaller({ include: path.join(desktop, "build", "installer.nsh") });
  runInstaller(currentInstaller, "--updated");
  assert.throws(() => process.kill(installed.pid, 0), { code: "ESRCH" }, "the installed app must exit");
  assert.ok(!existsSync(oldOnly), "legacy files must be removed");
  assert.ok(existsSync(icon), "the read-only icon must be replaced");
  assert.equal(readFileSync(userMarker, "utf8"), "preserved settings");

  const installedAgain = await runFixtureProcess(installDir);
  const other = await runFixtureProcess(scratch);
  runInstaller(currentInstaller, "--updated");
  assert.throws(() => process.kill(installedAgain.pid, 0), { code: "ESRCH" });
  assert.doesNotThrow(() => process.kill(other.pid, 0), "a different installation must stay running");

  const iconLock = await startProcess("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $file=[IO.File]::Open($env:NSIS_TEST_ICON, 'Open', 'Read', 'Read'); " +
    "[Console]::WriteLine('ready'); Start-Sleep -Seconds 90"], {
    env: { ...process.env, NSIS_TEST_ICON: icon },
  });
  copyFileSync(installedUninstaller, uninstaller);
  assert.equal(uninstall().status, 2, "a locked icon must prevent uninstall success");
  assert.ok(existsSync(installedUninstaller), "uninstall must remain available for retry");
  await stopFixtureProcess(iconLock);
  assert.equal(uninstall().status, 0);
  assert.ok(!existsSync(installDir), "manual uninstall must remove the installed files");
  assert.equal(readFileSync(userMarker, "utf8"), "preserved settings");
  console.log("PASS: cross-drive legacy/current upgrades, process isolation, and locked-icon uninstall retry.");
} finally {
  await Promise.all(processes.map(stopFixtureProcess));
  if (uninstaller && existsSync(installDir)) uninstall();
  for (const dir of [data, destination, scratch]) rmSync(dir, { recursive: true, force: true });
}
