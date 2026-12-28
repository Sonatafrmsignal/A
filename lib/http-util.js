function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendFile(res, filePath, contentType, fs) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.length,
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
}

async function readBody(req, limit = 25 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("Payload too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJsonBody(buffer) {
  if (!buffer.length) return {};
  return JSON.parse(buffer.toString("utf8"));
}

function boundaryFromContentType(contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  return match ? (match[1] || match[2] || "").trim() : "";
}

function indexOfBuffer(haystack, needle, from = 0) {
  return haystack.indexOf(needle, from);
}

function parseMultipart(buffer, contentType) {
  const boundary = boundaryFromContentType(contentType);
  if (!boundary) {
    const err = new Error("Missing multipart boundary");
    err.status = 400;
    throw err;
  }

  const delim = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];
  let start = indexOfBuffer(buffer, delim);
  if (start < 0) return { fields, files };

  while (start >= 0) {
    let partStart = start + delim.length;
    if (buffer[partStart] === 45 && buffer[partStart + 1] === 45) break;
    if (buffer[partStart] === 13 && buffer[partStart + 1] === 10) partStart += 2;

    const next = indexOfBuffer(buffer, delim, partStart);
    if (next < 0) break;

    let partEnd = next;
    if (buffer[partEnd - 2] === 13 && buffer[partEnd - 1] === 10) partEnd -= 2;
    const part = buffer.subarray(partStart, partEnd);
    const headerEnd = indexOfBuffer(part, Buffer.from("\r\n\r\n"));
    if (headerEnd >= 0) {
      const headerText = part.subarray(0, headerEnd).toString("utf8");
      const body = part.subarray(headerEnd + 4);
      const nameMatch = /name="([^"]+)"/i.exec(headerText);
      const filenameMatch = /filename="([^"]*)"/i.exec(headerText);
      const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerText);
      const name = nameMatch ? nameMatch[1] : "";
      if (filenameMatch) {
        files.push({
          field: name,
          filename: filenameMatch[1] || "photo",
          contentType: typeMatch ? typeMatch[1].trim() : "application/octet-stream",
          data: Buffer.from(body),
        });
      } else if (name) {
        fields[name] = body.toString("utf8");
      }
    }
    start = next;
  }

  return { fields, files };
}

function contentTypeFor(filePath) {
  const ext = filePath.toLowerCase().split(".").pop();
  return (
    {
      html: "text/html; charset=utf-8",
      js: "text/javascript; charset=utf-8",
      css: "text/css; charset=utf-8",
      json: "application/json; charset=utf-8",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      gif: "image/gif",
      heic: "image/heic",
      heif: "image/heif",
    }[ext] || "application/octet-stream"
  );
}

module.exports = {
  sendJson,
  sendFile,
  readBody,
  parseJsonBody,
  parseMultipart,
  contentTypeFor,
};
