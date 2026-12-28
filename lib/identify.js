const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { present } = require("./config");

const IDENTIFY_PROMPT =
  "Identify the physical item in these photos for a resale listing. Reply with JSON only: {\"label\":\"short item name\",\"searchQuery\":\"eBay keyword search\",\"description\":\"one or two sentences of visible details\"}. Do not include prices.";

function usefulFilename(name) {
  const base = path.basename(String(name || ""), path.extname(String(name || "")));
  if (!base) return "";
  if (/^(img|dsc|photo|image|pict|screenshot)[-_ ]?\d+/i.test(base)) return "";
  if (/^\d+$/.test(base)) return "";
  return base.replace(/[-_]+/g, " ").trim();
}

function cleanOcr(text) {
  const cleaned = String(text || "")
    .replace(/[^\w\s.&'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = cleaned.split(" ").filter((word) => /[A-Za-z]{3,}/.test(word));
  if (words.length < 2) return "";
  return words.slice(0, 12).join(" ");
}

function ocrPhoto(photo) {
  const tesseract = spawnSync("tesseract", ["--version"], { encoding: "utf8" });
  if (tesseract.status !== 0) return "";
  const ext = photo.contentType === "image/png" ? ".png" : ".jpg";
  const tmp = path.join(os.tmpdir(), `shelf-life-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
  try {
    fs.writeFileSync(tmp, photo.data);
    const result = spawnSync("tesseract", [tmp, "stdout", "-l", "eng", "--psm", "6"], {
      encoding: "utf8",
      timeout: 15000,
    });
    if (result.status !== 0) return "";
    return cleanOcr(result.stdout);
  } catch {
    return "";
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function localIdentify(photos, hint) {
  const trimmedHint = String(hint || "").trim();
  if (trimmedHint) {
    return {
      label: trimmedHint,
      searchQuery: trimmedHint,
      description: `Item named from the photos: ${trimmedHint}.`,
      source: "local-hint",
    };
  }

  for (const photo of photos) {
    const text = ocrPhoto(photo);
    if (text) {
      return {
        label: text,
        searchQuery: text,
        description: `Visible text on the item: ${text}.`,
        source: "local-ocr",
      };
    }
  }

  for (const photo of photos) {
    const fromName = usefulFilename(photo.filename);
    if (fromName) {
      return {
        label: fromName,
        searchQuery: fromName,
        description: `Item identified from the photo filename: ${fromName}.`,
        source: "local-filename",
      };
    }
  }

  return {
    label: "Unnamed item",
    searchQuery: "",
    description: "Could not identify the item from the photos alone. Add a short name and research again, or edit the draft title.",
    source: "local",
  };
}

function parseIdentifyJson(text) {
  const raw = String(text || "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    const label = String(parsed.label || "").trim();
    if (!label) return null;
    return {
      label,
      searchQuery: String(parsed.searchQuery || label).trim() || label,
      description: String(parsed.description || label).trim() || label,
      source: "vision",
    };
  } catch {
    return null;
  }
}

function dataUrl(photo) {
  const type = photo.contentType && photo.contentType.startsWith("image/") ? photo.contentType : "image/jpeg";
  return `data:${type};base64,${photo.data.toString("base64")}`;
}

async function identifyWithOpenAiCompatible(photos, endpoint, apiKey, model) {
  const content = [{ type: "text", text: IDENTIFY_PROMPT }];
  for (const photo of photos.slice(0, 3)) {
    content.push({ type: "image_url", image_url: { url: dataUrl(photo) } });
  }
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [{ role: "user", content }],
    }),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return parseIdentifyJson(body.choices?.[0]?.message?.content);
}

async function identifyWithGemini(photos, apiKey) {
  const parts = [{ text: IDENTIFY_PROMPT }];
  for (const photo of photos.slice(0, 3)) {
    parts.push({
      inline_data: {
        mime_type: photo.contentType || "image/jpeg",
        data: photo.data.toString("base64"),
      },
    });
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts }] }),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const text = body.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("\n");
  return parseIdentifyJson(text);
}

async function identifyWithAnthropic(photos, apiKey) {
  const content = [{ type: "text", text: IDENTIFY_PROMPT }];
  for (const photo of photos.slice(0, 3)) {
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: photo.contentType || "image/jpeg",
        data: photo.data.toString("base64"),
      },
    });
  }
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-3-5-sonnet-latest",
      max_tokens: 300,
      messages: [{ role: "user", content }],
    }),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const text = (body.content || []).map((part) => part.text || "").join("\n");
  return parseIdentifyJson(text);
}

async function identifyFromPhotos(photos, hint) {
  if (present("OPENAI_API_KEY")) {
    try {
      const found = await identifyWithOpenAiCompatible(
        photos,
        "https://api.openai.com/v1/chat/completions",
        process.env.OPENAI_API_KEY,
        "gpt-4o-mini"
      );
      if (found) return found;
    } catch {
      // Fall through to the next identifier.
    }
  }

  if (present("XAI_API_KEY")) {
    try {
      const found = await identifyWithOpenAiCompatible(
        photos,
        "https://api.x.ai/v1/chat/completions",
        process.env.XAI_API_KEY,
        "grok-2-vision-latest"
      );
      if (found) return found;
    } catch {
      // Fall through to the next identifier.
    }
  }

  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (geminiKey) {
    try {
      const found = await identifyWithGemini(photos, geminiKey);
      if (found) return found;
    } catch {
      // Fall through to the next identifier.
    }
  }

  if (present("ANTHROPIC_API_KEY")) {
    try {
      const found = await identifyWithAnthropic(photos, process.env.ANTHROPIC_API_KEY);
      if (found) return found;
    } catch {
      // Fall through to local identification.
    }
  }

  return localIdentify(photos, hint);
}

module.exports = {
  identifyFromPhotos,
  localIdentify,
  usefulFilename,
  cleanOcr,
};
