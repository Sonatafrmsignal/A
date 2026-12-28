let identityModule;

async function loadIdentity() {
  identityModule ??= import("../cursor/identity.js");
  return identityModule;
}

function ownerKey(identity) {
  const sub = String(identity?.sub || "").trim();
  if (!sub) return "";
  const stage = identity.stage === "preview" ? "preview" : identity.stage === "production" ? "production" : "local";
  return `${stage}:${sub}`;
}

async function requireViewer(req) {
  const { getIdentity } = await loadIdentity();
  const identity = await getIdentity(req);
  const owner = ownerKey(identity);
  if (!identity.verified || !owner) {
    const err = new Error("Sign in to use Prebay.");
    err.status = 401;
    throw err;
  }
  return { identity, owner };
}

module.exports = { requireViewer, ownerKey };
