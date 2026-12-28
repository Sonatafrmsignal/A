const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ebayApiRoot, ebayEnv, hasBrowseKeys, ownerDataDir, present, setting } = require("./config");
const { sql, useDatabase } = require("./db");
const { currentOwner, requireOwner } = require("./context");

const sessionByOwner = new Map();

const SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
].join(" ");

const pendingStates = new Map();

function sessionFile(owner) {
  return path.join(ownerDataDir(owner), "ebay-oauth.json");
}

function readSession() {
  const owner = currentOwner();
  if (!owner) return null;
  if (useDatabase()) return sessionByOwner.get(owner) || null;
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionFile(owner), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function loadSession(owner = currentOwner()) {
  const key = String(owner || "").trim();
  if (!key) return null;
  if (!useDatabase()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionFile(key), "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  const rows = await sql("select body from user_oauth_session where owner = $1", [key]);
  const body = rows[0] ? rows[0].body : null;
  const session = body && typeof body === "object" ? body : null;
  if (session) sessionByOwner.set(key, session);
  else sessionByOwner.delete(key);
  return session;
}

async function writeSession(session) {
  const owner = requireOwner();
  if (useDatabase()) {
    sessionByOwner.set(owner, session);
    await sql(
      "insert into user_oauth_session (owner, body) values ($1, $2::jsonb) on conflict (owner) do update set body = excluded.body",
      [owner, JSON.stringify(session)],
    );
    return;
  }
  fs.mkdirSync(ownerDataDir(owner), { recursive: true });
  fs.writeFileSync(sessionFile(owner), JSON.stringify(session, null, 2), { mode: 0o600 });
}

async function clearSession() {
  const owner = requireOwner();
  if (useDatabase()) {
    sessionByOwner.delete(owner);
    await sql("delete from user_oauth_session where owner = $1", [owner]);
    return;
  }
  fs.rmSync(sessionFile(owner), { force: true });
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
  const owner = requireOwner();
  if (!oauthReady()) {
    const err = new Error("eBay sign-in needs the client ID, client secret, and RuName. Add them in eBay settings.");
    err.status = 400;
    throw err;
  }
  const state = crypto.randomBytes(16).toString("hex");
  pendingStates.set(state, { owner, expiresAt: Date.now() + 10 * 60 * 1000 });
  const url = new URL(`${authHost()}/oauth2/authorize`);
  url.searchParams.set("client_id", setting("EBAY_CLIENT_ID"));
  url.searchParams.set("redirect_uri", setting("EBAY_RUNAME"));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPES);
  url.searchParams.set("state", state);
  return url.toString();
}

function consumeState(state) {
  const pending = pendingStates.get(state);
  pendingStates.delete(state);
  const owner = currentOwner();
  return Boolean(pending && pending.expiresAt > Date.now() && pending.owner && pending.owner === owner);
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
  requireOwner();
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
