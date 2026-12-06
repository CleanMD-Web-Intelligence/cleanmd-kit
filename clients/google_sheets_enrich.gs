/**
 * CleanMD Google Sheets Plug-and-Play Enrichment Add-on (v2).
 * Features:
 *   - 6-hour ScriptCache per domain (cmd2_ prefix; prevents burning quota on reloads)
 *   - Clean 7-column output [Emails, Tech Stack, Has Pricing, Is Hiring, LinkedIn, Title, Status]
 *     so dead/DNS/timeout/TLS diagnostics land in Status without polluting the Emails column
 *   - Single-row `=ENRICH_DOMAIN(A2)` AND 25/req batch `=ENRICH_DOMAINS(A2:A26)`
 *   - Menu tools: Insert Header Row, Enrich Column A (Static Batch), Deep-Enrich Missing Emails (/v1/crawl)
 *   - Automatic retry on HTTP 429 rate limits & 502/503 transient errors
 *
 * IMPORTANT CREDIT TIP:
 *   Type `=ENRICH_DOMAINS(A2:A26)` ONCE in cell B2! Do NOT put `=ENRICH_DOMAINS(A2)` in B2 and
 *   drag down 25 rows (that sends 25 separate requests instead of 1 batched request).
 *   Or even simpler: click menu "CleanMD" -> "Enrich Column A (1 Batch Call / 25 Rows)".
 */

const CLEANMD_DEFAULT_BASE_URL = "https://clean-md.apis.party";
const CACHE_TTL_SEC = 21600; // 6 hours
const CLEANMD_CACHE_PREFIX = "cmd2_";
const MAX_SHEETS_CELL_CHARS = 48000;
const CLEANMD_HEADERS = [
  "Domain",
  "Emails",
  "Tech Stack",
  "Has Pricing",
  "Is Hiring",
  "LinkedIn",
  "Page Title",
  "Status"
];

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("CleanMD")
    .addItem("Insert Header Row (A1:H1)", "insertCleanMDHeaderRow")
    .addItem("Enrich Column A (1 Batch Call / 25 Rows)", "enrichActiveSheetBatch")
    .addItem("Deep-Enrich Missing Emails (/v1/crawl)", "deepEnrichMissingEmails")
    .addSeparator()
    .addItem("Set API Key (X-API-Key)", "setCleanMDKey")
    .addItem("Set Custom Base URL (Optional)", "setCleanMDBaseURL")
    .addItem("Check Monthly Quota (/v1/usage)", "showCleanMDUsage")
    .addItem("Clear Local Sheet Cache (cmd2)", "clearCleanMDLocalCache")
    .addToUi();
}

function setCleanMDKey() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt("Enter your CleanMD API Key (cmd_live_...):");
  if (res.getSelectedButton() === ui.Button.OK) {
    PropertiesService.getScriptProperties().setProperty("CLEANMD_API_KEY", res.getResponseText().trim());
    ui.alert("CleanMD API Key saved.");
  }
}

function setCleanMDBaseURL() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt("Enter CleanMD Base URL (leave blank for https://clean-md.apis.party):");
  if (res.getSelectedButton() === ui.Button.OK) {
    const val = res.getResponseText().trim().replace(/\/+$/, "");
    if (val) {
      PropertiesService.getScriptProperties().setProperty("CLEANMD_BASE_URL", val);
      ui.alert("Custom CleanMD Base URL saved: " + val);
    } else {
      PropertiesService.getScriptProperties().deleteProperty("CLEANMD_BASE_URL");
      ui.alert("Reset to default CleanMD Base URL: " + CLEANMD_DEFAULT_BASE_URL);
    }
  }
}

function showCleanMDUsage() {
  const ui = SpreadsheetApp.getUi();
  const res = _callCleanMD("get", "/v1/usage", null);
  ui.alert(JSON.stringify(res, null, 2));
}

function _cacheKey(prefix, raw) {
  const clean = String(raw || "").trim().toLowerCase();
  const cand = prefix + clean;
  if (cand.length <= 240) return cand;
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, clean);
  const hex = bytes
    .map(function (b) {
      return ("0" + ((b & 0xff)).toString(16)).slice(-2);
    })
    .join("");
  return prefix + hex;
}

function _cacheGet(cache, prefix, raw) {
  try {
    return cache.get(_cacheKey(prefix, raw));
  } catch (_) {
    return null;
  }
}

function _cachePut(cache, prefix, raw, val, ttlSec) {
  try {
    const s = String(val || "");
    if (s.length <= 90000) {
      cache.put(_cacheKey(prefix, raw), s, ttlSec);
    }
  } catch (_) {
    // Ignore ScriptCache size/quota errors cleanly.
  }
}

function _callCleanMD(method, path, payload) {
  const props = PropertiesService.getScriptProperties();
  const key = (props.getProperty("CLEANMD_API_KEY") || "").trim();
  if (!key) throw new Error("Set CLEANMD_API_KEY via CleanMD -> Set API Key first.");
  const baseUrl = (props.getProperty("CLEANMD_BASE_URL") || CLEANMD_DEFAULT_BASE_URL).replace(/\/+$/, "");

  const opts = {
    method: method,
    headers: {
      "X-API-Key": key,
      "Accept": "application/json",
      "User-Agent": "CleanMD-Sheets/1.3 (+https://clean-md.apis.party)"
    },
    muteHttpExceptions: true
  };
  if (payload !== null) {
    opts.contentType = "application/json";
    opts.payload = JSON.stringify(payload);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const resp = UrlFetchApp.fetch(baseUrl + path, opts);
    const code = resp.getResponseCode();
    const raw = resp.getContentText() || "";
    let data;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch (_) {
      data = { error: "HTTP " + code + ": " + raw.slice(0, 160) };
    }
    if (code >= 200 && code < 300) {
      return data;
    }
    const hdrs = resp.getAllHeaders ? resp.getAllHeaders() : {};
    const errCode = data && typeof data === "object" ? String(data.code || "") : "";
    const isQuota = code === 429 && errCode === "quota_exceeded";
    if ((code === 429 || code === 502 || code === 503 || code === 504) && !isQuota && attempt < 2) {
      const ra = Number(hdrs["Retry-After"] || hdrs["retry-after"] || 1);
      const waitMs = Math.min(3000, Math.max(250, (Number.isFinite(ra) && ra > 0 ? ra : 1) * 1000));
      Utilities.sleep(waitMs);
      continue;
    }
    if (data && typeof data === "object" && !data.error) {
      data.error = "HTTP " + code + (errCode ? " [" + errCode + "]" : "");
    }
    return data;
  }
  return { error: "CleanMD request failed after retries" };
}

function _cleanDomainInput(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^https?:\/\//i, "").split(/[/?#]/)[0].trim();
  return s;
}

function _classifyError(errMsg) {
  const s = String(errMsg || "").trim();
  const l = s.toLowerCase();
  if (!s) return "Error";
  if (l.indexOf("quota_exceeded") >= 0) return "Quota exhausted";
  if (l.indexOf("rate_limit") >= 0) return "Rate limited (retry)";
  if (l.indexOf("unauthorized") >= 0 || l.indexOf("http 401") >= 0) return "Invalid API key";
  if (l.indexOf("no such host") >= 0 || l.indexOf("dns lookup failed") >= 0 || l.indexOf("server misbehaving") >= 0) {
    return "Dead: DNS not found";
  }
  if (l.indexOf("x509") >= 0 || l.indexOf("certificate") >= 0 || l.indexOf("tls:") >= 0) {
    return "Dead: SSL/TLS error";
  }
  if (l.indexOf("context deadline exceeded") >= 0 || l.indexOf("i/o timeout") >= 0 || l.indexOf("timed out") >= 0) {
    return "Timeout";
  }
  if (l.indexOf("connection refused") >= 0 || l.indexOf("no route to host") >= 0 || l.indexOf("network is unreachable") >= 0) {
    return "Dead: Unreachable";
  }
  if (l.indexOf("soft_block") >= 0 || l.indexOf("http 403") >= 0 || l.indexOf("http 429") >= 0 || l.indexOf("http 503") >= 0 || l.indexOf("blocked") >= 0) {
    return "Blocked";
  }
  if (l.indexOf("http 502") >= 0 || l.indexOf("upstream fetch failed") >= 0 || l.indexOf("eof") >= 0) {
    return "Dead: Upstream unreachable";
  }
  return "Error: " + s.slice(0, 72);
}

function _emptyIntelRow(statusText) {
  if (!statusText) return ["", "", "", "", "", "", ""];
  return ["", "", false, false, "", "", statusText];
}

function _formatIntelRow(d) {
  if (!d || d.error) {
    return _emptyIntelRow(_classifyError((d && (d.message || d.error)) || "request failed"));
  }
  const intel = d.intel || {};
  const socials = intel.social_profiles || {};
  let status = "OK";
  if (intel.alive === false) {
    status = "Restricted / HTTP Down";
  } else if (intel.parked_or_login_wall) {
    status = "Parked / Login Wall";
  }
  return [
    (intel.emails || []).join(" | "),
    (intel.tech_hints || []).join(", "),
    Boolean(intel.has_pricing_page),
    Boolean(intel.is_hiring),
    (socials.linkedin || [])[0] || "",
    d.title || "",
    status
  ];
}

/**
 * Enrich a single domain returning [emails, tech_hints, has_pricing_page, is_hiring, linkedin, title, status].
 * @customfunction
 */
function ENRICH_DOMAIN(domain) {
  if (!domain) return [_emptyIntelRow("")];
  const clean = _cleanDomainInput(domain);
  if (!clean) return [_emptyIntelRow("")];
  const cache = CacheService.getScriptCache();
  const cached = _cacheGet(cache, CLEANMD_CACHE_PREFIX, clean);
  if (cached) return [JSON.parse(cached)];

  const d = _callCleanMD("post", "/v1/intel", { domain: clean, cache_only: false });
  const row = _formatIntelRow(d);
  if (d && !d.error) _cachePut(cache, CLEANMD_CACHE_PREFIX, clean, JSON.stringify(row), CACHE_TTL_SEC);
  return [row];
}

/**
 * Batch-enrich a column of domains (auto-chunked at 25 domains per HTTP request).
 * Type ONCE in B2: `=ENRICH_DOMAINS(A2:A26)` (do NOT drag `=ENRICH_DOMAINS(A2)` down rows).
 * @customfunction
 */
function ENRICH_DOMAINS(domainRange) {
  const flat = [].concat
    .apply([], Array.isArray(domainRange) ? domainRange : [[domainRange]])
    .map(_cleanDomainInput);
  const cache = CacheService.getScriptCache();
  const results = new Array(flat.length);
  const seenFetch = {};
  const toFetch = [];

  for (let i = 0; i < flat.length; i++) {
    const target = flat[i];
    if (!target) {
      results[i] = _emptyIntelRow("");
      continue;
    }
    const c = _cacheGet(cache, CLEANMD_CACHE_PREFIX, target);
    if (c) {
      results[i] = JSON.parse(c);
    } else if (!seenFetch[target]) {
      seenFetch[target] = true;
      toFetch.push(target);
    }
  }

  const byDom = {};
  for (let offset = 0; offset < toFetch.length; offset += 25) {
    const chunk = toFetch.slice(offset, offset + 25);
    const resp = _callCleanMD("post", "/v1/intel", { domains: chunk, cache_only: false });
    if (resp && resp.error) {
      const errStatus = _classifyError(resp.message || resp.error);
      chunk.forEach(function (dKey) {
        byDom[dKey] = _emptyIntelRow(errStatus);
      });
      continue;
    }
    (resp.results || []).forEach(function (item, idx) {
      const keyDom = chunk[idx] || _cleanDomainInput(item.domain);
      const formatted = _formatIntelRow(item);
      byDom[keyDom] = formatted;
      if (item.domain) byDom[_cleanDomainInput(item.domain)] = formatted;
      if (item && !item.error) _cachePut(cache, CLEANMD_CACHE_PREFIX, keyDom, JSON.stringify(formatted), CACHE_TTL_SEC);
    });
  }

  for (let i = 0; i < flat.length; i++) {
    if (!results[i]) results[i] = byDom[flat[i]] || _emptyIntelRow("not_found");
  }
  return results;
}

/**
 * Extract clean RAG Markdown from any public URL.
 * @customfunction
 */
function SCRAPE_MARKDOWN(url, maxChars) {
  if (!url) return "";
  const cleanUrl = String(url).trim();
  if (!cleanUrl) return "";
  const parsedMax = Number(maxChars);
  const limit =
    Number.isFinite(parsedMax) && parsedMax > 0
      ? Math.min(MAX_SHEETS_CELL_CHARS, Math.floor(parsedMax))
      : 1500;
  const d = _callCleanMD("post", "/v1/scrape", {
    url: cleanUrl,
    include_metadata: false,
    include_intel: false,
    max_chars: limit
  });
  if (!d) return "ERR: empty response";
  if (d.error) return "ERR: " + String(d.message || d.error);
  return String(d.markdown || "").slice(0, MAX_SHEETS_CELL_CHARS);
}

function _detectDomainStartRow(sheet) {
  const a1 = String(sheet.getRange(1, 1).getValue() || "").trim();
  const looksLikeDomain = a1.indexOf(".") >= 0 && !/\s/.test(a1);
  return looksLikeDomain ? 1 : 2;
}

function insertCleanMDHeaderRow() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSheet();
  const a1 = String(sheet.getRange(1, 1).getValue() || "").trim();
  if (a1 && a1.indexOf(".") >= 0 && !/\s/.test(a1)) {
    const confirm = ui.alert(
      "Shift rows down?",
      "Row 1 appears to hold a domain (" + a1 + "). Insert a blank header row above Row 1?",
      ui.ButtonSet.YES_NO
    );
    if (confirm !== ui.Button.YES) return;
    sheet.insertRowBefore(1);
  }
  sheet.getRange(1, 1, 1, CLEANMD_HEADERS.length).setValues([CLEANMD_HEADERS]).setFontWeight("bold");
  sheet.setFrozenRows(1);
}

function enrichActiveSheetBatch() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSheet();
  const lastRow = sheet.getLastRow();
  const startRow = _detectDomainStartRow(sheet);
  if (lastRow < startRow) {
    ui.alert("Add website domains to Column A starting at row " + startRow + " first.");
    return;
  }
  const colA = sheet.getRange(startRow, 1, lastRow - startRow + 1, 1).getValues();
  const rows = ENRICH_DOMAINS(colA);
  sheet.getRange(startRow, 2, rows.length, 7).setValues(rows);
  ui.alert("Enriched " + rows.length + " row(s) cleanly into Columns B:H.");
}

function deepEnrichMissingEmails() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSheet();
  const lastRow = sheet.getLastRow();
  const startRow = _detectDomainStartRow(sheet);
  if (lastRow < startRow) {
    ui.alert("No rows found in Column A.");
    return;
  }
  const data = sheet.getRange(startRow, 1, lastRow - startRow + 1, 8).getValues();
  const targets = [];
  for (let i = 0; i < data.length; i++) {
    const dom = _cleanDomainInput(data[i][0]);
    const existingEmails = String(data[i][1] || "").trim();
    const status = String(data[i][7] || "").trim();
    const skipDead =
      status.indexOf("Dead:") === 0 ||
      status.indexOf("Blocked") === 0 ||
      status.indexOf("Restricted") === 0 ||
      status.indexOf("Timeout") === 0 ||
      status.indexOf("Parked") === 0;
    if (dom && !existingEmails && !skipDead) {
      targets.push({ rowIdx: startRow + i, dom: dom, existing: data[i] });
    }
  }
  if (targets.length === 0) {
    ui.alert("No live rows with missing emails found.");
    return;
  }
  const batch = targets.slice(0, 25);
  const ok = ui.alert(
    "Deep-Enrich Missing Emails",
    "Crawl /contact, /kontakt, /impressum, and /about (max_pages=3) for " +
      batch.length +
      " live missing-email domain(s)? (" +
      targets.length +
      " total eligible)",
    ui.ButtonSet.YES_NO
  );
  if (ok !== ui.Button.YES) return;

  const cache = CacheService.getScriptCache();
  let foundCount = 0;
  for (let k = 0; k < batch.length; k++) {
    const t = batch[k];
    const resp = _callCleanMD("post", "/v1/crawl", {
      url: "https://" + t.dom + "/",
      max_pages: 3,
      include_pages: false,
      include_metadata: false,
      include_intel: true
    });
    if (!resp || resp.error) continue;
    const intel = resp.intel || {};
    const socials = intel.social_profiles || {};
    const emails = (intel.emails || []).join(" | ");
    if (emails) foundCount++;
    const tech = (intel.tech_hints || []).join(", ") || String(t.existing[2] || "");
    const linkedin = (socials.linkedin || [])[0] || String(t.existing[5] || "");
    const title = String(t.existing[6] || "") || resp.domain || "";
    const status = emails ? "OK (Deep Crawl)" : String(t.existing[7] || "OK");
    const updatedRow = [
      emails,
      tech,
      Boolean(intel.has_pricing_page || t.existing[3]),
      Boolean(intel.is_hiring || t.existing[4]),
      linkedin,
      title,
      status
    ];
    sheet.getRange(t.rowIdx, 2, 1, 7).setValues([updatedRow]);
    if (emails) _cachePut(cache, CLEANMD_CACHE_PREFIX, t.dom, JSON.stringify(updatedRow), CACHE_TTL_SEC);
  }
  ui.alert("Deep-crawl finished for " + batch.length + " domain(s). Recovered emails on " + foundCount + " domain(s).");
}

function clearCleanMDLocalCache() {
  const sheet = SpreadsheetApp.getActiveSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 1) return;
  const colA = sheet.getRange(1, 1, lastRow, 1).getValues();
  const keys = [];
  for (let i = 0; i < colA.length; i++) {
    const dom = _cleanDomainInput(colA[i][0]);
    if (dom) keys.push(_cacheKey(CLEANMD_CACHE_PREFIX, dom));
  }
  const cache = CacheService.getScriptCache();
  for (let offset = 0; offset < keys.length; offset += 100) {
    cache.removeAll(keys.slice(offset, offset + 100));
  }
  SpreadsheetApp.getUi().alert("Cleared local 6h ScriptCache for " + keys.length + " domain(s).");
}
