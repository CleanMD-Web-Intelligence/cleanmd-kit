/**
 * Zero-dependency ESM/TypeScript SDK for the CleanMD Web Intelligence API.
 * Works natively on Node 18+, Deno, Bun, and Cloudflare Workers (`npm install` not required).
 */

export class CleanMDError extends Error {
  constructor(status, body, requestId = "", code = "", retryAfter = null) {
    const parsedCode =
      code || (body && typeof body === "object" && typeof body.code === "string" ? body.code : "");
    const detail =
      body && typeof body === "object"
        ? body.message || body.error || JSON.stringify(body)
        : String(body || "");
    const codeTag = parsedCode ? ` [${parsedCode}]` : "";
    super(`HTTP ${status}${codeTag} (${requestId || "no-req-id"}): ${detail}`);
    this.name = "CleanMDError";
    this.status = status;
    this.body = body;
    this.requestId = requestId;
    this.code = parsedCode;
    this.retryAfter = retryAfter;
  }
}

export const ScrapeIntelError = CleanMDError;

function parseRetryAfter(raw, fallbackSec = 1, capSec = 3) {
  if (!raw) return fallbackSec;
  const n = Number(String(raw).trim());
  if (Number.isFinite(n) && n > 0) {
    return Math.min(capSec, Math.max(0.25, n));
  }
  return fallbackSec;
}

export class CleanMDClient {
  constructor(options = {}) {
    const env = typeof process !== "undefined" && process.env ? process.env : {};
    this.apiKey = (
      options.apiKey ||
      env.CLEANMD_API_KEY ||
      env.API_KEY ||
      env.SCRAPE_API_KEY ||
      ""
    ).trim();
    this.rapidapiKey = (options.rapidapiKey || env.RAPIDAPI_KEY || "").trim();
    this.rapidapiHost = (options.rapidapiHost || env.RAPIDAPI_HOST || "").trim();
    const rawTimeout = Number(options.timeoutMs ?? 25000);
    this.timeoutMs = Number.isFinite(rawTimeout) ? Math.max(1000, rawTimeout) : 25000;
    const rawRetries = Number(options.maxRetries ?? 2);
    this.maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.floor(rawRetries)) : 2;

    const resolvedUrl = (options.baseUrl || env.CLEANMD_BASE_URL || "").trim();
    if (resolvedUrl) {
      this.baseUrl = resolvedUrl.replace(/\/+$/, "");
    } else if (this.rapidapiHost) {
      this.baseUrl = `https://${this.rapidapiHost}`;
    } else {
      this.baseUrl = "https://clean-md.apis.party";
    }
  }

  async _request(method, path, payload = null) {
    const headers = {
      Accept: "application/json",
      "User-Agent": "CleanMD-SDK-JS/1.3 (+https://clean-md.apis.party)",
    };
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;
    if (this.rapidapiKey) headers["X-RapidAPI-Key"] = this.rapidapiKey;
    if (this.rapidapiHost) headers["X-RapidAPI-Host"] = this.rapidapiHost;
    if (payload !== null) headers["Content-Type"] = "application/json";

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        let resp;
        let text;
        try {
          resp = await fetch(`${this.baseUrl}${path}`, {
            method,
            headers,
            body: payload !== null ? JSON.stringify(payload) : undefined,
            signal: controller.signal,
          });
          text = await resp.text();
        } finally {
          clearTimeout(timer);
        }
        const reqId = resp.headers.get("x-request-id") || "";
        let data;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = text;
        }
        if (resp.ok) return data;

        const errCode = data && typeof data === "object" ? String(data.code || "") : "";
        const throttleReason = resp.headers.get("x-throttle-reason") || "";
        const retryHdr = resp.headers.get("retry-after");
        const isQuotaExceeded =
          resp.status === 429 &&
          (errCode === "quota_exceeded" || throttleReason === "client_monthly_quota");

        if (
          (resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504) &&
          !isQuotaExceeded &&
          attempt < this.maxRetries
        ) {
          const fallback = resp.status === 429 ? 1 : Math.min(2.5, 0.35 * 2 ** attempt);
          const retrySec = parseRetryAfter(retryHdr, fallback, 3);
          const jitterMs = Math.floor(Math.random() * 100);
          await new Promise((r) => setTimeout(r, retrySec * 1000 + jitterMs));
          continue;
        }
        const retryVal = retryHdr ? parseRetryAfter(retryHdr, 0, 3600) : null;
        throw new CleanMDError(resp.status, data, reqId, errCode, retryVal);
      } catch (err) {
        if (err instanceof CleanMDError) throw err;
        const isTimeout = err && typeof err === "object" && err.name === "AbortError";
        if (attempt < this.maxRetries) {
          const backoffMs = Math.min(2500, 300 * 2 ** attempt) + Math.floor(Math.random() * 120);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        if (isTimeout) {
          throw new CleanMDError(
            408,
            { error: `Request timed out after ${this.timeoutMs}ms`, code: "timeout" },
            "",
            "timeout",
          );
        }
        throw new CleanMDError(
          502,
          { error: String(err), code: "network_error" },
          "",
          "network_error",
        );
      }
    }
  }

  health() {
    return this._request("GET", "/health");
  }

  supported() {
    return this._request("GET", "/v1/supported");
  }

  usage() {
    return this._request("GET", "/v1/usage");
  }

  scrape(url, opts = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) throw new TypeError("url must be a non-empty HTTP/HTTPS URL");
    return this._request("POST", "/v1/scrape", { include_intel: true, ...opts, url: cleanUrl });
  }

  metadata(url, opts = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) throw new TypeError("url must be a non-empty HTTP/HTTPS URL");
    return this._request("POST", "/v1/metadata", { ...opts, url: cleanUrl });
  }

  async batch(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new TypeError("items must be a non-empty array of scrape requests");
    }
    if (items.length <= 10) {
      return this._request("POST", "/v1/batch", { items });
    }
    const results = [];
    for (let i = 0; i < items.length; i += 10) {
      const res = await this._request("POST", "/v1/batch", { items: items.slice(i, i + 10) });
      if (Array.isArray(res.results)) results.push(...res.results);
    }
    return { count: results.length, results };
  }

  intel(domainOrOpts, opts = {}) {
    if (domainOrOpts && typeof domainOrOpts === "object") {
      return this._request("POST", "/v1/intel", domainOrOpts);
    }
    const cleanDom = String(domainOrOpts || "").trim();
    if (!cleanDom && !opts.url) {
      throw new TypeError("domain or opts.url must be provided");
    }
    const body = { ...opts };
    if (cleanDom) body.domain = cleanDom;
    return this._request("POST", "/v1/intel", body);
  }

  async intelBatch(domains, opts = {}) {
    if (!Array.isArray(domains)) {
      throw new TypeError("domains must be an array of domain strings");
    }
    const clean = domains.map((d) => String(d || "").trim()).filter(Boolean);
    if (clean.length === 0) {
      throw new TypeError("domains must contain at least 1 non-empty domain");
    }
    if (clean.length <= 25) {
      return this._request("POST", "/v1/intel", { domains: clean, ...opts });
    }
    const results = [];
    let allCached = true;
    let totalMs = 0;
    for (let i = 0; i < clean.length; i += 25) {
      const res = await this._request("POST", "/v1/intel", {
        domains: clean.slice(i, i + 25),
        ...opts,
      });
      if (Array.isArray(res.results)) results.push(...res.results);
      allCached = allCached && Boolean(res.all_cached);
      totalMs += Number(res.fetch_ms || 0);
    }
    return {
      count: results.length,
      all_cached: allCached,
      fetch_ms: Math.round(totalMs * 1000) / 1000,
      results,
    };
  }

  crawl(url, opts = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) throw new TypeError("url must be a non-empty HTTP/HTTPS URL");
    const maxPages = Number(opts.max_pages ?? 3);
    if (!Number.isFinite(maxPages) || maxPages < 1 || maxPages > 5) {
      throw new RangeError("max_pages must be between 1 and 5");
    }
    return this._request("POST", "/v1/crawl", {
      include_intel: true,
      ...opts,
      max_pages: Math.floor(maxPages),
      url: cleanUrl,
    });
  }
}

export const ScrapeIntelClient = CleanMDClient;
