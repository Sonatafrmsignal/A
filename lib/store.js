const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { sql, useDatabase } = require("./db");

function dataDir() {
  return process.env.SHELF_LIFE_DATA || path.join(__dirname, "..", "data");
}

function draftsFile() {
  return path.join(dataDir(), "drafts.json");
}

function photosDir(draftId) {
  return path.join(dataDir(), "photos", draftId);
}

function ensureDataDir() {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.mkdirSync(path.join(dataDir(), "photos"), { recursive: true });
}

function readAll() {
  ensureDataDir();
  const file = draftsFile();
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function readAllStored() {
  if (!useDatabase()) return readAll();
  const rows = await sql("select owner, body from drafts");
  return rows.map((row) => {
    const body = typeof row.body === "string" ? JSON.parse(row.body) : row.body;
    if (body && !body.owner && row.owner) body.owner = row.owner;
    return body;
  });
}

function ownedBy(draft, owner) {
  const draftOwner = String(draft?.owner || "").trim();
  const viewer = String(owner || "").trim();
  return Boolean(draft && viewer && draftOwner && draftOwner === viewer);
}

function writeAll(drafts) {
  ensureDataDir();
  const file = draftsFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(drafts, null, 2));
  fs.renameSync(tmp, file);
}

async function writeDraftStored(draft) {
  const owner = String(draft?.owner || "").trim();
  if (!owner) {
    const err = new Error("Draft owner is required.");
    err.status = 400;
    throw err;
  }
  draft.owner = owner;
  if (!useDatabase()) {
    const drafts = readAll();
    const index = drafts.findIndex((item) => item.id === draft.id);
    if (index >= 0) drafts[index] = draft;
    else drafts.push(draft);
    writeAll(drafts);
    return;
  }
  await sql(
    "insert into drafts (id, updated_at, owner, body) values ($1, $2, $3, $4::jsonb) on conflict (id) do update set updated_at = excluded.updated_at, owner = excluded.owner, body = excluded.body",
    [draft.id, draft.updatedAt, draft.owner, JSON.stringify(draft)],
  );
}

function askingPriceOnly(price) {
  if (!price || price.value == null) return null;
  const value = Number(price.value);
  if (!Number.isFinite(value) || value <= 0) return null;
  return {
    value: value.toFixed(2),
    currency: String(price.currency || "AUD"),
  };
}

function askingPriceResearch(research) {
  const source = research || {};
  return {
    status: source.status || "unavailable",
    message: source.message || "Asking prices unavailable until eBay keys are set.",
    query: source.query || "",
    comparables: (source.comparables || [])
      .map((item) => {
        const askingPrice = askingPriceOnly(item.askingPrice);
        if (!askingPrice) return null;
        return {
          itemId: item.itemId || "",
          title: item.title || "Active listing",
          askingPrice,
          condition: item.condition || "",
          itemWebUrl: item.itemWebUrl || "",
          imageUrl: item.imageUrl || "",
          buyingOptions: Array.isArray(item.buyingOptions) ? item.buyingOptions : [],
        };
      })
      .filter(Boolean),
    suggestedPrice: askingPriceOnly(source.suggestedPrice),
  };
}

function photoRef(draftId, photo) {
  return {
    id: photo.id,
    role: photo.role,
    filename: photo.filename,
    contentType: photo.contentType,
    url: `/api/drafts/${draftId}/photos/${photo.id}`,
  };
}

function publicDraft(draft) {
  if (!draft) return null;
  const photos = (draft.photos || []).map((photo) => photoRef(draft.id, photo));
  return {
    id: draft.id,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    title: draft.title,
    description: draft.description,
    suggestedPrice: draft.suggestedPrice,
    askingPrice: draft.askingPrice,
    identification: draft.identification,
    research: askingPriceResearch(draft.research),
    photos,
    listingPhotos: photos.filter((photo) => photo.role === "listing"),
    photoStage: draft.photoStage || "research",
    publish: draft.publish,
  };
}

async function listDrafts(owner) {
  const drafts = await readAllStored();
  return drafts
    .filter((draft) => ownedBy(draft, owner))
    .slice()
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .map(publicDraft);
}

async function getDraft(id, owner) {
  const drafts = await readAllStored();
  const draft = drafts.find((item) => item.id === id) || null;
  if (!draft || !ownedBy(draft, owner)) return null;
  return draft;
}

async function saveDraft(draft) {
  if (!String(draft?.owner || "").trim()) {
    const err = new Error("Draft owner is required.");
    err.status = 400;
    throw err;
  }
  draft.updatedAt = new Date().toISOString();
  draft.research = askingPriceResearch(draft.research);
  await writeDraftStored(draft);
  return draft;
}

function extensionFor(contentType, filename) {
  const fromName = path.extname(filename || "").toLowerCase();
  if (fromName && fromName.length <= 5) return fromName;
  return (
    {
      "image/jpeg": ".jpg",
      "image/png": ".png",
      "image/webp": ".webp",
      "image/gif": ".gif",
      "image/heic": ".heic",
      "image/heif": ".heif",
    }[contentType] || ".jpg"
  );
}

async function writePhotoFiles(draftId, files, role) {
  const photos = files.map((file, index) => {
    const photoId = crypto.randomUUID();
    const ext = extensionFor(file.contentType, file.filename);
    return {
      id: photoId,
      role,
      filename: file.filename || `${role}-photo-${index + 1}${ext}`,
      contentType: file.contentType || "image/jpeg",
      storedName: `${photoId}${ext}`,
      data: file.data,
    };
  });
  if (useDatabase()) {
    await sql("delete from draft_photos where draft_id = $1", [draftId]);
    for (const photo of photos) {
      await sql(
        "insert into draft_photos (draft_id, photo_id, content_type, bytes) values ($1, $2, $3, $4)",
        [draftId, photo.id, photo.contentType, photo.data],
      );
    }
    return photos.map(({ data, ...photo }) => photo);
  }
  const dir = photosDir(draftId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return photos.map((photo) => {
    fs.writeFileSync(path.join(dir, photo.storedName), photo.data);
    const { data, ...stored } = photo;
    return stored;
  });
}

async function createDraft(input) {
  const owner = String(input?.owner || "").trim();
  if (!owner) {
    const err = new Error("Draft owner is required.");
    err.status = 400;
    throw err;
  }
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const research = askingPriceResearch(input.research);
  const draft = {
    id,
    owner,
    createdAt: now,
    updatedAt: now,
    title: input.title,
    description: input.description,
    suggestedPrice: askingPriceOnly(input.suggestedPrice) || research.suggestedPrice,
    askingPrice: askingPriceOnly(input.askingPrice) || askingPriceOnly(input.suggestedPrice) || research.suggestedPrice,
    identification: input.identification,
    research,
    photos: [],
    photoStage: "research",
    publish: {
      status: "draft",
      message: "Draft saved in Prebay.",
      listingId: null,
      listingUrl: null,
    },
  };
  if (Array.isArray(input.photos) && input.photos.length) {
    draft.photos = await writePhotoFiles(id, input.photos, "research");
  }
  return saveDraft(draft);
}

async function updateDraft(id, patch, owner) {
  const draft = await getDraft(id, owner);
  if (!draft) return null;
  if (typeof patch.title === "string") draft.title = patch.title.trim().slice(0, 80);
  if (typeof patch.description === "string") draft.description = patch.description.trim();
  if (patch.askingPrice === null) {
    draft.askingPrice = null;
  } else if (patch.askingPrice && patch.askingPrice.value != null) {
    draft.askingPrice = askingPriceOnly({
      value: patch.askingPrice.value,
      currency: patch.askingPrice.currency || draft.askingPrice?.currency || "AUD",
    });
  }
  return saveDraft(draft);
}

async function replaceListingPhotos(id, files, owner) {
  const draft = await getDraft(id, owner);
  if (!draft) return null;
  draft.photos = await writePhotoFiles(id, files, "listing");
  draft.photoStage = "listing";
  if (draft.publish?.status === "waiting_for_keys" || draft.publish?.status === "error") {
    draft.publish = {
      status: "draft",
      message: "Real listing photos saved in Prebay. Ready to publish.",
      listingId: null,
      listingUrl: null,
    };
  } else {
    draft.publish = {
      ...(draft.publish || {}),
      status: draft.publish?.status === "published" ? "published" : "draft",
      message:
        draft.publish?.status === "published"
          ? draft.publish.message
          : "Real listing photos saved in Prebay. Ready to publish.",
    };
  }
  return saveDraft(draft);
}

async function listingPhotoPath(draftId, photoId, owner) {
  const draft = await getDraft(draftId, owner);
  if (!draft) return null;
  const photo = (draft.photos || []).find((item) => item.id === photoId);
  if (!photo) return null;
  if (useDatabase()) {
    const rows = await sql(
      "select bytes from draft_photos where draft_id = $1 and photo_id = $2",
      [draftId, photoId],
    );
    if (!rows[0]) return null;
    const bytes = rows[0].bytes;
    return { buffer: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), photo };
  }
  const filePath = path.join(photosDir(draftId), photo.storedName);
  if (!filePath.startsWith(photosDir(draftId))) return null;
  if (!fs.existsSync(filePath)) return null;
  return { filePath, photo };
}

async function listingPhotoBuffers(draft) {
  const photos = (draft.photos || []).filter((photo) => photo.role === "listing");
  const buffers = [];
  for (const photo of photos) {
    if (useDatabase()) {
      const rows = await sql(
        "select bytes from draft_photos where draft_id = $1 and photo_id = $2",
        [draft.id, photo.id],
      );
      if (!rows[0]) continue;
      const bytes = rows[0].bytes;
      buffers.push({
        ...photo,
        data: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
      });
      continue;
    }
    const filePath = path.join(photosDir(draft.id), photo.storedName);
    buffers.push({
      ...photo,
      data: fs.readFileSync(filePath),
    });
  }
  return buffers;
}

module.exports = {
  dataDir,
  listDrafts,
  getDraft,
  publicDraft,
  createDraft,
  updateDraft,
  saveDraft,
  replaceListingPhotos,
  listingPhotoPath,
  listingPhotoBuffers,
  askingPriceResearch,
};
