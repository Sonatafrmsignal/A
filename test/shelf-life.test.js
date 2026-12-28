const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createServer } = require("../server");
const { listingXml, medianAskingPrice } = require("../lib/ebay");
const { localIdentify, usefulFilename } = require("../lib/identify");
const { ownerDataDir, publicAppSettings, saveAppSettings } = require("../lib/config");
const { runWithOwner } = require("../lib/context");
const { createDraft, listDrafts, getDraft } = require("../lib/store");

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const TEST_OWNER = "production:user:dev";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function json(port, pathname, options) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, options);
  const body = await res.json();
  return { res, body };
}

function testOwnerDir() {
  return ownerDataDir(TEST_OWNER);
}

async function saveTestSettings(patch) {
  return runWithOwner(TEST_OWNER, () => saveAppSettings(patch));
}

describe("Prebay backend", () => {
  let server;
  let port;
  let dataDir;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-life-"));
    process.env.SHELF_LIFE_DATA = dataDir;
    delete process.env.EBAY_CLIENT_ID;
    delete process.env.EBAY_CLIENT_SECRET;
    delete process.env.EBAY_RUNAME;
    delete process.env.EBAY_USER_TOKEN;
    delete process.env.EBAY_REFRESH_TOKEN;
    delete process.env.EBAY_CATEGORY_ID;
    delete process.env.EBAY_POSTAL_CODE;
    server = createServer();
    port = await listen(server);
  });

  after(async () => {
    await close(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("keeps health public and hello working for a signed-in viewer", async () => {
    const health = await json(port, "/api/health");
    assert.equal(health.res.status, 200);
    assert.equal(health.body.ok, true);
    const hello = await json(port, "/api/hello?name=Mia");
    assert.equal(hello.body.message, "Hello, Mia");
  });

  it("requires sign-in for every API route except health and for the eBay callback", async () => {
    process.env.CURSOR_APP_ID = "prebay-test-app";
    try {
      const health = await json(port, "/api/health");
      assert.equal(health.res.status, 200);
      assert.equal(health.body.ok, true);

      for (const pathname of ["/api/hello", "/api/status", "/api/settings", "/api/drafts", "/api/ebay/connect"]) {
        const denied = await json(port, pathname);
        assert.equal(denied.res.status, 401, pathname);
      }

      const research = await json(port, "/api/research", { method: "POST" });
      assert.equal(research.res.status, 401);

      const callback = await fetch(`http://127.0.0.1:${port}/auth/ebay/callback?code=abc&state=bad`, {
        redirect: "manual",
      });
      assert.equal(callback.status, 401);
    } finally {
      delete process.env.CURSOR_APP_ID;
    }
  });

  it("researches without keys, creates an owned draft, and does not invent prices", async () => {
    const form = new FormData();
    form.append("hint", "Blue ceramic mug");
    form.append("photos", new Blob([PNG], { type: "image/png" }), "mug.png");
    const research = await json(port, "/api/research", { method: "POST", body: form });
    assert.equal(research.res.status, 200);
    assert.equal(research.body.identification.label, "Blue ceramic mug");
    assert.equal(research.body.research.status, "unavailable");
    assert.match(research.body.research.message, /Asking prices unavailable until eBay keys are set/);
    assert.deepEqual(research.body.research.comparables, []);
    assert.equal(research.body.research.suggestedPrice, null);
    assert.equal(research.body.draft.askingPrice, null);
    assert.equal(research.body.draft.title, "Blue ceramic mug");
    assert.equal(research.body.draft.description.includes("Blue ceramic mug"), true);
    assert.equal(research.body.draft.research.status, "unavailable");
    assert.equal(research.body.draft.photos.length, 1);
    assert.equal(research.body.draft.photos[0].role, "research");
    assert.equal(research.body.draft.photoStage, "research");

    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "drafts.json"), "utf8"));
    assert.equal(stored[0].title, "Blue ceramic mug");
    assert.equal(stored[0].owner, TEST_OWNER);
    assert.equal(typeof stored[0].description, "string");
    assert.equal(stored[0].research.status, "unavailable");
    assert.equal(stored[0].photos[0].role, "research");
    assert.equal("soldPrice" in stored[0], false);

    const drafts = await json(port, "/api/drafts");
    assert.equal(drafts.body.drafts.length, 1);
    assert.equal(drafts.body.drafts[0].id, research.body.draft.id);
  });

  it("hides unowned drafts and refuses to create a draft without an owner", async () => {
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "drafts.json"), "utf8"));
    stored.push({
      id: "unowned-draft",
      title: "Shared leftover",
      description: "Should stay hidden",
      photos: [],
      updatedAt: new Date().toISOString(),
    });
    fs.writeFileSync(path.join(dataDir, "drafts.json"), JSON.stringify(stored, null, 2));

    const drafts = await json(port, "/api/drafts");
    assert.equal(drafts.body.drafts.some((draft) => draft.id === "unowned-draft"), false);

    const hidden = await json(port, "/api/drafts/unowned-draft");
    assert.equal(hidden.res.status, 404);

    await assert.rejects(() => createDraft({ title: "No owner" }), /Draft owner is required/);
    assert.equal(await getDraft("unowned-draft", TEST_OWNER), null);
    const listed = await listDrafts(TEST_OWNER);
    assert.equal(listed.some((draft) => draft.id === "unowned-draft"), false);
  });

  it("stores replacement listing photos and waits on seller keys", async () => {
    const drafts = await json(port, "/api/drafts");
    const id = drafts.body.drafts[0].id;
    const earlyPublish = await json(port, `/api/drafts/${id}/publish`, { method: "POST" });
    assert.equal(earlyPublish.res.status, 400);
    assert.match(earlyPublish.body.error, /real listing photos/);

    const form = new FormData();
    form.append("photos", new Blob([PNG], { type: "image/png" }), "real-listing.png");
    const photos = await json(port, `/api/drafts/${id}/photos`, { method: "POST", body: form });
    assert.equal(photos.res.status, 200);
    assert.equal(photos.body.draft.listingPhotos.length, 1);
    assert.equal(photos.body.draft.photos[0].role, "listing");
    assert.equal(photos.body.draft.photoStage, "listing");

    const photoRes = await fetch(`http://127.0.0.1:${port}${photos.body.draft.listingPhotos[0].url}`);
    assert.equal(photoRes.status, 200);

    const published = await json(port, `/api/drafts/${id}/publish`, { method: "POST" });
    assert.equal(published.res.status, 200);
    assert.equal(published.body.draft.publish.status, "waiting_for_keys");
    assert.match(published.body.draft.publish.message, /waiting for the eBay account to be connected/);
    assert.equal(published.body.draft.publish.listingId, null);
    assert.equal(published.body.draft.listingPhotos.length, 1);
  });

  it("reports eBay sign-in as unavailable until application keys and RuName are set", async () => {
    const status = await json(port, "/api/status");
    assert.equal(status.body.oauthConnected, false);
    assert.equal(status.body.oauthReady, false);
    assert.deepEqual(status.body.missingOAuthSetup, [
      "EBAY_CLIENT_ID",
      "EBAY_CLIENT_SECRET",
      "EBAY_RUNAME",
    ]);

    const connect = await json(port, "/api/ebay/connect");
    assert.equal(connect.res.status, 400);
    assert.match(connect.body.error, /client ID/);
  });

  it("does not use or expose shared environment eBay credentials", async () => {
    process.env.EBAY_CLIENT_ID = "shared-client";
    process.env.EBAY_CLIENT_SECRET = "shared-secret";
    process.env.EBAY_RUNAME = "Shared-RuName";
    process.env.EBAY_CATEGORY_ID = "11111";
    process.env.EBAY_POSTAL_CODE = "9999";
    try {
      const settings = await json(port, "/api/settings");
      assert.equal(settings.res.status, 200);
      assert.equal(settings.body.clientId, "");
      assert.equal(settings.body.runame, "");
      assert.equal(settings.body.categoryId, "");
      assert.equal(settings.body.postalCode, "");
      assert.equal(settings.body.clientSecretSet, false);
      const payload = JSON.stringify(settings.body);
      assert.equal(payload.includes("shared-client"), false);
      assert.equal(payload.includes("shared-secret"), false);
      assert.equal(payload.includes("Shared-RuName"), false);
      assert.equal(payload.includes("11111"), false);
      assert.equal(payload.includes("9999"), false);

      const status = await json(port, "/api/status");
      assert.equal(status.body.oauthReady, false);
      assert.equal(status.body.browse, false);

      const connect = await json(port, "/api/ebay/connect");
      assert.equal(connect.res.status, 400);
    } finally {
      delete process.env.EBAY_CLIENT_ID;
      delete process.env.EBAY_CLIENT_SECRET;
      delete process.env.EBAY_RUNAME;
      delete process.env.EBAY_CATEGORY_ID;
      delete process.env.EBAY_POSTAL_CODE;
    }
  });

  it("starts eBay OAuth with the signed-in user's RuName and keeps the callback on Prebay", async () => {
    const saved = await json(port, "/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        EBAY_CLIENT_ID: "shelf-life-client",
        EBAY_CLIENT_SECRET: "shelf-life-secret",
        EBAY_RUNAME: "ShelfLife-RuName",
        EBAY_ENV: "production",
      }),
    });
    assert.equal(saved.res.status, 200);
    try {
      const connect = await json(port, "/api/ebay/connect");
      assert.equal(connect.res.status, 200);
      const authorize = new URL(connect.body.url);
      assert.equal(authorize.origin, "https://auth.ebay.com");
      assert.equal(authorize.searchParams.get("client_id"), "shelf-life-client");
      assert.equal(authorize.searchParams.get("redirect_uri"), "ShelfLife-RuName");
      assert.equal(authorize.searchParams.get("response_type"), "code");
      assert.match(authorize.searchParams.get("scope"), /sell\.inventory/);
      assert.ok(authorize.searchParams.get("state"));

      const callback = await fetch(`http://127.0.0.1:${port}/auth/ebay/callback?code=abc&state=bad`, {
        redirect: "manual",
      });
      assert.equal(callback.status, 302);
      assert.equal(callback.headers.get("location"), "/?ebay=error");
    } finally {
      fs.rmSync(path.join(testOwnerDir(), "app-settings.json"), { force: true });
    }
  });

  it("treats a saved OAuth session as a connected seller account for that user only", async () => {
    fs.mkdirSync(testOwnerDir(), { recursive: true });
    fs.writeFileSync(
      path.join(testOwnerDir(), "ebay-oauth.json"),
      JSON.stringify({
        accessToken: "v^1.1#connected",
        refreshToken: "refresh-token",
        expiresAt: Date.now() + 60_000,
      })
    );
    const status = await json(port, "/api/status");
    assert.equal(status.body.oauthConnected, true);
    assert.equal(status.body.seller, true);

    const disconnected = await json(port, "/api/ebay/disconnect", { method: "POST" });
    assert.equal(disconnected.res.status, 200);
    assert.equal(disconnected.body.oauthConnected, false);
  });

  it("omits Auth'n'Auth credentials from a live listing request that uses an OAuth token", async () => {
    await saveTestSettings({
      EBAY_CATEGORY_ID: "12345",
      EBAY_POSTAL_CODE: "3000",
    });
    try {
      const xml = await runWithOwner(TEST_OWNER, () =>
        listingXml({
          draft: {
            title: "Blue ceramic mug",
            description: "A mug",
            askingPrice: { value: "20.00", currency: "AUD" },
          },
          pictureUrls: ["https://i.ebayimg.com/example.jpg"],
          userToken: "v^1.1#oauth-token",
        })
      );
      assert.equal(xml.includes("RequesterCredentials"), false);
      assert.equal(xml.includes("AddFixedPriceItemRequest"), true);
      assert.equal(xml.includes("Blue ceramic mug"), true);
      assert.equal(xml.includes("https://i.ebayimg.com/example.jpg"), true);
      assert.equal(xml.includes("12345"), true);
      assert.equal(xml.includes("3000"), true);
    } finally {
      fs.rmSync(path.join(testOwnerDir(), "app-settings.json"), { force: true });
    }
  });

  it("saves eBay settings for the current user and does not return the client secret", async () => {
    const saved = await json(port, "/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        EBAY_CLIENT_ID: "prebay-client",
        EBAY_CLIENT_SECRET: "prebay-secret",
        EBAY_RUNAME: "Prebay-RuName",
        EBAY_CATEGORY_ID: "98765",
        EBAY_POSTAL_CODE: "3000",
        EBAY_ENV: "sandbox",
      }),
    });
    assert.equal(saved.res.status, 200);
    assert.equal(saved.body.settings.clientId, "prebay-client");
    assert.equal(saved.body.settings.clientSecretSet, true);
    assert.equal(JSON.stringify(saved.body).includes("prebay-secret"), false);
    assert.equal(saved.body.settings.runame, "Prebay-RuName");
    assert.equal(saved.body.settings.categoryId, "98765");
    assert.equal(saved.body.settings.postalCode, "3000");
    assert.equal(saved.body.settings.ebayEnv, "sandbox");
    assert.deepEqual(saved.body.settings.missing, []);
    assert.equal(saved.body.status.oauthReady, true);
    assert.equal(saved.body.status.ebayEnv, "sandbox");

    const connect = await json(port, "/api/ebay/connect");
    assert.equal(connect.res.status, 200);
    const authorize = new URL(connect.body.url);
    assert.equal(authorize.origin, "https://auth.sandbox.ebay.com");
    assert.equal(authorize.searchParams.get("client_id"), "prebay-client");
    assert.equal(authorize.searchParams.get("redirect_uri"), "Prebay-RuName");

    const otherUser = await runWithOwner("production:user:other", () => publicAppSettings());
    assert.equal(otherUser.clientId, "");
    assert.equal(otherUser.clientSecretSet, false);
    assert.equal(otherUser.runame, "");

    fs.rmSync(path.join(testOwnerDir(), "app-settings.json"), { force: true });
  });

  it("runs eBay image search and keyword search together", async () => {
    await saveTestSettings({
      EBAY_CLIENT_ID: "shelf-life-client",
      EBAY_CLIENT_SECRET: "shelf-life-secret",
    });
    const originalFetch = global.fetch;
    let active = 0;
    let maxActive = 0;
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes("/identity/v1/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "app-token", expires_in: 7200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
      return new Response(JSON.stringify({ itemSummaries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const { lookupActiveAskingPrices } = require("../lib/ebay");
      const result = await runWithOwner(TEST_OWNER, () =>
        lookupActiveAskingPrices({
          query: "blue mug",
          photo: { data: PNG, contentType: "image/png" },
        })
      );
      assert.equal(result.status, "empty");
      assert.equal(maxActive, 2);
    } finally {
      global.fetch = originalFetch;
      fs.rmSync(path.join(testOwnerDir(), "app-settings.json"), { force: true });
    }
  });

  it("computes a suggested price from active asking prices only", () => {
    const median = medianAskingPrice([
      { askingPrice: { value: "10.00", currency: "AUD" } },
      { askingPrice: { value: "20.00", currency: "AUD" } },
      { askingPrice: { value: "30.00", currency: "AUD" } },
    ]);
    assert.deepEqual(median, { value: "20.00", currency: "AUD" });
  });

  it("identifies locally from a hint or useful filename", () => {
    assert.equal(usefulFilename("IMG_1234.jpg"), "");
    const identified = localIdentify(
      [{ filename: "IMG_1234.jpg", contentType: "image/png", data: PNG }],
      "Desk lamp"
    );
    assert.equal(identified.label, "Desk lamp");
    assert.equal(identified.source, "local-hint");
  });
});

describe("source constraints", () => {
  it("does not include closed price sources", () => {
    const root = path.join(__dirname, "..");
    const files = [];
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "data" || entry.name === "test") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(full);
      }
    }
    walk(root);
    const banned = [
      "findCompletedItems",
      "Marketplace Insights",
      "Terapeak",
      "sold price",
      "sold comps",
      "completed listings",
    ];
    for (const file of files) {
      if (!/\.(js|html|md|json|example)$/.test(file) && path.basename(file) !== ".env.example") continue;
      const text = fs.readFileSync(file, "utf8");
      for (const phrase of banned) {
        assert.equal(text.includes(phrase), false, `${path.relative(root, file)} contains ${phrase}`);
      }
    }
  });
});
