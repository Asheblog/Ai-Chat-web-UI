// 校验统一发布 vX.Y.Z Tag 与移动端 app.json / package.json 清单一致性
const appConfig = require("../app.json");
const packageJson = require("../package.json");
const {
  parseMobileReleaseTag,
  validateMobileManifestConsistency,
} = require("./mobile-release-metadata");

const metadata = validateMobileManifestConsistency(appConfig, packageJson);
const result = parseMobileReleaseTag(
  process.argv[2] ?? process.env.GITHUB_REF ?? "",
  metadata.version,
);

console.log(
  JSON.stringify({
    ...result,
    ...metadata,
  }),
);
