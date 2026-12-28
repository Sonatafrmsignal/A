const fs = require("fs");
const path = require("path");
const { sql, useDatabase } = require("./db");

let savedCache = null;

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") {
      process.env[key] = value;
    }
  }
}

loadDotEnv(path.join(__dirname, "..", ".env"));

const APP_SETTING_KEYS = [
  "EBAY_CLIENT_ID",
  "EBAY_CLIENT_SECRET",
  "EBAY_RUNAME",
  "EBAY_CATEGORY_ID",
  "EBAY_POSTAL_CODE",
  "EBAY_ENV",
];

function settingsFile() {
  const dir = process.env.SHELF_LIFE_DATA || path.join(__dirname, "..", "data");
  return path.join(dir, "app-settings.json");
}

function readSavedSettings() {
  if (useDatabase()) return savedCache || {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    if (!parsed || typeof parsed !== "object") return {};
    return parsed;
  } catch {
    return {};
  }
}

async function loadSavedSettings() {
  if (!useDatabase()) return readSavedSettings();
  const rows = await sql("select key, value from app_settings");
  const next = {};
  for (const row of rows) next[row.key] = row.value;
  savedCache = next;
  return next;
}

function setting(name) {
  const saved = String(readSavedSettings()[name] || "").trim();
  if (saved) return saved;
  return String(process.env[name] || "").trim();
}

function present(name) {
  return Boolean(setting(name));
}

async function saveAppSettings(patch) {
  const next = { ...readSavedSettings() };
  for (const key of APP_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const value = String(patch[key] || "").trim();
    if (!value) continue;
    if (key === "EBAY_ENV") {
      next[key] = value.toLowerCase() === "sandbox" ? "sandbox" : "production";
    } else {
      next[key] = value;
    }
  }
  if (useDatabase()) {
    for (const key of APP_SETTING_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
      await sql(
        "insert into app_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value",
        [key, String(next[key])],
      );
    }
    savedCache = next;
    return publicAppSettings();
  }
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  return publicAppSettings();
}

function missingSetup() {
  const missing = [];
  if (!present("EBAY_CLIENT_ID")) missing.push({ key: "EBAY_CLIENT_ID", label: "Client ID" });
  if (!present("EBAY_CLIENT_SECRET")) missing.push({ key: "EBAY_CLIENT_SECRET", label: "Client secret" });
  if (!present("EBAY_RUNAME")) missing.push({ key: "EBAY_RUNAME", label: "RuName" });
  if (!present("EBAY_CATEGORY_ID")) missing.push({ key: "EBAY_CATEGORY_ID", label: "Category ID" });
  if (!present("EBAY_POSTAL_CODE")) missing.push({ key: "EBAY_POSTAL_CODE", label: "Postal code" });
  return missing;
}

function publicAppSettings() {
  return {
    ebayEnv: ebayEnv(),
    clientId: setting("EBAY_CLIENT_ID"),
    clientIdSet: present("EBAY_CLIENT_ID"),
    clientSecretSet: present("EBAY_CLIENT_SECRET"),
    runame: setting("EBAY_RUNAME"),
    runameSet: present("EBAY_RUNAME"),
    categoryId: setting("EBAY_CATEGORY_ID"),
    categoryIdSet: present("EBAY_CATEGORY_ID"),
    postalCode: setting("EBAY_POSTAL_CODE"),
    postalCodeSet: present("EBAY_POSTAL_CODE"),
    missing: missingSetup(),
  };
}

function ebayEnv() {
  return setting("EBAY_ENV").toLowerCase() === "sandbox" ? "sandbox" : "production";
}

function ebayApiRoot() {
  return ebayEnv() === "sandbox" ? "https://api.sandbox.ebay.com" : "https://api.ebay.com";
}

function ebayMediaRoot() {
  return ebayEnv() === "sandbox"
    ? "https://apim.sandbox.ebay.com"
    : "https://apim.ebay.com";
}

function marketplaceId() {
  return String(process.env.EBAY_MARKETPLACE_ID || "EBAY_AU").trim() || "EBAY_AU";
}

function marketplaceMeta() {
  const id = marketplaceId();
  const table = {
    EBAY_AU: { siteId: "15", site: "Australia", country: "AU", currency: "AUD", shipping: "AU_Regular" },
    EBAY_US: { siteId: "0", site: "US", country: "US", currency: "USD", shipping: "USPSPriority" },
    EBAY_GB: { siteId: "3", site: "UK", country: "GB", currency: "GBP", shipping: "UK_RoyalMailSecondClassStandard" },
    EBAY_CA: { siteId: "2", site: "Canada", country: "CA", currency: "CAD", shipping: "CA_PostRegularParcel" },
  };
  return table[id] || table.EBAY_AU;
}

function hasBrowseKeys() {
  return present("EBAY_CLIENT_ID") && present("EBAY_CLIENT_SECRET");
}

function hasVisionKeys() {
  return (
    present("OPENAI_API_KEY") ||
    present("XAI_API_KEY") ||
    present("GEMINI_API_KEY") ||
    present("GOOGLE_API_KEY") ||
    present("ANTHROPIC_API_KEY")
  );
}

function hasSellerToken() {
  if (present("EBAY_USER_TOKEN") || present("EBAY_REFRESH_TOKEN")) return true;
  const { hasOAuthSession } = require("./oauth");
  return hasOAuthSession();
}

function hasSellerPublishConfig() {
  return hasBrowseKeys() && hasSellerToken() && present("EBAY_CATEGORY_ID") && present("EBAY_POSTAL_CODE");
}

function credentialStatus() {
  const { hasOAuthSession, missingOAuthSetup, oauthReady } = require("./oauth");
  return {
    browse: hasBrowseKeys(),
    vision: hasVisionKeys(),
    seller: hasSellerToken(),
    oauthConnected: hasOAuthSession(),
    oauthReady: oauthReady(),
    missingOAuthSetup: missingOAuthSetup(),
    missingSetup: missingSetup(),
    publishReady: hasSellerPublishConfig(),
    marketplaceId: marketplaceId(),
    ebayEnv: ebayEnv(),
  };
}

module.exports = {
  setting,
  present,
  loadSavedSettings,
  saveAppSettings,
  publicAppSettings,
  missingSetup,
  ebayEnv,
  ebayApiRoot,
  ebayMediaRoot,
  marketplaceId,
  marketplaceMeta,
  hasBrowseKeys,
  hasVisionKeys,
  hasSellerToken,
  hasSellerPublishConfig,
  credentialStatus,
};
