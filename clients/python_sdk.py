#!/usr/bin/env python3
"""Zero-dependency production Python SDK for the CleanMD Web Intelligence API."""

from __future__ import annotations

import csv
import http.client
import json
import os
import random
import ssl
import threading
import time
import urllib.parse
from typing import Any


class CleanMDError(RuntimeError):
    """Structured error raised on CleanMD API HTTP/transport failures."""

    def __init__(
        self,
        status: int,
        body: Any,
        request_id: str = "",
        code: str = "",
        retry_after: float | None = None,
    ) -> None:
        self.status = status
        self.body = body
        self.request_id = request_id
        self.retry_after = retry_after
        if isinstance(body, dict):
            self.code = code or str(body.get("code") or "")
            detail = str(body.get("message") or body.get("error") or json.dumps(body, ensure_ascii=False))
        else:
            self.code = code
            detail = str(body)
        code_tag = f" [{self.code}]" if self.code else ""
        req_tag = request_id or "no-req-id"
        super().__init__(f"HTTP {status}{code_tag} ({req_tag}): {detail}")


ScrapeIntelError = CleanMDError


def _parse_retry_after(raw: str | None, default: float = 1.0, cap: float = 3.0) -> float:
    if not raw:
        return default
    try:
        val = float(raw.strip())
        if val > 0:
            return min(cap, max(0.25, val))
    except (ValueError, TypeError):
        pass
    return default


class CleanMDClient:
    """Thread-safe HTTP/1.1 keep-alive client for Direct Key (`X-API-Key`) or RapidAPI."""

    def __init__(
        self,
        api_key: str = "",
        rapidapi_key: str = "",
        rapidapi_host: str = "",
        base_url: str = "",
        timeout: float = 25.0,
        max_retries: int = 2,
    ) -> None:
        self.api_key = (
            api_key
            or os.environ.get("CLEANMD_API_KEY", "")
            or os.environ.get("API_KEY", "")
            or os.environ.get("SCRAPE_API_KEY", "")
        ).strip()
        self.rapidapi_key = (rapidapi_key or os.environ.get("RAPIDAPI_KEY", "")).strip()
        self.rapidapi_host = (rapidapi_host or os.environ.get("RAPIDAPI_HOST", "")).strip()
        self.timeout = max(1.0, float(timeout))
        self.max_retries = max(0, int(max_retries))

        resolved_url = (base_url or os.environ.get("CLEANMD_BASE_URL", "")).strip()
        if resolved_url:
            self.base_url = resolved_url.rstrip("/")
        elif self.rapidapi_host:
            self.base_url = f"https://{self.rapidapi_host}"
        else:
            self.base_url = "https://clean-md.apis.party"

        parts = urllib.parse.urlsplit(self.base_url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ValueError(f"invalid base_url: {self.base_url!r}")
        self._scheme = parts.scheme
        self._host = parts.hostname
        self._port = parts.port or (443 if self._scheme == "https" else 80)
        self._base_path = parts.path.rstrip("/")
        self._ssl_ctx = ssl.create_default_context() if self._scheme == "https" else None
        self._lock = threading.Lock()
        self._conn: http.client.HTTPConnection | None = None

    def __enter__(self) -> CleanMDClient:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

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

    def _get_conn_locked(self) -> http.client.HTTPConnection:
        if self._conn is None:
            if self._scheme == "https":
                self._conn = http.client.HTTPSConnection(
                    self._host,
                    self._port,
                    timeout=self.timeout,
                    context=self._ssl_ctx,
                )
            else:
                self._conn = http.client.HTTPConnection(
                    self._host,
                    self._port,
                    timeout=self.timeout,
                )
        else:
            self._conn.timeout = self.timeout
            if self._conn.sock is not None:
                try:
                    self._conn.sock.settimeout(self.timeout)
                except OSError:
                    self._close_conn_locked()
                    return self._get_conn_locked()
        return self._conn

    def _build_headers(self, has_payload: bool) -> dict[str, str]:
        headers = {
            "Accept": "application/json",
            "Connection": "keep-alive",
            "User-Agent": "CleanMD-SDK-Python/1.3 (+https://clean-md.apis.party)",
        }
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        if self.rapidapi_key:
            headers["X-RapidAPI-Key"] = self.rapidapi_key
        if self.rapidapi_host:
            headers["X-RapidAPI-Host"] = self.rapidapi_host
        if has_payload:
            headers["Content-Type"] = "application/json"
        return headers

    def _send_once(
        self,
        method: str,
        full_path: str,
        data: bytes | None,
        headers: dict[str, str],
    ) -> tuple[int, dict[str, str], str]:
        with self._lock:
            for stale_retry in range(2):
                conn = self._get_conn_locked()
                try:
                    conn.request(method, full_path, body=data, headers=headers)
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
        raise CleanMDError(502, {"error": "connection failed", "code": "network_error"})

    def _request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        full_path = f"{self._base_path}{path}" if path.startswith("/") else f"{self._base_path}/{path}"
        headers = self._build_headers(payload is not None)
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None

        for attempt in range(self.max_retries + 1):
            try:
                status, resp_headers, raw = self._send_once(method, full_path, data, headers)
            except TimeoutError as e:
                if attempt < self.max_retries:
                    time.sleep(min(2.5, 0.3 * (2**attempt) + random.uniform(0.0, 0.15)))
                    continue
                raise CleanMDError(
                    408,
                    {"error": f"Request timed out after {self.timeout}s: {e}", "code": "timeout"},
                ) from e
            except (OSError, http.client.HTTPException) as e:
                if attempt < self.max_retries:
                    time.sleep(min(2.5, 0.3 * (2**attempt) + random.uniform(0.0, 0.15)))
                    continue
                raise CleanMDError(
                    502,
                    {"error": f"Transport error: {e}", "code": "network_error"},
                ) from e

            req_id = resp_headers.get("x-request-id", "")
            try:
                body: Any = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                body = raw

            if 200 <= status < 300:
                if isinstance(body, dict):
                    return body
                return {"data": body}

            err_code = str(body.get("code") or "") if isinstance(body, dict) else ""
            throttle_reason = resp_headers.get("x-throttle-reason", "")
            retry_after_hdr = resp_headers.get("retry-after")
            is_quota_exhausted = status == 429 and (
                err_code == "quota_exceeded" or throttle_reason == "client_monthly_quota"
            )

            if status in (429, 502, 503, 504) and not is_quota_exhausted and attempt < self.max_retries:
                if status == 429:
                    wait_s = _parse_retry_after(retry_after_hdr, default=1.0, cap=3.0)
                else:
                    wait_s = _parse_retry_after(retry_after_hdr, default=min(2.5, 0.35 * (2**attempt)), cap=3.0)
                time.sleep(wait_s + random.uniform(0.0, 0.1))
                continue

            retry_val = _parse_retry_after(retry_after_hdr, default=0.0, cap=3600.0) if retry_after_hdr else None
            raise CleanMDError(status, body, req_id, code=err_code, retry_after=retry_val)

        raise CleanMDError(502, {"error": "request retries exhausted", "code": "retries_exhausted"})

    def health(self) -> dict[str, Any]:
        return self._request("GET", "/health")

    def supported(self) -> dict[str, Any]:
        return self._request("GET", "/v1/supported")

    def usage(self) -> dict[str, Any]:
        return self._request("GET", "/v1/usage")

    def scrape(
        self,
        url: str,
        include_intel: bool = True,
        include_metadata: bool = True,
        include_links: bool = False,
        chunk_tokens: int = 0,
        max_chars: int = 0,
        fresh: bool = False,
        mode: str = "",
        chunk_chars: int = 0,
        max_age: int | None = None,
    ) -> dict[str, Any]:
        clean_url = str(url or "").strip()
        if not clean_url:
            raise ValueError("url must be a non-empty HTTP/HTTPS URL")
        if max_chars < 0 or chunk_tokens < 0 or chunk_chars < 0 or (max_age is not None and max_age < 0):
            raise ValueError("max_chars, chunk_tokens, chunk_chars, and max_age must be >= 0")
        payload: dict[str, Any] = {
            "url": clean_url,
            "include_intel": include_intel,
            "include_metadata": include_metadata,
            "include_links": include_links,
            "fresh": fresh,
        }
        if mode.strip():
            payload["mode"] = mode.strip().lower()
        if chunk_tokens > 0:
            payload["chunk_tokens"] = int(chunk_tokens)
        if chunk_chars > 0:
            payload["chunk_chars"] = int(chunk_chars)
        if max_chars > 0:
            payload["max_chars"] = int(max_chars)
        if max_age is not None:
            payload["max_age"] = int(max_age)
        return self._request("POST", "/v1/scrape", payload)

    def metadata(self, url: str, fresh: bool = False, max_age: int | None = None) -> dict[str, Any]:
        clean_url = str(url or "").strip()
        if not clean_url:
            raise ValueError("url must be a non-empty HTTP/HTTPS URL")
        if max_age is not None and max_age < 0:
            raise ValueError("max_age must be >= 0")
        payload: dict[str, Any] = {"url": clean_url, "fresh": fresh}
        if max_age is not None:
            payload["max_age"] = int(max_age)
        return self._request("POST", "/v1/metadata", payload)

    def batch(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        if not items:
            raise ValueError("items must contain at least 1 scrape request")
        if len(items) <= 10:
            return self._request("POST", "/v1/batch", {"items": items})
        all_results: list[dict[str, Any]] = []
        for i in range(0, len(items), 10):
            res = self._request("POST", "/v1/batch", {"items": items[i : i + 10]})
            all_results.extend(res.get("results") or [])
        return {"count": len(all_results), "results": all_results}

    def intel(
        self,
        domain: str = "",
        cache_only: bool = False,
        fresh: bool = False,
        max_age: int | None = None,
        url: str = "",
    ) -> dict[str, Any]:
        clean_dom = str(domain or "").strip()
        clean_url = str(url or "").strip()
        if not clean_dom and not clean_url:
            raise ValueError("domain or url must be provided")
        if max_age is not None and max_age < 0:
            raise ValueError("max_age must be >= 0")
        payload: dict[str, Any] = {"cache_only": cache_only, "fresh": fresh}
        if clean_dom:
            payload["domain"] = clean_dom
        if clean_url:
            payload["url"] = clean_url
        if max_age is not None:
            payload["max_age"] = int(max_age)
        return self._request("POST", "/v1/intel", payload)

    def intel_batch(
        self,
        domains: list[str],
        cache_only: bool = False,
        fresh: bool = False,
        max_age: int | None = None,
    ) -> dict[str, Any]:
        clean = [str(d).strip() for d in domains if str(d).strip()]
        if not clean:
            raise ValueError("domains must contain at least 1 non-empty domain")
        if max_age is not None and max_age < 0:
            raise ValueError("max_age must be >= 0")
        base_payload: dict[str, Any] = {"cache_only": cache_only, "fresh": fresh}
        if max_age is not None:
            base_payload["max_age"] = int(max_age)
        if len(clean) <= 25:
            return self._request("POST", "/v1/intel", {"domains": clean, **base_payload})
        all_results: list[dict[str, Any]] = []
        all_cached = True
        total_ms = 0.0
        for i in range(0, len(clean), 25):
            res = self._request("POST", "/v1/intel", {"domains": clean[i : i + 25], **base_payload})
            all_results.extend(res.get("results") or [])
            all_cached = all_cached and bool(res.get("all_cached", False))
            total_ms += float(res.get("fetch_ms") or 0.0)
        return {
            "count": len(all_results),
            "all_cached": all_cached,
            "fetch_ms": round(total_ms, 3),
            "results": all_results,
        }

    def crawl(
        self,
        url: str,
        max_pages: int = 3,
        include_intel: bool = True,
        include_pages: bool = True,
        include_paths: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        chunk_tokens: int = 0,
        fresh: bool = False,
        include_metadata: bool = True,
        include_links: bool = False,
        chunk_chars: int = 0,
        max_chars: int = 0,
    ) -> dict[str, Any]:
        clean_url = str(url or "").strip()
        if not clean_url:
            raise ValueError("url must be a non-empty HTTP/HTTPS URL")
        if max_pages < 1 or max_pages > 5:
            raise ValueError("max_pages must be between 1 and 5")
        if chunk_tokens < 0 or chunk_chars < 0 or max_chars < 0:
            raise ValueError("chunk_tokens, chunk_chars, and max_chars must be >= 0")
        payload: dict[str, Any] = {
            "url": clean_url,
            "max_pages": int(max_pages),
            "include_intel": include_intel,
            "include_pages": include_pages,
            "include_metadata": include_metadata,
            "include_links": include_links,
            "fresh": fresh,
        }
        if include_paths:
            payload["include_paths"] = include_paths
        if exclude_paths:
            payload["exclude_paths"] = exclude_paths
        if chunk_tokens > 0:
            payload["chunk_tokens"] = int(chunk_tokens)
        if chunk_chars > 0:
            payload["chunk_chars"] = int(chunk_chars)
        if max_chars > 0:
            payload["max_chars"] = int(max_chars)
        return self._request("POST", "/v1/crawl", payload)

    def enrich_domains_to_csv(
        self,
        domains: list[str],
        out_csv: str,
        cache_only: bool = False,
        fresh: bool = False,
        max_age: int | None = None,
    ) -> int:
        unique_doms = list(dict.fromkeys(str(d).strip().lower() for d in domains if str(d).strip()))
        written = 0
        fields = [
            "domain", "alive", "title", "description", "emails", "phones", "tech_hints",
            "has_pricing_page", "is_hiring", "linkedin_urls", "x_urls",
            "github_urls", "pricing_urls", "careers_urls", "docs_urls", "error",
        ]
        out_dir = os.path.dirname(os.path.abspath(out_csv))
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)
        with open(out_csv, "w", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            for i in range(0, len(unique_doms), 25):
                res = self.intel_batch(unique_doms[i : i + 25], cache_only=cache_only, fresh=fresh, max_age=max_age)
                for item in res.get("results") or []:
                    intel = item.get("intel") or {}
                    socials = intel.get("social_profiles") or {}
                    w.writerow(
                        {
                            "domain": item.get("domain", ""),
                            "alive": str(bool(intel.get("alive", False))).lower(),
                            "title": item.get("title", ""),
                            "description": item.get("description", ""),
                            "emails": "|".join(intel.get("emails") or []),
                            "phones": "|".join(intel.get("phones") or []),
                            "tech_hints": "|".join(intel.get("tech_hints") or []),
                            "has_pricing_page": str(bool(intel.get("has_pricing_page", False))).lower(),
                            "is_hiring": str(bool(intel.get("is_hiring", False))).lower(),
                            "linkedin_urls": "|".join(socials.get("linkedin") or []),
                            "x_urls": "|".join(socials.get("x") or []),
                            "github_urls": "|".join(socials.get("github") or []),
                            "pricing_urls": "|".join(intel.get("pricing_urls") or []),
                            "careers_urls": "|".join(intel.get("careers_urls") or []),
                            "docs_urls": "|".join(intel.get("docs_urls") or []),
                            "error": item.get("error", ""),
                        }
                    )
                    written += 1
        return written


ScrapeIntelClient = CleanMDClient
