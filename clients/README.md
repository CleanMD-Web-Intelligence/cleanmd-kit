# CleanMD Client & MCP Integration Kit

Production-ready zero-dependency SDKs, TypeScript types, MCP server, Google Sheets add-on, and n8n starter workflows for the **CleanMD Web Intelligence & Crawl API** (`https://clean-md.apis.party`).

## Quick Links
- **Live Playground & Instant Free 1,000-Call Trial Key:** https://clean-md.apis.party/#trial
- **Hosted Streamable MCP Endpoint (15 free hourly calls/IP):** `https://clean-md.apis.party/mcp` (`/.well-known/mcp.json`)
- **Zero-Signup USDC Pay-Per-Use (`x402` Base & Polygon):** https://clean-md.apis.party/x402/docs
- **Verified Lead Lists & CSV Bundles:** https://clean-md.apis.party/lists (code `FOUNDING30` = 30% off)

## Authentication

| Integration Mode | Header / Env Variable | Base URL |
| :--- | :--- | :--- |
| **Direct Key** *(Recommended)* | `X-API-Key: cmd_live_...` or `Authorization: Bearer cmd_live_...` (`CLEANMD_API_KEY`) | `https://clean-md.apis.party` |
| **x402 USDC Pay-Per-Call** | `PAYMENT-SIGNATURE` / `X-PAYMENT` (Base & Polygon USDC) | `https://clean-md.apis.party/x402` |
| **RapidAPI** | `X-RapidAPI-Key` + `X-RapidAPI-Host` (`RAPIDAPI_KEY` + `RAPIDAPI_HOST`) | `https://<your-rapidapi-host>` |

Override the base URL anytime with `CLEANMD_BASE_URL` (e.g. for self-hosted `http://127.0.0.1:8008`).

Every response emits `X-Request-Id`, `X-Response-Time-Ms`, and `X-Cache` (`HIT` / `MISS`). Direct key calls also emit `X-Plan`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`.

---

## 1. AI Agents — MCP Server (`mcp_server.py`)
Exposes `scrape_to_markdown`, `enrich_domain_intel`, `batch_enrich_domains`, and `crawl_site` cleanly over stdio JSON-RPC 2.0 using Python 3 stdlib with HTTP/1.1 keep-alive connection reuse (`pip install` not required):

```json
{
  "mcpServers": {
    "cleanmd": {
      "command": "python3",
      "args": ["/ABS/PATH/TO/mcp_server.py"],
      "env": {
        "CLEANMD_API_KEY": "cmd_live_YOUR_KEY"
      }
    }
  }
}
```

## 2. Python SDK (`clients/python_sdk.py`)
Zero external packages — persistent HTTP/1.1 keep-alive connection reuse, automatic chunking on `batch()` / `intel_batch()`, and smart retries honoring `Retry-After` (skips wasted retries on `quota_exceeded`):

```python
from clients.python_sdk import CleanMDClient

with CleanMDClient(api_key="cmd_live_YOUR_KEY") as client:
    print(client.usage())
    print(client.metadata("https://example.com"))
    print(client.intel_batch(["stripe.com", "iana.org"]))
    crawl = client.crawl("https://iana.org", max_pages=3, include_pages=False, chunk_tokens=300)
```

## 3. Node.js 18+ / TypeScript (`clients/cleanmd.mjs` + `clients/cleanmd.d.ts`)
Zero external packages — native `fetch` keep-alive pooling with full endpoint coverage (`health`, `supported`, `usage`, `scrape`, `metadata`, `batch`, `intel`, `intelBatch`, `crawl`) and automatic `Retry-After` retries:

```js
import { CleanMDClient } from "./clients/cleanmd.mjs";

const client = new CleanMDClient({ apiKey: process.env.CLEANMD_API_KEY });
const meta = await client.metadata("https://example.com");
const intel = await client.intelBatch(["stripe.com", "iana.org"]);
const crawl = await client.crawl("https://iana.org", { max_pages: 3, chunk_tokens: 300 });
```

## 4. Google Sheets (`clients/google_sheets_enrich.gs`)
1. Open **Extensions -> Apps Script**, paste `clients/google_sheets_enrich.gs`, save, reload your Sheet.
2. Click **CleanMD -> Set API Key**, paste your `cmd_live_...` key.
3. Call `=ENRICH_DOMAINS(A2:A26)` (auto-chunks 25 domains/request with 6-hour caching and `429` backoff) or `=ENRICH_DOMAIN(A2)`.

## 5. n8n (`clients/n8n_workflow_preset.json`)
Import `clients/n8n_workflow_preset.json` and set `CLEANMD_API_KEY` inside your n8n environment (built-in retry-on-429 configured).
