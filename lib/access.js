let identityModule;

async function loadIdentity() {
  identityModule ??= import("../cursor/identity.js");
  return identityModule;
}

function ownerKey(identity) {
  const stage = identity.stage === "preview" ? "preview" : identity.stage === "production" ? "production" : "local";
  return `${stage}:${identity.sub}`;
}

async function requireViewer(req) {
  const { getIdentity } = await loadIdentity();
  const identity = await getIdentity(req);
  if (!identity.verified) {
    const err = new Error("Sign in to use Prebay.");
    err.status = 401;
    throw err;
  }
  return { identity, owner: ownerKey(identity) };
}

module.exports = { requireViewer, ownerKey };
