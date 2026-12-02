const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("@expo/config-plugins");

const BACKUP_RULES_RESOURCE = "aichat_backup_rules";
const DATA_EXTRACTION_RULES_RESOURCE = "aichat_data_extraction_rules";
// 与 expo-secure-store 的 SHARED_PREFERENCES_NAME 一致；Keystore 密钥不随备份，恢复后无法解密。
const SECURE_STORE_PREF_PATH = "SecureStore";

/**
 * Android 11 及以下的 Auto Backup 规则。
 *
 * 只写 exclude、不写 include：没有 include 时系统沿用默认范围（root / file / database / sharedpref），
 * 因此 AsyncStorage 的 RKStorage 数据库（服务器档案、偏好）仍会进入云备份；
 * 仅 SecureStore 被排除，避免换机恢复后拿到没有 Keystore 密钥的密文。
 *
 * expo-secure-store 自带的规则只 include sharedpref，会把数据库与文件排除在备份之外，
 * 所以 app.json 用 configureAndroidBackup:false 关掉它，由本插件接管。
 */
function renderLegacyBackupRules() {
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Android 11 及以下：保留默认备份范围，仅排除 SecureStore。 -->
<full-backup-content>
  <exclude domain="sharedpref" path="${SECURE_STORE_PREF_PATH}"/>
</full-backup-content>
`;
}

/**
 * Android 12+ 的 data extraction 规则：云备份（cloud-backup）与换机迁移（device-transfer）
 * 同样只排除 SecureStore。未声明 include，其余默认范围保持不变。
 */
function renderDataExtractionRules() {
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Android 12+：保留默认备份范围，仅排除 SecureStore。 -->
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="sharedpref" path="${SECURE_STORE_PREF_PATH}"/>
  </cloud-backup>
  <device-transfer>
    <exclude domain="sharedpref" path="${SECURE_STORE_PREF_PATH}"/>
  </device-transfer>
</data-extraction-rules>
`;
}

/** 让 Manifest 指向本地规则资源；重复执行保持同一结果。 */
function applyBackupRulesManifest(manifest) {
  const app = manifest?.manifest?.application?.[0];
  if (!app) {
    throw new Error("with-android-backup-rules: 无法定位 AndroidManifest 的 application 节点");
  }

  app.$ = app.$ ?? {};
  app.$["android:fullBackupContent"] = `@xml/${BACKUP_RULES_RESOURCE}`;
  app.$["android:dataExtractionRules"] = `@xml/${DATA_EXTRACTION_RULES_RESOURCE}`;
  return manifest;
}

/** 写入两套规则文件；目录不存在时创建（prebuild 后 app/src/main/res/xml 已存在）。 */
function writeBackupRuleFiles(resXmlDir) {
  fs.mkdirSync(resXmlDir, { recursive: true });
  fs.writeFileSync(
    path.join(resXmlDir, `${BACKUP_RULES_RESOURCE}.xml`),
    renderLegacyBackupRules(),
    "utf8",
  );
  fs.writeFileSync(
    path.join(resXmlDir, `${DATA_EXTRACTION_RULES_RESOURCE}.xml`),
    renderDataExtractionRules(),
    "utf8",
  );
}

function withAndroidBackupRules(config) {
  config = withAndroidManifest(config, (manifestConfig) => {
    manifestConfig.modResults = applyBackupRulesManifest(manifestConfig.modResults);
    return manifestConfig;
  });

  return withDangerousMod(config, [
    "android",
    async (modConfig) => {
      writeBackupRuleFiles(
        path.join(modConfig.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml"),
      );
      return modConfig;
    },
  ]);
}

module.exports = withAndroidBackupRules;
module.exports.withAndroidBackupRules = withAndroidBackupRules;
module.exports.applyBackupRulesManifest = applyBackupRulesManifest;
module.exports.renderLegacyBackupRules = renderLegacyBackupRules;
module.exports.renderDataExtractionRules = renderDataExtractionRules;
module.exports.writeBackupRuleFiles = writeBackupRuleFiles;
module.exports.BACKUP_RULES_RESOURCE = BACKUP_RULES_RESOURCE;
module.exports.DATA_EXTRACTION_RULES_RESOURCE = DATA_EXTRACTION_RULES_RESOURCE;
module.exports.SECURE_STORE_PREF_PATH = SECURE_STORE_PREF_PATH;
