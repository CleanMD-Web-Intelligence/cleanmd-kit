#!/usr/bin/env python3
"""Zero-dependency Model Context Protocol (MCP) stdio server for CleanMD API.

Exposes four MCP tools over JSON-RPC 2.0 stdin/stdout:
  - scrape_to_markdown: Clean Markdown, metadata, JSON-LD, B2B intel & RAG chunks
  - enrich_domain_intel: <2ms cached or live 60+ signal company & tech intel
  - batch_enrich_domains: Enrich up to 25 domains in parallel
  - crawl_site: Bounded multi-page site crawl (root + /pricing, /about, /docs)

Configuration via environment variables:
  Option 1 (Direct Key):  CLEANMD_API_KEY=<cmd_live_...> (aliases: API_KEY, SCRAPE_API_KEY)
  Option 2 (RapidAPI):    RAPIDAPI_KEY=<key> + RAPIDAPI_HOST=<host>
  Option 3 (Self-Hosted): SCRAPE_API_SECRET=<secret> + CLEANMD_BASE_URL=http://127.0.0.1:8008
"""

from __future__ import annotations

import http.client
import json
import os
import random
import ssl
import sys
import threading
import time
import urllib.parse
from typing import Any, Callable

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "cleanmd-mcp", "version": "1.3.0"}
DEFAULT_PUBLIC_URL = "https://clean-md.apis.party"

TOOLS_SPEC = [
    {
        "name": "scrape_to_markdown",
        "description": "Fetch a public webpage, RSS/XML, JSON, or PDF and return clean Markdown, metadata, JSON-LD, optional B2B intel, and heading-aware RAG chunks.",
        "inputSchema": {
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "description": "Public HTTP/HTTPS URL"},
                "include_metadata": {"type": "boolean", "default": True},
                "include_links": {"type": "boolean", "default": False},
                "include_intel": {"type": "boolean", "default": False},
                "mode": {"type": "string", "enum": ["article", "intel"], "default": "article"},
                "max_chars": {"type": "integer", "minimum": 0},
                "chunk_tokens": {"type": "integer", "minimum": 0, "description": "Split markdown into heading-aware chunks (~N tokens)"},
                "chunk_chars": {"type": "integer", "minimum": 0, "description": "Explicit max characters per RAG chunk"},
                "fresh": {"type": "boolean", "default": False},
                "max_age": {"type": "integer", "minimum": 0},
            },
        },
    },
    {
        "name": "enrich_domain_intel",
        "description": "Enrich a domain or URL with tech stack (60+ signals), emails, phones, social profiles, pricing/careers/docs URLs, and schema.org types.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "domain": {"type": "string", "description": "Domain name (e.g. stripe.com)"},
                "url": {"type": "string", "description": "Optional full HTTP/HTTPS URL"},
                "cache_only": {"type": "boolean", "default": False},
                "fresh": {"type": "boolean", "default": False},
                "max_age": {"type": "integer", "minimum": 0},
            },
        },
    },
    {
        "name": "batch_enrich_domains",
        "description": "Enrich up to 25 domains in parallel in one call (tech stack, emails, pricing/hiring signals, socials).",
        "inputSchema": {
            "type": "object",
            "required": ["domains"],
            "properties": {
                "domains": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "maxItems": 25,
                    "description": "List of domains (e.g. [\"stripe.com\", \"iana.org\"])",
                },
                "cache_only": {"type": "boolean", "default": False},
                "fresh": {"type": "boolean", "default": False},
                "max_age": {"type": "integer", "minimum": 0},
            },
        },
    },
    {
        "name": "crawl_site",
        "description": "Crawl up to 5 high-value same-site pages (root + /pricing, /about, /docs, /contact, /careers) and return merged Markdown, RAG chunks, and company intel.",
        "inputSchema": {
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "description": "Root public HTTP/HTTPS URL"},
                "max_pages": {"type": "integer", "minimum": 1, "maximum": 5, "default": 3},
                "include_intel": {"type": "boolean", "default": True},
                "include_pages": {"type": "boolean", "default": True},
                "include_metadata": {"type": "boolean", "default": True},
                "include_links": {"type": "boolean", "default": False},
                "include_paths": {"type": "array", "items": {"type": "string"}},
                "exclude_paths": {"type": "array", "items": {"type": "string"}},
                "chunk_tokens": {"type": "integer", "minimum": 0},
                "chunk_chars": {"type": "integer", "minimum": 0},
                "max_chars": {"type": "integer", "minimum": 0},
                "fresh": {"type": "boolean", "default": False},
            },
        },
    },
]


def _parse_retry_after(raw: str | None, default: float = 1.0, cap: float = 2.5) -> float:
    if not raw:
        return default
    try:
        val = float(raw.strip())
        if val > 0:
            return min(cap, max(0.25, val))
    except (ValueError, TypeError):
        pass
    return default


class CleanMDMCPClient:
    """Thread-safe HTTP/1.1 keep-alive client with retries for Direct Key, RapidAPI, or Self-Hosted."""

    def __init__(self) -> None:
        self.api_key = (
            os.environ.get("CLEANMD_API_KEY", "")
            or os.environ.get("API_KEY", "")
            or os.environ.get("SCRAPE_API_KEY", "")
        ).strip()
        self.rapidapi_key = os.environ.get("RAPIDAPI_KEY", "").strip()
        self.rapidapi_host = os.environ.get("RAPIDAPI_HOST", "").strip()
        self.proxy_secret = os.environ.get("SCRAPE_API_SECRET", os.environ.get("RAPIDAPI_PROXY_SECRET", "")).strip()

        explicit_url = os.environ.get("CLEANMD_BASE_URL", os.environ.get("SCRAPE_API_URL", "")).strip()
        if explicit_url:
            self.base_url = explicit_url.rstrip("/")
        elif self.rapidapi_host:
            self.base_url = f"https://{self.rapidapi_host}"
        elif self.api_key:
            self.base_url = DEFAULT_PUBLIC_URL
        else:
            self.base_url = "http://127.0.0.1:8008"

        parts = urllib.parse.urlsplit(self.base_url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ValueError(f"invalid CLEANMD_BASE_URL: {self.base_url!r}")
        self._scheme = parts.scheme
        self._host = parts.hostname
        self._port = parts.port or (443 if self._scheme == "https" else 80)
        self._base_path = parts.path.rstrip("/")
        self._ssl_ctx = ssl.create_default_context() if self._scheme == "https" else None
        self._lock = threading.Lock()
        self._conn: http.client.HTTPConnection | None = None

    def close(self) -> None:
        with self._lock:
            self._close_conn_locked()

    def _close_conn_locked(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def _get_conn_locked(self, timeout: float) -> http.client.HTTPConnection:
        if self._conn is None:
            if self._scheme == "https":
                self._conn = http.client.HTTPSConnection(
                    self._host,
                    self._port,
                    timeout=timeout,
                    context=self._ssl_ctx,
                )
            else:
                self._conn = http.client.HTTPConnection(self._host, self._port, timeout=timeout)
        else:
            self._conn.timeout = timeout
            if self._conn.sock is not None:
                try:
                    self._conn.sock.settimeout(timeout)
                except OSError:
                    self._close_conn_locked()
                    return self._get_conn_locked(timeout)
        return self._conn

    def _send_once(
        self,
        full_path: str,
        data: bytes,
        headers: dict[str, str],
        timeout: float,
    ) -> tuple[int, dict[str, str], str]:
        with self._lock:
            for stale_retry in range(2):
                conn = self._get_conn_locked(timeout)
                try:
                    conn.request("POST", full_path, body=data, headers=headers)
                    resp = conn.getresponse()
                    raw = resp.read().decode("utf-8", errors="replace")
                    resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                    if resp_headers.get("connection", "").lower() == "close":
                        self._close_conn_locked()
                    return resp.status, resp_headers, raw
                except (
                    http.client.RemoteDisconnected,
                    http.client.BadStatusLine,
                    BrokenPipeError,
                    ConnectionResetError,
                    EOFError,
                ):
                    self._close_conn_locked()
                    if stale_retry == 0:
                        continue
                    raise
                except Exception:
                    self._close_conn_locked()
                    raise
        raise OSError("connection failed")

    def post_json(self, path: str, payload: dict[str, Any], timeout: float = 25.0) -> tuple[int, dict[str, Any]]:
        full_path = f"{self._base_path}{path}" if path.startswith("/") else f"{self._base_path}/{path}"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Connection": "keep-alive",
            "User-Agent": "CleanMD-MCP/1.3 (+https://clean-md.apis.party)",
        }
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        if self.rapidapi_key:
            headers["X-RapidAPI-Key"] = self.rapidapi_key
        if self.rapidapi_host:
            headers["X-RapidAPI-Host"] = self.rapidapi_host
        if self.proxy_secret:
            headers["X-RapidAPI-Proxy-Secret"] = self.proxy_secret

        for attempt in range(3):
            try:
                status, resp_headers, raw = self._send_once(full_path, data, headers, timeout)
            except TimeoutError as e:
                if attempt < 2:
                    time.sleep(0.3 * (attempt + 1))
                    continue
                return 408, {"error": f"Request timed out after {timeout}s: {e}", "code": "timeout"}
            except Exception as e:
                if attempt < 2:
                    time.sleep(0.25 * (attempt + 1) + random.uniform(0.0, 0.1))
                    continue
                return 502, {"error": str(e), "code": "network_error"}

            try:
                body: Any = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                body = {"error": raw or f"HTTP {status}"}
            if not isinstance(body, dict):
                body = {"data": body}

            err_code = str(body.get("code") or "")
            throttle_reason = resp_headers.get("x-throttle-reason", "")
            is_quota = status == 429 and (
                err_code == "quota_exceeded" or throttle_reason == "client_monthly_quota"
            )
            if status in (429, 502, 503, 504) and not is_quota and attempt < 2:
                wait_s = _parse_retry_after(resp_headers.get("retry-after"), default=0.5 * (attempt + 1), cap=2.5)
                time.sleep(wait_s + random.uniform(0.0, 0.1))
                continue
            return status, body
        return 502, {"error": "request failed"}


ScrapeAPIClient = CleanMDMCPClient


def _validate_tool_args(name: str, args: dict[str, Any]) -> str | None:
    if name in ("scrape_to_markdown", "crawl_site"):
        if not str(args.get("url") or "").strip():
            return "Missing required parameter 'url' (expected public http:// or https:// URL)."
    elif name == "enrich_domain_intel":
        if not str(args.get("domain") or "").strip() and not str(args.get("url") or "").strip():
            return "Provide either 'domain' (e.g. 'stripe.com') or 'url'."
    elif name == "batch_enrich_domains":
        doms = args.get("domains")
        if not isinstance(doms, list) or len(doms) == 0:
            return "Missing required non-empty 'domains' list (1-25 items)."
        if len(doms) > 25:
            return "Parameter 'domains' accepts at most 25 items per call."
    return None


def call_mcp_tool(
    name: str,
    arguments: dict[str, Any],
    post_fn: Callable[[str, dict[str, Any]], tuple[int, dict[str, Any]]],
) -> dict[str, Any]:
    routes = {
        "scrape_to_markdown": "/v1/scrape",
        "enrich_domain_intel": "/v1/intel",
        "batch_enrich_domains": "/v1/intel",
        "crawl_site": "/v1/crawl",
    }
    path = routes.get(name)
    if path is None:
        return {"isError": True, "content": [{"type": "text", "text": f"Unknown tool: {name}"}]}
    if not isinstance(arguments, dict):
        return {"isError": True, "content": [{"type": "text", "text": "Tool arguments must be a JSON object."}]}
    err_msg = _validate_tool_args(name, arguments)
    if err_msg:
        return {"isError": True, "content": [{"type": "text", "text": err_msg}]}

    status, data = post_fn(path, arguments)
    if status >= 400:
        return {
            "isError": True,
            "content": [{"type": "text", "text": f"HTTP {status}: {json.dumps(data, ensure_ascii=False)}"}],
        }
    return {
        "isError": False,
        "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False, indent=2)}],
    }


def handle_jsonrpc_message(
    msg: dict[str, Any],
    post_fn: Callable[[str, dict[str, Any]], tuple[int, dict[str, Any]]],
) -> dict[str, Any] | None:
    if not isinstance(msg, dict):
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}

    req_id = msg.get("id")
    method = msg.get("method", "")
    raw_params = msg.get("params")
    if raw_params is not None and not isinstance(raw_params, dict):
        if req_id is None:
            return None
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Invalid params"}}
    params = raw_params or {}

    if not isinstance(method, str):
        if req_id is None:
            return None
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32600, "message": "Invalid Request"}}

    if method.startswith("notifications/") or req_id is None:
        return None
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS_SPEC}}
    if method == "tools/call":
        args = params.get("arguments")
        if args is None:
            args = {}
        res = call_mcp_tool(str(params.get("name", "")), args, post_fn)
        return {"jsonrpc": "2.0", "id": req_id, "result": res}
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def print_claude_config_snippet() -> None:
    script_path = os.path.abspath(__file__)
    snippet = {
        "mcpServers": {
            "cleanmd": {
                "command": "python3",
                "args": [script_path],
                "env": {"CLEANMD_API_KEY": "<YOUR_CLEANMD_API_KEY>"},
            }
        }
    }
    sys.stdout.write(json.dumps(snippet, indent=2) + "\n")


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--print-config":
        print_claude_config_snippet()
        return 0
    client = CleanMDMCPClient()
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                err = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
                sys.stdout.write(json.dumps(err) + "\n")
                sys.stdout.flush()
                continue
            resp = handle_jsonrpc_message(msg, client.post_json)
            if resp is not None:
                sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
                sys.stdout.flush()
    finally:
        client.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
