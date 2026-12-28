const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ebayApiRoot, ebayEnv, hasBrowseKeys, present, setting } = require("./config");
const { sql, useDatabase } = require("./db");

let sessionCache = null;

const SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
].join(" ");

const pendingStates = new Map();

function dataDir() {
  return process.env.SHELF_LIFE_DATA || path.join(__dirname, "..", "data");
}

function sessionFile() {
  return path.join(dataDir(), "ebay-oauth.json");
}

function readSession() {
  if (useDatabase()) return sessionCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionFile(), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function loadSession() {
  if (!useDatabase()) return readSession();
  const rows = await sql("select body from oauth_session where id = 1");
  const body = rows[0] ? rows[0].body : null;
  sessionCache = body && typeof body === "object" ? body : null;
  return sessionCache;
}

async function writeSession(session) {
  if (useDatabase()) {
    sessionCache = session;
    await sql(
      "insert into oauth_session (id, body) values (1, $1::jsonb) on conflict (id) do update set body = excluded.body",
      [JSON.stringify(session)],
    );
    return;
  }
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(sessionFile(), JSON.stringify(session, null, 2));
}

async function clearSession() {
  if (useDatabase()) {
    sessionCache = null;
    await sql("delete from oauth_session where id = 1");
    return;
  }
  fs.rmSync(sessionFile(), { force: true });
}

function hasOAuthSession() {
  const session = readSession();
  return Boolean(session && (session.refreshToken || session.accessToken));
}

function oauthReady() {
  return hasBrowseKeys() && present("EBAY_RUNAME");
}

function authHost() {
  return ebayEnv() === "sandbox" ? "https://auth.sandbox.ebay.com" : "https://auth.ebay.com";
}

function missingOAuthSetup() {
  const missing = [];
  if (!present("EBAY_CLIENT_ID")) missing.push("EBAY_CLIENT_ID");
  if (!present("EBAY_CLIENT_SECRET")) missing.push("EBAY_CLIENT_SECRET");
  if (!present("EBAY_RUNAME")) missing.push("EBAY_RUNAME");
  return missing;
}

function createAuthorizeUrl() {
  if (!oauthReady()) {
    const err = new Error("eBay sign-in needs the client ID, client secret, and RuName. Add them in eBay settings.");
    err.status = 400;
    throw err;
  }
  const state = crypto.randomBytes(16).toString("hex");
  pendingStates.set(state, Date.now() + 10 * 60 * 1000);
  const url = new URL(`${authHost()}/oauth2/authorize`);
  url.searchParams.set("client_id", setting("EBAY_CLIENT_ID"));
  url.searchParams.set("redirect_uri", setting("EBAY_RUNAME"));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPES);
  url.searchParams.set("state", state);
  return url.toString();
}

function consumeState(state) {
  const expiresAt = pendingStates.get(state);
  pendingStates.delete(state);
  return Boolean(expiresAt && expiresAt > Date.now());
}

function basicAuth() {
  return Buffer.from(`${setting("EBAY_CLIENT_ID")}:${setting("EBAY_CLIENT_SECRET")}`).toString("base64");
}

async function tokenRequest(body) {
  const res = await fetch(`${ebayApiRoot()}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth()}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const err = new Error(json.error_description || json.error || "eBay sign-in failed");
    err.status = 502;
    throw err;
  }
  return json;
}

function sessionFromTokenResponse(json, previousRefreshToken) {
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token || previousRefreshToken || "",
    expiresAt: Date.now() + Math.max(60, Number(json.expires_in) || 7200) * 1000 - 60000,
    connectedAt: new Date().toISOString(),
  };
}

async function exchangeCode(code) {
  const json = await tokenRequest(
    "grant_type=authorization_code&code=" +
      encodeURIComponent(code) +
      "&redirect_uri=" +
      encodeURIComponent(setting("EBAY_RUNAME"))
  );
  const session = sessionFromTokenResponse(json);
  await writeSession(session);
  return session;
}

async function refreshSession(session) {
  if (!session?.refreshToken) {
    const err = new Error("eBay account is not connected");
    err.status = 400;
    throw err;
  }
  const json = await tokenRequest(
    "grant_type=refresh_token&refresh_token=" +
      encodeURIComponent(session.refreshToken) +
      "&scope=" +
      encodeURIComponent(SCOPES)
  );
  const next = sessionFromTokenResponse(json, session.refreshToken);
  await writeSession(next);
  return next;
}

async function getConnectedAccessToken() {
  const session = readSession();
  if (!session) return null;
  if (session.accessToken && session.expiresAt > Date.now()) return session.accessToken;
  const refreshed = await refreshSession(session);
  return refreshed.accessToken;
}

module.exports = {
  SCOPES,
  clearSession,
  loadSession,
  consumeState,
  createAuthorizeUrl,
  exchangeCode,
  getConnectedAccessToken,
  hasOAuthSession,
  missingOAuthSetup,
  oauthReady,
  readSession,
};
