import { describe, expect, it } from "vitest";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  applyBackupRulesManifest,
  renderLegacyBackupRules,
  renderDataExtractionRules,
  writeBackupRuleFiles,
  BACKUP_RULES_RESOURCE,
  DATA_EXTRACTION_RULES_RESOURCE,
  SECURE_STORE_PREF_PATH,
} = require("../../plugins/with-android-backup-rules");

const SECURE_STORE_EXCLUDE = '<exclude domain="sharedpref" path="SecureStore"/>';

function excludeTags(xml: string): string[] {
  return xml.match(/<exclude[^>]*\/>/g) ?? [];
}

describe("Android 备份规则：保留默认范围，仅排除 SecureStore", () => {
  it("legacy（Android 11 及以下）只用 exclude，不用 include 收窄默认备份范围", () => {
    const xml = renderLegacyBackupRules();

    expect(xml).toContain("<full-backup-content>");
    expect(xml).toContain("</full-backup-content>");
    expect(xml).not.toContain("<include");
    expect(excludeTags(xml)).toEqual([SECURE_STORE_EXCLUDE]);
    expect(SECURE_STORE_PREF_PATH).toBe("SecureStore");
  });

  it("Android 12+ 同时覆盖云备份与换机迁移，且只排除 SecureStore", () => {
    const xml = renderDataExtractionRules();

    expect(xml).toContain("<cloud-backup>");
    expect(xml).toContain("<device-transfer>");
    expect(xml).not.toContain("<include");
    expect(excludeTags(xml)).toEqual([SECURE_STORE_EXCLUDE, SECURE_STORE_EXCLUDE]);
  });

  it("把两份规则写入 android/app/src/main/res/xml，文件名与 manifest 资源一致", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aichat-backup-rules-"));
    try {
      const resXmlDir = path.join(root, "app", "src", "main", "res", "xml");
      writeBackupRuleFiles(resXmlDir);

      const legacyPath = path.join(resXmlDir, `${BACKUP_RULES_RESOURCE}.xml`);
      const extractionPath = path.join(resXmlDir, `${DATA_EXTRACTION_RULES_RESOURCE}.xml`);
      expect(BACKUP_RULES_RESOURCE).toBe("aichat_backup_rules");
      expect(DATA_EXTRACTION_RULES_RESOURCE).toBe("aichat_data_extraction_rules");
      expect(fs.readFileSync(legacyPath, "utf8")).toBe(renderLegacyBackupRules());
      expect(fs.readFileSync(extractionPath, "utf8")).toBe(renderDataExtractionRules());
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("manifest 的 fullBackupContent / dataExtractionRules 指向本地规则，且重复执行幂等", () => {
    const manifest = { manifest: { application: [{ $: {} }] } };

    const once = applyBackupRulesManifest(manifest);
    const twice = applyBackupRulesManifest(once);

    expect(twice.manifest.application[0].$).toEqual({
      "android:fullBackupContent": "@xml/aichat_backup_rules",
      "android:dataExtractionRules": "@xml/aichat_data_extraction_rules",
    });
  });

  it("缺少 application 节点时显式失败，避免静默生成无备份规则的 Manifest", () => {
    expect(() => applyBackupRulesManifest({ manifest: {} })).toThrow();
  });

  it("app.json 关闭 expo-secure-store 自带备份规则，并在其后注册本地规则插件", () => {
    const appConfig = require("../../app.json");
    const plugins: unknown[] = appConfig.expo.plugins;

    const secureStoreIndex = plugins.findIndex((entry) =>
      Array.isArray(entry) ? entry[0] === "expo-secure-store" : entry === "expo-secure-store",
    );
    expect(secureStoreIndex).toBeGreaterThanOrEqual(0);

    const secureStoreEntry = plugins[secureStoreIndex];
    expect(Array.isArray(secureStoreEntry)).toBe(true);
    expect((secureStoreEntry as unknown[])[1]).toMatchObject({ configureAndroidBackup: false });

    const localRulesIndex = plugins.indexOf("./plugins/with-android-backup-rules");
    expect(localRulesIndex).toBeGreaterThan(secureStoreIndex);
  });
});
