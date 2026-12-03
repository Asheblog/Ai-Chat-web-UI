import { describe, expect, it } from "vitest";

const {
  applyHorizontalScrollPackageRegistration,
  renderHorizontalPriorityScrollKotlin,
} = require("../plugins/with-android-horizontal-scroll-lock");
const { applyReleaseSigning } = require("../plugins/with-android-release-signing");
const { applyAndroidShareIntent } = require("../plugins/with-android-share-intent");
const {
  SIGNING_ENV,
  resolveReleaseSigningMode,
} = require("../scripts/android-signing");

function findRepoRoot(): string {
  const fs = require("node:fs");
  const path = require("node:path");
  let current = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    if (fs.existsSync(path.join(current, ".github", "workflows", "release.yml"))) {
      return current;
    }
    current = path.dirname(current);
  }
  throw new Error("未找到包含 .github/workflows/release.yml 的仓库根目录");
}

function hasBash(): boolean {
  const { spawnSync } = require("node:child_process");
  const probe = spawnSync("bash", ["-c", "printf bash-ok"]);
  return !probe.error && probe.status === 0;
}

function readWorkflowStepScript(stepName: string): string {
  const fs = require("node:fs");
  const path = require("node:path");
  const lines: string[] = fs
    .readFileSync(path.join(findRepoRoot(), ".github", "workflows", "release.yml"), "utf8")
    .split(/\r?\n/);
  const start = lines.findIndex((line: string) => line.includes("- name: " + stepName));
  if (start === -1) {
    throw new Error("release.yml 缺少步骤: " + stepName);
  }
  const stepLines: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^      - name: /.test(lines[index]) || /^  [a-zA-Z0-9_-]+:/.test(lines[index])) {
      break;
    }
    stepLines.push(lines[index]);
  }
  const runIndex = stepLines.findIndex((line: string) => line.trim() === "run: |");
  return stepLines
    .slice(runIndex + 1)
    .map((line: string) => line.replace(/^ {10}/, ""))
    .join("\n");
}

const generatedBuildGradle = `
android {
    defaultConfig {
        applicationId 'com.aichat.mobile'
        versionCode 2
        versionName "1.0.0"
    }
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            minifyEnabled false
        }
    }
}
`;

describe("双端构建与发布配置", () => {
  it("Android release 支持外部 keystore 且在无秘密时平滑回退免密签名", () => {
    const result = applyReleaseSigning(generatedBuildGradle);

    expect(result).toContain('System.getenv("AICHAT_ANDROID_KEYSTORE_PATH")');
    expect(result).toContain('System.getenv("AICHAT_ANDROID_KEYSTORE_PASSWORD")');
    expect(result).toContain('System.getenv("AICHAT_ANDROID_KEY_ALIAS")');
    expect(result).toContain('System.getenv("AICHAT_ANDROID_KEY_PASSWORD")');
    expect(result).toContain("initWith debug");
    expect(result).toMatch(/release\s*\{\s*signingConfig signingConfigs\.release\s*minifyEnabled false/);
  });

  it("Android release 签名来源仅在四个变量全空时回退免密自签名", () => {
    expect(resolveReleaseSigningMode({})).toBe("free");

    const completeEnvironment = Object.fromEntries(
      SIGNING_ENV.map((name: string) => [name, "configured"]),
    );
    expect(resolveReleaseSigningMode(completeEnvironment)).toBe("external");

    expect(() => resolveReleaseSigningMode({ [SIGNING_ENV[0]]: "configured" })).toThrow(
      "Android 签名环境变量不完整",
    );
  });

  it("签名插件与构建脚本共用同一组签名环境变量", () => {
    const { SIGNING_ENV: pluginSigningEnv } = require("../plugins/with-android-release-signing");
    expect(pluginSigningEnv).toEqual(SIGNING_ENV);
  });

  it("Windows shell 下含空格的可执行路径与参数会被正确引用", () => {
    const { quoteShellArgument } = require("../scripts/android-build-tools");

    expect(quoteShellArgument("E:\\Program Files\\Java\\bin\\keytool.exe")).toBe(
      '"E:\\Program Files\\Java\\bin\\keytool.exe"',
    );
    expect(quoteShellArgument("CN=AIChat Mobile, OU=Community, O=AIChat")).toBe(
      '"CN=AIChat Mobile, OU=Community, O=AIChat"',
    );
    expect(quoteShellArgument("--no-daemon")).toBe("--no-daemon");
    expect(quoteShellArgument("E:\\Android\\Sdk\\gradlew.bat")).toBe(
      "E:\\Android\\Sdk\\gradlew.bat",
    );
  });

  it("外部 keystore 使用绝对路径，缺失时失败", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { ensureReleaseSigningEnvironment } = require("../scripts/android-signing");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aichat-external-keystore-"));
    const keystore = path.join(dir, "release.keystore");
    fs.writeFileSync(keystore, "fixture");
    const completeEnvironment = Object.fromEntries(
      SIGNING_ENV.map((name: string) => [name, "configured"]),
    );

    const resolved = ensureReleaseSigningEnvironment(
      { ...completeEnvironment, AICHAT_ANDROID_KEYSTORE_PATH: keystore },
      null,
    );
    expect(resolved.AICHAT_ANDROID_KEYSTORE_PATH).toBe(path.resolve(keystore));

    expect(() =>
      ensureReleaseSigningEnvironment(
        { ...completeEnvironment, AICHAT_ANDROID_KEYSTORE_PATH: path.join(dir, "missing.keystore") },
        null,
      ),
    ).toThrow("keystore 不存在");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("免密自签名路径用 keytool 生成 keystore 并回填四个签名变量", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { ensureReleaseSigningEnvironment } = require("../scripts/android-signing");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "aichat-free-keystore-"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const environment = ensureReleaseSigningEnvironment({}, "/opt/fake-jdk", {
      cacheDir,
      runCommand: (command: string, args: string[]) => {
        calls.push({ command, args });
        fs.writeFileSync(path.join(cacheDir, "free-release.keystore"), "fixture");
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe(
      path.join("/opt/fake-jdk", "bin", process.platform === "win32" ? "keytool.exe" : "keytool"),
    );
    const keystoreIndex = calls[0].args.indexOf("-keystore");
    expect(calls[0].args[keystoreIndex + 1]).toBe(path.join(cacheDir, "free-release.keystore"));
    const dnameIndex = calls[0].args.indexOf("-dname");
    expect(calls[0].args[dnameIndex + 1]).toBe(
      "CN=AIChat Mobile, OU=Community, O=AIChat, L=Local, ST=Local, C=CN",
    );
    expect(calls[0].args).toContain("2048");

    expect(environment.AICHAT_ANDROID_KEYSTORE_PATH).toBe(
      path.join(cacheDir, "free-release.keystore"),
    );
    expect(environment.AICHAT_ANDROID_KEY_ALIAS).toBe("aichat-free");
    expect(environment.AICHAT_ANDROID_KEYSTORE_PASSWORD).toBe("aichatfree");
    expect(environment.AICHAT_ANDROID_KEY_PASSWORD).toBe("aichatfree");

    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("Release 工作流把四个签名 Secrets 交给构建脚本判定，不在 shell 侧静默降级", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const repoRoot = findRepoRoot();
    const workflow: string = fs.readFileSync(
      path.join(repoRoot, ".github", "workflows", "release.yml"),
      "utf8",
    );

    for (const secret of [
      "AICHAT_ANDROID_KEYSTORE_BASE64",
      "AICHAT_ANDROID_KEYSTORE_PASSWORD",
      "AICHAT_ANDROID_KEY_ALIAS",
      "AICHAT_ANDROID_KEY_PASSWORD",
    ]) {
      expect(workflow).toContain(secret + ": ");
      expect(workflow).toContain("secrets." + secret);
    }
    expect(workflow).toContain("base64 --decode");
    expect(workflow).not.toContain('if [ -n "$KEYSTORE_B64" ]');
    expect(workflow.match(/AICHAT_REQUIRE_PINNED_CERT=1/g)).toHaveLength(1);
    // 统一合页发布脚本校验：全仓版本、CHANGELOG 提取与“产物 + 校验”成组维护，绝不覆盖已发布资产。
    expect(workflow).toContain("scripts/validate-release-versions.mjs");
    expect(workflow).toContain("scripts/extract-release-notes.mjs");
    expect(workflow).not.toContain("--clobber");
    expect(workflow).toContain("node scripts/verify-release-assets.mjs");
    expect(workflow).toContain("gh release download");
  });

  it("Release 工作流的签名分支在真实 shell 中按三态执行", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { resolveReleaseSigningMode } = require("../scripts/android-signing");

    if (process.platform === "win32" || !hasBash()) {
      // shell 级回归依赖 POSIX bash 与路径语义，仅在 CI（ubuntu / macOS）执行；Windows 上跳过。
      return;
    }

    const script = readWorkflowStepScript("Build installable Android APK");

    const work = fs.mkdtempSync(path.join(os.tmpdir(), "aichat-release-step-"));
    const binDir = path.join(work, "bin");
    const apkDir = path.join(work, "packages", "mobile", "android", "app", "build", "outputs", "apk", "release");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(apkDir, { recursive: true });
    fs.writeFileSync(path.join(apkDir, "app-release.apk"), "");
    fs.writeFileSync(path.join(work, "step.sh"), script + "\n");

    const stubPnpm = [
      "#!/usr/bin/env bash",
      "env | grep '^AICHAT_' | sort > \"$AICHAT_ENV_DUMP\"",
      'node -e "const {resolveReleaseSigningMode}=require(process.env.SIGNING_MODULE); try { console.log(resolveReleaseSigningMode(process.env)); } catch (error) { console.error(error.message); process.exit(1); }"',
      "",
    ].join("\n");
    fs.writeFileSync(path.join(binDir, "pnpm"), stubPnpm);
    fs.chmodSync(path.join(binDir, "pnpm"), 0o755);

    const repoRoot = findRepoRoot();
    const { spawnSync } = require("node:child_process");
    const keystore = path.join(work, "fixture.keystore");
    fs.writeFileSync(keystore, "fixture-keystore");
    const keystoreBase64 = fs.readFileSync(keystore).toString("base64");

    const runStep = (secrets: Record<string, string>) => {
      const dumpPath = path.join(work, "env-" + Date.now() + Math.random().toString(36).slice(2) + ".txt");
      const environment: Record<string, string> = {
        ...(process.env as Record<string, string>),
      };
      for (const name of [...SIGNING_ENV, "AICHAT_REQUIRE_PINNED_CERT"]) {
        delete environment[name];
      }
      Object.assign(environment, {
        PATH: binDir + path.delimiter + (process.env.PATH ?? ""),
        AICHAT_ENV_DUMP: dumpPath,
        SIGNING_MODULE: path.join(repoRoot, "packages", "mobile", "scripts", "android-signing.js"),
        VERSION: "1.0.0",
        RUNNER_TEMP: work,
        ...secrets,
      });
      const result = spawnSync("bash", [path.join(work, "step.sh")], { cwd: work, env: environment });
      const dump = fs.existsSync(dumpPath) ? fs.readFileSync(dumpPath, "utf8") : "";
      return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? ""), dump };
    };

    const free = runStep({});
    expect(free.status).toBe(0);
    expect(free.stdout).toContain("free");
    expect(free.dump).not.toContain("AICHAT_ANDROID_KEYSTORE_PATH=");

    const signed = runStep({
      AICHAT_ANDROID_KEYSTORE_BASE64: keystoreBase64,
      AICHAT_ANDROID_KEYSTORE_PASSWORD: "storepass",
      AICHAT_ANDROID_KEY_ALIAS: "aichat-release",
      AICHAT_ANDROID_KEY_PASSWORD: "keypass",
    });
    expect(signed.status).toBe(0);
    expect(signed.stdout).toContain("external");
    expect(signed.dump).toContain("AICHAT_ANDROID_KEYSTORE_PATH=" + path.join(work, "release.keystore"));
    expect(signed.dump).toContain("AICHAT_REQUIRE_PINNED_CERT=1");

    const partial = runStep({ AICHAT_ANDROID_KEYSTORE_PASSWORD: "storepass" });
    expect(partial.status).not.toBe(0);
    expect(partial.stderr).toContain("签名环境变量不完整");

    const base64Only = runStep({ AICHAT_ANDROID_KEYSTORE_BASE64: keystoreBase64 });
    expect(base64Only.status).not.toBe(0);
    expect(base64Only.stderr).toContain("签名环境变量不完整");

    expect(resolveReleaseSigningMode({})).toBe("free");
    fs.rmSync(work, { recursive: true, force: true });
  }, 20_000);

  it("可执行文件路径含空格时 run() 仍能拿到输出", () => {
    const { run } = require("../scripts/android-build-tools");

    const output = run(process.execPath, ["-e", "process.stdout.write('spawn-ok')"], {
      capture: true,
    });
    expect(output).toContain("spawn-ok");
  });

  it.skipIf(process.platform !== "darwin" && !hasBash())("Release 发布步骤以“产物 + 校验”成组维护，绝不交叉覆盖", ({ onTestFinished }) => {
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { spawnSync } = require("node:child_process");

    // 发布 job 在 Linux，iOS 测试仍需覆盖 macOS 自带的 Bash。
    const bash = process.platform === "darwin" ? "/bin/bash" : "bash";
    const publishEnv = { ...process.env };
    // 夹具不访问网络；避免继承 Node 代理开关并把启动警告混进脚本 stderr。
    delete publishEnv.NODE_USE_ENV_PROXY;
    const script = readWorkflowStepScript("Verify assets and publish GitHub Release");
    const repoRoot = findRepoRoot();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "aichat-publish-step-"));
    onTestFinished(() => fs.rmSync(work, { recursive: true, force: true }));
    const binDir = path.join(work, "bin");
    const scriptsDir = path.join(work, "scripts");
    const store = path.join(work, "remote");
    const assetsList = path.join(work, "remote-assets.txt");
    const remoteExistsFile = path.join(work, "remote-exists.txt");
    const remoteDraftFile = path.join(work, "remote-draft.txt");
    const releaseAssets = path.join(work, "release-assets");
    const ghLog = path.join(work, "gh.log");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    fs.mkdirSync(releaseAssets, { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "scripts", "extract-release-notes.mjs"),
      path.join(scriptsDir, "extract-release-notes.mjs"),
    );
    fs.copyFileSync(
      path.join(repoRoot, "scripts", "verify-release-assets.mjs"),
      path.join(scriptsDir, "verify-release-assets.mjs"),
    );

    const version = "2.2.0";
    const exe = "aichat-desktop-" + version + "-win-x64.exe";
    const dmg = "aichat-desktop-" + version + "-mac-arm64.dmg";
    const apk = "aichat-mobile-" + version + "-android.apk";
    const ipa = "aichat-mobile-" + version + "-ios-unsigned.ipa";
    const platforms = [exe, dmg, apk, ipa];
    fs.writeFileSync(
      path.join(work, "CHANGELOG.md"),
      `# 更新日志\n\n## v${version} · 2026-12-02\n\n- 统一合页发布回归测试\n`,
      "utf8",
    );

    const stubGh = [
      "#!/usr/bin/env bash",
      "set -e",
      'echo "gh $*" >> "$GH_LOG"',
      'case "$1 $2" in',
      '  "release view")',
      '    if [ "$(cat "$REMOTE_EXISTS_FILE" 2>/dev/null)" != "1" ]; then exit 1; fi',
      '    case "$*" in',
      '      *"--json assets"*) cat "$REMOTE_ASSETS";;',
      '      *"--json isDraft"*) cat "$REMOTE_DRAFT_FILE";;',
      "    esac",
      "    exit 0 ;;",
      '  "release create")',
      '    printf "1" > "$REMOTE_EXISTS_FILE"',
      '    draft=false',
      '    for arg in "$@"; do',
      '      case "$arg" in --draft|--draft=true) draft=true ;; esac',
      "    done",
      '    printf "%s\\n" "$draft" > "$REMOTE_DRAFT_FILE"',
      "    exit 0 ;;",
      '  "release edit")',
      '    case "$*" in',
      '      *--draft=false*) printf "false\\n" > "$REMOTE_DRAFT_FILE" ;;',
      '      *--draft=true*) printf "true\\n" > "$REMOTE_DRAFT_FILE" ;;',
      "    esac",
      "    exit 0 ;;",
      '  "release upload")',
      "    shift 3",
      '    for file in "$@"; do',
      '      name="$(basename "$file")"',
      '      cp "$file" "$REMOTE_STORE/$name"',
      '      if [ "$name" != "$UNLISTED_ASSET" ]; then',
      '        printf "%s\\n" "$name" >> "$REMOTE_ASSETS"',
      "      fi",
      '      echo "uploaded $name" >> "$GH_LOG"',
      "    done",
      "    exit 0 ;;",
      '  "release download")',
      "    shift 3",
      '    while [ $# -gt 0 ]; do',
      '      case "$1" in',
      '        --pattern) pattern="$2"; shift 2 ;;',
      '        --dir) dir="$2"; shift 2 ;;',
      "        *) shift ;;",
      "      esac",
      "    done",
      '    cp "$REMOTE_STORE/$pattern" "$dir/$pattern"',
      "    exit 0 ;;",
      "esac",
      'echo "unexpected gh command: $*" >&2',
      "exit 2",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(binDir, "gh"), stubGh);
    fs.chmodSync(path.join(binDir, "gh"), 0o755);

    const resetRemote = () => {
      fs.rmSync(store, { recursive: true, force: true });
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(assetsList, "", "utf8");
    };
    const digestOf = (content: string) => crypto.createHash("sha256").update(content).digest("hex");
    const checksumLine = (name: string, content: string, uppercase = false) =>
      (uppercase ? digestOf(content).toUpperCase() : digestOf(content)) + "  " + name + "\n";
    const writeLocal = (name: string, content: string) => {
      fs.writeFileSync(path.join(releaseAssets, name), content, "utf8");
      fs.writeFileSync(
        path.join(releaseAssets, name + ".sha256"),
        checksumLine(name, content),
        "utf8",
      );
    };
    const publishFile = (name: string, content: string) => {
      fs.writeFileSync(path.join(store, name), content, "utf8");
      fs.appendFileSync(assetsList, name + "\n");
    };
    const publishChecksum = (name: string, content: string, uppercase = false) => {
      fs.writeFileSync(
        path.join(store, name + ".sha256"),
        checksumLine(name, content, uppercase),
        "utf8",
      );
      fs.appendFileSync(assetsList, name + ".sha256\n");
    };
    const runPublish = (
      state: "missing" | "draft" | "published",
      { unlistedAsset = "", shellSetup = "" } = {},
    ) => {
      fs.writeFileSync(path.join(work, "publish.sh"), `${shellSetup}\n${script}\n`);
      fs.writeFileSync(ghLog, "", "utf8");
      fs.writeFileSync(remoteExistsFile, state === "missing" ? "0" : "1", "utf8");
      fs.writeFileSync(remoteDraftFile, state === "draft" ? "true\n" : "false\n", "utf8");
      const result = spawnSync(bash, [path.join(work, "publish.sh")], {
        cwd: work,
        env: {
          ...publishEnv,
          PATH: binDir + path.delimiter + (publishEnv.PATH ?? ""),
          GH_LOG: ghLog,
          REMOTE_EXISTS_FILE: remoteExistsFile,
          REMOTE_DRAFT_FILE: remoteDraftFile,
          REMOTE_STORE: store,
          REMOTE_ASSETS: assetsList,
          UNLISTED_ASSET: unlistedAsset,
          TAG: "v" + version,
          VERSION: version,
        },
      });
      const log: string = fs.readFileSync(ghLog, "utf8");
      return {
        status: result.status,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
        draft: fs.readFileSync(remoteDraftFile, "utf8").trim(),
        log,
        logLines: log.split(/\r?\n/),
      };
    };
    const formatRun = (run: ReturnType<typeof runPublish>) =>
      `stderr:\n${run.stderr}\nstdout:\n${run.stdout}\nlog:\n${run.log}`;
    const uploads = (lines: string[]) => lines.filter((line) => line.startsWith("uploaded "));
    const shasumFixture = [
      'const name = process.argv[1];',
      'const bytes = require("node:fs").readFileSync(name);',
      'const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");',
      'console.log(digest + "  " + name);',
    ].join(" ");
    const withoutSha256sum = [
      "command() {",
      '  if [ "$*" = "-v sha256sum" ]; then return 1; fi',
      '  builtin command "$@"',
      "}",
      "sha256sum() { return 127; }",
      // macOS 直接执行原生 shasum；其他平台的夹具不要求安装 Perl。
      ...(process.platform === "darwin" ? [] : [
        "shasum() {",
        '  [ "$#" -eq 3 ] && [ "$1" = -a ] && [ "$2" = 256 ] || return 2',
        `  node -e '${shasumFixture}' "$3"`,
        "}",
      ]),
    ].join("\n");

    resetRemote();
    writeLocal(exe, "new-exe");
    writeLocal(dmg, "new-dmg");
    writeLocal(apk, "new-apk");
    writeLocal(ipa, "new-ipa");

    const fresh = runPublish("missing");
    expect(fresh.status, formatRun(fresh)).toBe(0);
    expect(fresh.stderr, formatRun(fresh)).toBe("");
    const create = fresh.logLines.findIndex((line) => line.startsWith("gh release create "));
    const publish = fresh.logLines.findIndex((line) => line.startsWith("gh release edit "));
    expect(create, formatRun(fresh)).toBeGreaterThanOrEqual(0);
    expect(fresh.logLines[create].split(" ")).toContain("--draft");
    expect(fresh.logLines[create]).toContain("--notes-file release-notes.md");
    expect(fresh.logLines[create]).toContain("--title AIChat v" + version);
    expect(publish, formatRun(fresh)).toBeGreaterThan(create);
    expect(uploads(fresh.logLines.slice(create + 1, publish)).sort(), formatRun(fresh)).toEqual(
      platforms.flatMap((name) => ["uploaded " + name, "uploaded " + name + ".sha256"]).sort(),
    );
    expect(fresh.draft).toBe("false");
    const generatedNotes = fs.readFileSync(path.join(work, "release-notes.md"), "utf8");
    expect(generatedNotes).toContain("统一合页发布回归测试");
    expect(generatedNotes).toContain(exe);
    expect(generatedNotes).toContain(dmg);
    expect(generatedNotes).toContain(apk);
    expect(generatedNotes).toContain(ipa);

    // 上传命令成功，但远端草稿仍未列出全部资产：拒绝公开。
    resetRemote();
    const incompleteDraft = runPublish("missing", { unlistedAsset: ipa + ".sha256" });
    expect(incompleteDraft.status, formatRun(incompleteDraft)).toBe(1);
    expect(incompleteDraft.stdout).toContain(`草稿缺少 ${ipa} 或对应的校验文件，拒绝公开`);
    expect(incompleteDraft.log).not.toContain("release edit");
    expect(incompleteDraft.draft).toBe("true");

    resetRemote();
    for (const name of platforms) {
      fs.copyFileSync(path.join(releaseAssets, name), path.join(store, name));
      fs.copyFileSync(path.join(releaseAssets, name + ".sha256"), path.join(store, name + ".sha256"));
      fs.appendFileSync(assetsList, name + "\n" + name + ".sha256\n");
    }
    const untouched = runPublish("published");
    expect(untouched.status, formatRun(untouched)).toBe(0);
    expect(untouched.stderr, formatRun(untouched)).toBe("");
    expect(uploads(untouched.logLines), formatRun(untouched)).toEqual([]);
    expect(untouched.log).not.toContain("release edit");

    // 只有已发布产物：按已发布字节补校验，绝不把新产物绑到旧校验上。
    resetRemote();
    for (const name of [exe, dmg]) {
      fs.copyFileSync(path.join(releaseAssets, name), path.join(store, name));
      fs.copyFileSync(path.join(releaseAssets, name + ".sha256"), path.join(store, name + ".sha256"));
      fs.appendFileSync(assetsList, name + "\n" + name + ".sha256\n");
    }
    publishFile(apk, "published-apk-bytes");
    const artifactOnly = runPublish("draft", { shellSetup: withoutSha256sum });
    expect(artifactOnly.status, formatRun(artifactOnly)).toBe(0);
    expect(artifactOnly.stderr, formatRun(artifactOnly)).toBe("");
    expect(artifactOnly.log).toContain("gh release download");
    expect(artifactOnly.draft).toBe("false");
    expect(fs.readFileSync(path.join(store, apk), "utf8")).toBe("published-apk-bytes");
    expect(fs.readFileSync(path.join(store, apk + ".sha256"), "utf8").split(" ")[0]).toBe(
      digestOf("published-apk-bytes"),
    );
    expect(uploads(artifactOnly.logLines), formatRun(artifactOnly)).toEqual([
      "uploaded " + apk + ".sha256",
      "uploaded " + ipa,
      "uploaded " + ipa + ".sha256",
    ]);

    // 只有已发布校验（含大小写十六进制）：待上传产物必须与历史 checksum 一致。
    for (const uppercase of [false, true]) {
      resetRemote();
      for (const name of [exe, dmg]) {
        fs.copyFileSync(path.join(releaseAssets, name), path.join(store, name));
        fs.copyFileSync(
          path.join(releaseAssets, name + ".sha256"),
          path.join(store, name + ".sha256"),
        );
        fs.appendFileSync(assetsList, name + "\n" + name + ".sha256\n");
      }
      publishFile(apk, "published-apk-bytes");
      publishChecksum(apk, "published-apk-bytes");
      publishChecksum(ipa, "published-ipa-bytes", uppercase);
      writeLocal(ipa, "published-ipa-bytes");
      const shaOnlyMatch = runPublish("published", {
        shellSetup: uppercase ? withoutSha256sum : "",
      });
      expect(shaOnlyMatch.status, formatRun(shaOnlyMatch)).toBe(0);
      expect(shaOnlyMatch.stderr, formatRun(shaOnlyMatch)).toBe("");
      expect(uploads(shaOnlyMatch.logLines), formatRun(shaOnlyMatch)).toEqual(["uploaded " + ipa]);
      expect(fs.readFileSync(path.join(store, ipa + ".sha256"), "utf8").split(" ")[0]).toBe(
        uppercase ? digestOf("published-ipa-bytes").toUpperCase() : digestOf("published-ipa-bytes"),
      );
    }

    // 只有已发布校验且产物不匹配：fail closed，不上传任何不匹配产物，也不放行草稿发布。
    resetRemote();
    for (const name of [exe, dmg]) {
      fs.copyFileSync(path.join(releaseAssets, name), path.join(store, name));
      fs.copyFileSync(path.join(releaseAssets, name + ".sha256"), path.join(store, name + ".sha256"));
      fs.appendFileSync(assetsList, name + "\n" + name + ".sha256\n");
    }
    publishFile(apk, "published-apk-bytes");
    publishChecksum(apk, "published-apk-bytes");
    publishChecksum(ipa, "published-ipa-bytes");
    writeLocal(ipa, "different-ipa-bytes");
    const shaOnlyMismatch = runPublish("draft", {
      shellSetup: 'rmdir() { command rmdir "$@"; echo "fixture: rmdir failed" >&2; return 74; }',
    });
    expect(shaOnlyMismatch.status, formatRun(shaOnlyMismatch)).toBe(1);
    expect(shaOnlyMismatch.stderr).toContain("fixture: rmdir failed");
    expect(shaOnlyMismatch.stdout).toContain("拒绝上传");
    expect(fs.existsSync(path.join(store, ipa))).toBe(false);
    expect(uploads(shaOnlyMismatch.logLines)).toEqual([]);
    expect(shaOnlyMismatch.log).not.toContain("release edit");
    expect(shaOnlyMismatch.draft).toBe("true");

    // 本次产物与随附校验不匹配：连 GitHub Release 都不查询。
    fs.writeFileSync(path.join(releaseAssets, ipa), "corrupt-ipa", "utf8");
    const badLocalChecksum = runPublish("missing");
    expect(badLocalChecksum.status, formatRun(badLocalChecksum)).toBe(1);
    expect(badLocalChecksum.stderr).toContain("checksum mismatch for " + ipa);
    expect(badLocalChecksum.log).toBe("");
  }, 30_000);

  it("Android Share Intent 插件幂等注入 ACTION_SEND text/plain", () => {
    const baseManifest = {
      manifest: {
        application: [
          {
            activity: [
              {
                "intent-filter": [
                  {
                    action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    const once = applyAndroidShareIntent(baseManifest);
    const twice = applyAndroidShareIntent(once);
    const filters = twice.manifest.application[0].activity[0]["intent-filter"];
    expect(filters).toHaveLength(2);
    expect(filters[1].action[0].$["android:name"]).toBe("android.intent.action.SEND");
    expect(filters[1].data[0].$["android:mimeType"]).toBe("text/plain");
  });

  it("Android 横向优先滚动插件幂等注册到 MainApplication 并生成 Kotlin 包", () => {
    const mainApplicationFixture = `package com.aichat.mobile

class MainApplication : Application(), ReactApplication {
  override val reactHost: ReactHost by lazy {
    ExpoReactHostFactory.getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Packages that cannot be autolinked yet can be added manually here, for example:
          // add(MyReactNativePackage())
        }
    )
  }
}
`;

    const once = applyHorizontalScrollPackageRegistration(mainApplicationFixture);
    const twice = applyHorizontalScrollPackageRegistration(once);

    expect(once).toContain("add(0, HorizontalPriorityScrollPackage())");
    expect(once.match(/HorizontalPriorityScrollPackage\(\)/g)).toHaveLength(1);
    expect(twice).toBe(once);
    expect(() => applyHorizontalScrollPackageRegistration("class MainApplication {}")).toThrow(
      "PackageList(this).packages.apply",
    );

    const kotlinSource = renderHorizontalPriorityScrollKotlin("com.aichat.mobile");
    expect(kotlinSource).toContain("package com.aichat.mobile");
    expect(kotlinSource).toContain("AxisPriorityHorizontalScrollView");
    expect(kotlinSource).toContain("ViewManagerOnDemandReactPackage");
    expect(kotlinSource).toContain("ReactHorizontalScrollViewManager.REACT_CLASS");
    expect(kotlinSource).toContain("requestDisallowInterceptTouchEvent");
  });
});
