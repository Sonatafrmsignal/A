const { AsyncLocalStorage } = require("async_hooks");

const storage = new AsyncLocalStorage();

function runWithOwner(owner, fn) {
  const key = String(owner || "").trim();
  if (!key) {
    const err = new Error("Sign in to use Prebay.");
    err.status = 401;
    throw err;
  }
  return storage.run({ owner: key }, fn);
}

function currentOwner() {
  return storage.getStore()?.owner || "";
}

function requireOwner() {
  const owner = currentOwner();
  if (!owner) {
    const err = new Error("Sign in to use Prebay.");
    err.status = 401;
    throw err;
  }
  return owner;
}

module.exports = {
  runWithOwner,
  currentOwner,
  requireOwner,
};
