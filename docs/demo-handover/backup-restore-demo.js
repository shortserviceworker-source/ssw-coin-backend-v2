
// S.S.W COIN — DEMO ONLY backup/restore validation
// Creates a mock JSON package and validates it in dry-run mode.
// It NEVER connects to or writes into any database.
const crypto = require("node:crypto");
const fs = require("node:fs");

function stableJson(value) {
  return JSON.stringify(value, null, 2);
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function createDemoBackup() {
  const payload = {
    format: "ssw-demo-backup",
    version: 1,
    created_at: new Date().toISOString(),
    data_classification: "synthetic-demo-data",
    records: [
      { type: "demo_user", id: "demo-user-001", status: "sample" },
      { type: "demo_setting", id: "demo-setting-001", enabled: false }
    ]
  };
  const payloadText = stableJson(payload);
  return {
    manifest: {
      format: payload.format,
      version: payload.version,
      checksum_sha256: sha256(payloadText),
      restore_mode: "dry-run-only"
    },
    payload
  };
}

function validateBackupDryRun(bundle) {
  if (!bundle || !bundle.manifest || !bundle.payload) {
    return { ok: false, reason: "Backup package is incomplete." };
  }
  if (bundle.manifest.format !== "ssw-demo-backup" ||
      bundle.payload.format !== "ssw-demo-backup") {
    return { ok: false, reason: "Unsupported backup format." };
  }
  const actual = sha256(stableJson(bundle.payload));
  if (actual !== bundle.manifest.checksum_sha256) {
    return { ok: false, reason: "Checksum mismatch; package rejected." };
  }
  if (!Array.isArray(bundle.payload.records)) {
    return { ok: false, reason: "Records section is invalid." };
  }
  return {
    ok: true,
    dry_run: true,
    records_checked: bundle.payload.records.length,
    message: "Validation passed. No restore was performed."
  };
}

if (require.main === module) {
  const bundle = createDemoBackup();
  const file = "ssw-demo-backup.json";
  fs.writeFileSync(file, stableJson(bundle), "utf8");
  console.log(`DEMO ONLY: wrote ${file}.`);
  console.log(validateBackupDryRun(bundle));
  console.log("No database was accessed or changed.");
}

module.exports = { createDemoBackup, validateBackupDryRun };
