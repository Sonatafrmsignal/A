const http = require("http");
const fs = require("fs");
const path = require("path");
const { credentialStatus, publicAppSettings, saveAppSettings, loadSavedSettings } = require("./lib/config");
const {
  sendJson,
  sendFile,
  readBody,
  parseJsonBody,
  parseMultipart,
  contentTypeFor,
} = require("./lib/http-util");
const {
  listDrafts,
  getDraft,
  publicDraft,
  updateDraft,
  replaceListingPhotos,
  listingPhotoPath,
  listingPhotoBuffers,
  saveDraft,
} = require("./lib/store");
const { researchAndDraft } = require("./lib/research");
const { publishLiveListing, clearEbayTokenCache } = require("./lib/ebay");
const { requireViewer } = require("./lib/access");
const { runWithOwner } = require("./lib/context");
const {
  clearSession,
  loadSession,
  consumeState,
  createAuthorizeUrl,
  exchangeCode,
  oauthReady,
} = require("./lib/oauth");

async function withViewer(req, fn) {
  const viewer = await requireViewer(req);
  await loadSavedSettings(viewer.owner);
  await loadSession(viewer.owner);
  return runWithOwner(viewer.owner, () => fn(viewer));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

function imageFiles(files) {
  return files.filter((file) => {
    if (!file.data || !file.data.length) return false;
    if (!file.contentType || file.contentType === "application/octet-stream") return true;
    return file.contentType.startsWith("image/");
  });
}

async function readPhotos(req) {
  const contentType = req.headers["content-type"] || "";
  const buffer = await readBody(req);
  if (contentType.includes("multipart/form-data")) {
    const parsed = parseMultipart(buffer, contentType);
    return {
      hint: parsed.fields.hint || "",
      photos: imageFiles(parsed.files),
    };
  }
  const json = parseJsonBody(buffer);
  const photos = Array.isArray(json.photos)
    ? json.photos.map((photo) => ({
        filename: photo.name || photo.filename || "photo.jpg",
        contentType: photo.type || photo.contentType || "image/jpeg",
        data: Buffer.from(String(photo.data || "").replace(/^data:[^;]+;base64,/, ""), "base64"),
      }))
    : [];
  return { hint: json.hint || "", photos: imageFiles(photos) };
}

function matchDraftRoute(pathname) {
  const photoMatch = /^\/api\/drafts\/([^/]+)\/photos\/([^/]+)$/.exec(pathname);
  if (photoMatch) return { id: decodeURIComponent(photoMatch[1]), photoId: decodeURIComponent(photoMatch[2]), kind: "photo" };
  const photosMatch = /^\/api\/drafts\/([^/]+)\/photos$/.exec(pathname);
  if (photosMatch) return { id: decodeURIComponent(photosMatch[1]), kind: "photos" };
  const publishMatch = /^\/api\/drafts\/([^/]+)\/publish$/.exec(pathname);
  if (publishMatch) return { id: decodeURIComponent(publishMatch[1]), kind: "publish" };
  const draftMatch = /^\/api\/drafts\/([^/]+)$/.exec(pathname);
  if (draftMatch) return { id: decodeURIComponent(draftMatch[1]), kind: "draft" };
  return null;
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      service: "prebay",
      time: new Date().toISOString(),
    });
    return true;
  }

  return withViewer(req, async ({ owner }) => {
    if (req.method === "GET" && url.pathname === "/api/hello") {
      const name = url.searchParams.get("name") || "Mia";
      sendJson(res, 200, { message: `Hello, ${name}` });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      sendJson(res, 200, credentialStatus());
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/settings") {
      sendJson(res, 200, publicAppSettings());
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/settings") {
      const body = parseJsonBody(await readBody(req, 64 * 1024));
      const saved = await saveAppSettings(body || {});
      clearEbayTokenCache();
      sendJson(res, 200, { settings: saved, status: credentialStatus() });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/ebay/connect") {
      try {
        sendJson(res, 200, { url: createAuthorizeUrl(), ready: oauthReady() });
      } catch (err) {
        sendJson(res, err.status || 400, {
          error: err.message,
          missing: credentialStatus().missingOAuthSetup,
        });
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/ebay/disconnect") {
      await clearSession();
      sendJson(res, 200, credentialStatus());
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/research") {
      const { photos, hint } = await readPhotos(req);
      if (!photos.length) {
        sendJson(res, 400, { error: "Add at least one photo before researching." });
        return true;
      }
      const result = await researchAndDraft({ photos, hint, owner });
      sendJson(res, 200, result);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/drafts") {
      sendJson(res, 200, { drafts: await listDrafts(owner) });
      return true;
    }

    const route = matchDraftRoute(url.pathname);
    if (!route) return false;

    if (route.kind === "draft" && req.method === "GET") {
      const draft = await getDraft(route.id, owner);
      if (!draft) {
        sendJson(res, 404, { error: "Draft not found" });
        return true;
      }
      sendJson(res, 200, { draft: publicDraft(draft) });
      return true;
    }

    if (route.kind === "draft" && req.method === "PATCH") {
      const patch = parseJsonBody(await readBody(req, 1024 * 1024));
      const draft = await updateDraft(route.id, patch, owner);
      if (!draft) {
        sendJson(res, 404, { error: "Draft not found" });
        return true;
      }
      sendJson(res, 200, { draft: publicDraft(draft) });
      return true;
    }

    if (route.kind === "photo" && req.method === "GET") {
      const found = await listingPhotoPath(route.id, route.photoId, owner);
      if (!found) {
        sendJson(res, 404, { error: "Photo not found" });
        return true;
      }
      if (found.buffer) {
        res.writeHead(200, {
          "Content-Type": found.photo.contentType || "image/jpeg",
          "Content-Length": found.buffer.length,
          "Cache-Control": "no-store",
        });
        res.end(found.buffer);
        return true;
      }
      sendFile(res, found.filePath, found.photo.contentType || contentTypeFor(found.filePath), fs);
      return true;
    }

    if (route.kind === "photos" && req.method === "POST") {
      const { photos } = await readPhotos(req);
      if (!photos.length) {
        sendJson(res, 400, { error: "Add at least one real listing photo." });
        return true;
      }
      const draft = await replaceListingPhotos(route.id, photos, owner);
      if (!draft) {
        sendJson(res, 404, { error: "Draft not found" });
        return true;
      }
      sendJson(res, 200, { draft: publicDraft(draft) });
      return true;
    }

    if (route.kind === "publish" && req.method === "POST") {
      const draft = await getDraft(route.id, owner);
      if (!draft) {
        sendJson(res, 404, { error: "Draft not found" });
        return true;
      }
      try {
        const publish = await publishLiveListing(draft, await listingPhotoBuffers(draft));
        draft.publish = publish;
        await saveDraft(draft);
        sendJson(res, 200, { draft: publicDraft(draft) });
      } catch (err) {
        draft.publish = {
          status: "error",
          message: err.message || "Publish failed. The draft stays in Prebay.",
          listingId: null,
          listingUrl: null,
        };
        await saveDraft(draft);
        sendJson(res, err.status || 500, { error: draft.publish.message, draft: publicDraft(draft) });
      }
      return true;
    }

    return false;
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (url.pathname.startsWith("/api/")) {
        const handled = await handleApi(req, res, url);
        if (!handled) sendJson(res, 404, { error: "Not found" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/auth/ebay/callback") {
        await withViewer(req, async () => {
          const code = url.searchParams.get("code");
          const state = url.searchParams.get("state");
          if (!code || !consumeState(state)) {
            redirect(res, "/?ebay=error");
            return;
          }
          try {
            await exchangeCode(code);
            redirect(res, "/?ebay=connected");
          } catch {
            redirect(res, "/?ebay=error");
          }
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/auth/ebay/declined") {
        await withViewer(req, async () => {
          redirect(res, "/?ebay=declined");
        });
        return;
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        sendFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8", fs);
        return;
      }

      if (req.method === "GET") {
        const safePath = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
        const filePath = path.join(PUBLIC_DIR, safePath);
        if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          sendFile(res, filePath, contentTypeFor(filePath), fs);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message || "Server error" });
    }
  });
}

async function start() {
  const server = createServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`App running at http://0.0.0.0:${PORT}`);
    console.log(`Health check: http://127.0.0.1:${PORT}/api/health`);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error(err.message || "Server failed to start");
    process.exit(1);
  });
}

module.exports = { createServer };
