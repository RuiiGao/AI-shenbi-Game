"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const HTML_FILE = path.join(__dirname, "AI\u795e\u7b14\u9a6c\u826f.html");
const OPENAI_IMAGE_ENDPOINT = process.env.OPENAI_IMAGE_ENDPOINT || "https://api.openai.com/v1/images/generations";
const DEFAULT_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-2";
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 90000);

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      sendCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

    if (req.method === "GET" && (url.pathname === "/" || url.pathname.toLowerCase().endsWith(".html"))) {
      serveHtml(res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        hasOpenAIKey: Boolean(process.env.OPENAI_API_KEY),
        model: DEFAULT_MODEL,
        endpoint: OPENAI_IMAGE_ENDPOINT,
        proxy: getUpstreamProxy() || "",
        transport: "curl-first",
        parserVersion: "image-url-normalizer-v2",
        modes: ["openai", "universal"]
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/generate-image") {
      await handleGenerateImage(req, res);
      return;
    }

    sendJson(res, 404, { error: { message: "Not found." } });
  } catch (error) {
    console.error("[server] request failed:", error);
    sendJson(res, 500, {
      error: {
        message: error && error.message ? error.message : "Local server error."
      }
    });
  }
});

server.on("error", (error) => {
  console.error("");
  console.error("[server] failed to start.");
  if (error && error.code === "EADDRINUSE") {
    console.error(`[server] port ${PORT} is already in use. Open http://${HOST}:${PORT}/ or close the old server window.`);
  } else {
    console.error(error);
  }
  console.error("");
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log("");
  console.log("[server] AI Magic Brush local proxy is running.");
  console.log(`[server] Page:  http://${HOST}:${PORT}/`);
  console.log(`[server] API:   http://${HOST}:${PORT}/api/generate-image`);
  console.log("");

  if (!process.env.OPENAI_API_KEY) {
    console.log("[server] OPENAI_API_KEY is not set. OpenAI preset mode will not work until a key is provided.");
    console.log("[server] Universal mode can still use the key saved in the settings panel.");
    console.log("");
  }

  if (getUpstreamProxy()) {
    console.log(`[server] Upstream proxy: ${getUpstreamProxy()}`);
    console.log("");
  }
});

async function handleGenerateImage(req, res) {
  sendCors(res);

  if (typeof fetch !== "function") {
    sendJson(res, 500, {
      error: { message: "Node.js 18 or newer is required because this server uses global fetch." }
    });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { error: { message: "Request body must be valid JSON." } });
    return;
  }

  const proxyRequest = buildProxyRequest(payload || {});
  if (!proxyRequest.body.prompt && payload.provider !== "universal") {
    sendJson(res, 400, { error: { message: "Prompt is required." } });
    return;
  }

  let upstreamResponse;
  try {
    upstreamResponse = await postUpstream(proxyRequest.endpoint, proxyRequest.headers, proxyRequest.body);
  } catch (error) {
    sendJson(res, 502, {
      error: {
        message: error && error.timedOut
          ? `Upstream request timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1000)} seconds.`
          : "Cannot connect to the upstream API. Check endpoint, network, proxy, or firewall.",
        endpoint: proxyRequest.endpoint,
        proxy: getUpstreamProxy() || "",
        detail: error && error.message ? error.message : String(error)
      }
    });
    return;
  }

  const contentType = upstreamResponse.headers.get("content-type") || "";
  if (contentType.startsWith("image/")) {
    const buffer = upstreamResponse.bodyBuffer || Buffer.from(await upstreamResponse.arrayBuffer());
    sendJson(res, upstreamResponse.status, {
      data: [{
        url: `data:${contentType};base64,${buffer.toString("base64")}`
      }]
    });
    return;
  }

  const text = await upstreamResponse.text();
  const data = parsePossiblyNestedJson(text);

  if (upstreamResponse.status < 200 || upstreamResponse.status >= 300) {
    sendJson(res, upstreamResponse.status, {
      error: {
        message: extractErrorMessage(data) || upstreamResponse.statusText || "Upstream API returned an error.",
        upstreamStatus: upstreamResponse.status,
        endpoint: proxyRequest.endpoint,
        raw: data
      }
    });
    return;
  }

  const imageUrl = extractImageUrlFromUpstream(data);
  if (imageUrl) {
    sendJson(res, 200, {
      ok: true,
      status: 200,
      imageFound: true,
      imageUrl,
      images: [{ url: imageUrl }],
      data: [{ url: imageUrl }],
      upstream: data
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    status: 200,
    imageFound: false,
    upstream: data
  });
}

async function postUpstream(endpoint, headers, body) {
  try {
    return await postWithCurl(endpoint, headers, body);
  } catch (error) {
    if (error && error.code !== "CURL_NOT_FOUND") {
      throw error;
    }
  }

  if (typeof fetch !== "function") {
    throw new Error("curl.exe was not found and Node global fetch is unavailable.");
  }

  return postWithFetch(endpoint, headers, body);
}

function postWithCurl(endpoint, headers, body) {
  const markerStatus = "\n__AI_MAGIC_BRUSH_HTTP_STATUS__:";
  const markerType = "\n__AI_MAGIC_BRUSH_CONTENT_TYPE__:";
  const seconds = String(Math.ceil(REQUEST_TIMEOUT_MS / 1000));
  const args = [
    "-sS",
    "--max-time", seconds,
    "-X", "POST",
    endpoint
  ];

  const proxy = getUpstreamProxy();
  if (proxy) {
    args.push("--proxy", proxy);
  }

  Object.entries(headers || {}).forEach(([key, value]) => {
    args.push("-H", `${key}: ${value}`);
  });

  args.push("--data-binary", "@-");
  args.push("-w", `${markerStatus}%{http_code}${markerType}%{content_type}`);

  return spawnCurl(args, JSON.stringify(body || {})).then(({ stdout, stderr }) => {
    const statusIndex = stdout.lastIndexOf(markerStatus);
    const typeIndex = stdout.lastIndexOf(markerType);

    if (statusIndex < 0 || typeIndex < 0 || typeIndex < statusIndex) {
      throw new Error(`curl returned an unexpected response. ${stderr || ""}`.trim());
    }

    const rawBody = stdout.subarray(0, statusIndex);
    const statusText = stdout.subarray(statusIndex + Buffer.byteLength(markerStatus), typeIndex).toString("utf8").trim();
    const contentType = stdout.subarray(typeIndex + Buffer.byteLength(markerType)).toString("utf8").trim();
    const status = Number(statusText || 0);

    if (!status) {
      throw new Error(`curl did not report an HTTP status. ${stderr || ""}`.trim());
    }

    return {
      status,
      ok: status >= 200 && status < 300,
      statusText: "",
      headers: new MapLikeHeaders({ "content-type": contentType }),
      bodyBuffer: rawBody,
      text: async () => rawBody.toString("utf8")
    };
  });
}

function spawnCurl(args, stdinText) {
  return new Promise((resolve, reject) => {
    const child = spawn("curl.exe", args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];

    child.on("error", (error) => {
      if (error && error.code === "ENOENT") {
        error.code = "CURL_NOT_FOUND";
      }
      reject(error);
    });

    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("close", (code) => {
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (code !== 0) {
        const error = new Error(err || `curl exited with code ${code}.`);
        if (/timed out|Operation timed out/i.test(err)) {
          error.timedOut = true;
        }
        reject(error);
        return;
      }
      resolve({ stdout: out, stderr: err });
    });

    child.stdin.end(stdinText);
  });
}

async function postWithFetch(endpoint, headers, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      ok: response.ok,
      statusText: response.statusText,
      headers: response.headers,
      bodyBuffer: buffer,
      text: async () => buffer.toString("utf8")
    };
  } catch (error) {
    if (error && error.name === "AbortError") {
      error.timedOut = true;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function buildProxyRequest(payload) {
  if (payload.provider === "universal") {
    return buildUniversalRequest(payload);
  }

  const apiKey = cleanString(process.env.OPENAI_API_KEY || payload.apiKey);
  if (!apiKey) {
    throw new Error("Missing OPENAI_API_KEY. Start with the bat file and enter a key, or use universal mode.");
  }

  return {
    endpoint: cleanString(payload.targetEndpoint) || OPENAI_IMAGE_ENDPOINT,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: buildOpenAIImageBody(payload)
  };
}

function buildUniversalRequest(payload) {
  const endpoint = cleanString(payload.targetEndpoint || payload.endpoint);
  if (!endpoint) {
    throw new Error("Universal mode needs a target endpoint.");
  }

  const headers = Object.assign(
    { "Content-Type": "application/json" },
    parseJsonObject(payload.extraHeaders, "extraHeaders")
  );
  const apiKey = cleanString(payload.apiKey || process.env.UNIVERSAL_API_KEY || process.env.OPENAI_API_KEY);
  const authMode = cleanString(payload.authMode || "bearer");

  if (apiKey && authMode !== "none") {
    if (authMode === "x-api-key") {
      headers["x-api-key"] = apiKey;
    } else if (authMode === "custom") {
      headers[cleanString(payload.authHeader) || "Authorization"] = apiKey;
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }

  return {
    endpoint,
    headers,
    body: renderJsonTemplate(payload.requestTemplate, {
      prompt: cleanString(payload.prompt),
      model: cleanString(payload.model) || DEFAULT_MODEL,
      size: cleanString(payload.size) || "1024x1024",
      quality: cleanString(payload.quality) || "medium"
    })
  };
}

function buildOpenAIImageBody(payload) {
  const model = cleanString(payload.model) || DEFAULT_MODEL;
  const prompt = cleanString(payload.prompt);
  const body = { model, prompt, n: 1 };

  if (model === "dall-e-3") {
    body.size = ["1024x1024", "1792x1024", "1024x1792"].includes(payload.size)
      ? payload.size
      : "1024x1024";
    body.quality = payload.quality === "high" ? "hd" : "standard";
    body.response_format = "b64_json";
    return body;
  }

  if (model === "dall-e-2") {
    body.size = "1024x1024";
    body.response_format = "b64_json";
    return body;
  }

  if (payload.size && payload.size !== "auto") {
    body.size = cleanString(payload.size);
  }

  if (payload.quality && payload.quality !== "auto") {
    body.quality = cleanString(payload.quality);
  }

  return body;
}

function renderJsonTemplate(template, values) {
  const source = cleanString(template) || "{ \"model\": \"{{model}}\", \"prompt\": \"{{prompt}}\" }";
  const rendered = source.replace(/\{\{\s*(prompt|model|size|quality)\s*\}\}/g, (_match, key) => {
    return escapeJsonString(values[key] || "");
  });

  try {
    return JSON.parse(rendered);
  } catch (error) {
    throw new Error("Request template is not valid JSON after variable replacement.");
  }
}

function parseJsonObject(value, label) {
  const text = cleanString(value);
  if (!text) return {};

  try {
    const parsed = JSON.parse(text);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      throw new Error(`${label} must be a JSON object.`);
    }
    return parsed;
  } catch (error) {
    throw new Error(`${label} is not valid JSON.`);
  }
}

function parsePossiblyNestedJson(value) {
  if (value == null || value === "") return {};
  if (typeof value !== "string") return value;

  let parsed = value;
  for (let i = 0; i < 2 && typeof parsed === "string"; i += 1) {
    const text = parsed.trim();
    if (!text) return {};
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { rawText: parsed };
    }
  }
  return parsed;
}

function extractImageUrlFromUpstream(upstreamData) {
  const data = parsePossiblyNestedJson(upstreamData);

  if (data && data.images && data.images[0] && data.images[0].url) {
    return cleanString(data.images[0].url);
  }

  const paths = [
    "images.0.url",
    "images[0].url",
    "$.images[0].url",
    "data.0.url",
    "output.0.result"
  ];

  for (const pathValue of paths) {
    const value = getByPath(data, pathValue);
    const imageUrl = normalizeImageValue(value, pathValue);
    if (imageUrl) return imageUrl;
  }

  return "";
}

function getByPath(source, pathValue) {
  if (!source || !pathValue) return undefined;
  const parts = String(pathValue)
    .replace(/^\$\./, "")
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);

  return parts.reduce((current, key) => current == null ? undefined : current[key], source);
}

function normalizeImageValue(value, pathValue) {
  if (!value) return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const image = normalizeImageValue(item, pathValue);
      if (image) return image;
    }
    return "";
  }

  if (typeof value === "object") {
    return normalizeImageValue(
      value.url || value.b64_json || value.image || value.image_base64 || value.result,
      pathValue
    );
  }

  const text = cleanString(value);
  if (!text) return "";
  if (/^data:image\//i.test(text)) return text;
  if (/^https?:\/\//i.test(text) || /^blob:/i.test(text)) return text;
  if (/base64|b64|image_base64|result/i.test(pathValue)) {
    return `data:image/png;base64,${text.replace(/\s/g, "")}`;
  }
  return "";
}

function serveHtml(res) {
  fs.readFile(HTML_FILE, "utf8", (error, html) => {
    if (error) {
      sendJson(res, 500, { error: { message: `Cannot read HTML file: ${HTML_FILE}` } });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end(html);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");

    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error("Request body is too large."));
        req.destroy();
      }
    });

    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function extractErrorMessage(data) {
  if (!data) return "";
  if (typeof data === "string") return data;
  if (data.error) {
    if (typeof data.error === "string") return data.error;
    if (data.error.message) return data.error.message;
    if (data.error.msg) return data.error.msg;
    if (data.error.detail) return data.error.detail;
  }
  return data.message || data.msg || data.detail || "";
}

function getUpstreamProxy() {
  return cleanString(
    process.env.UPSTREAM_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.ALL_PROXY
  );
}

class MapLikeHeaders {
  constructor(values) {
    this.values = {};
    Object.entries(values || {}).forEach(([key, value]) => {
      this.values[String(key).toLowerCase()] = value || "";
    });
  }

  get(key) {
    return this.values[String(key).toLowerCase()] || "";
  }
}

function escapeJsonString(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function cleanString(value) {
  return String(value || "").trim();
}

function sendCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-api-key");
}

function sendJson(res, statusCode, payload) {
  sendCors(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}
