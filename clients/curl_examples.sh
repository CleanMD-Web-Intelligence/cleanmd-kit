#!/usr/bin/env bash
set -euo pipefail

# CleanMD plug-and-play smoke script.
# Export CLEANMD_API_KEY="cmd_live_..." (or RAPIDAPI_KEY + RAPIDAPI_HOST) before running.

BASE_URL="${CLEANMD_BASE_URL:-https://clean-md.apis.party}"
BASE_URL="${BASE_URL%/}"
if [[ -n "${CLEANMD_API_KEY:-}" ]]; then
  AUTH_HDR=(-H "X-API-Key: ${CLEANMD_API_KEY}")
elif [[ -n "${RAPIDAPI_KEY:-}" && -n "${RAPIDAPI_HOST:-}" ]]; then
  BASE_URL="https://${RAPIDAPI_HOST}"
  AUTH_HDR=(-H "X-RapidAPI-Key: ${RAPIDAPI_KEY}" -H "X-RapidAPI-Host: ${RAPIDAPI_HOST}")
else
  echo "Set CLEANMD_API_KEY=cmd_live_... (or RAPIDAPI_KEY + RAPIDAPI_HOST) first." >&2
  exit 1
fi

CURL_OPTS=(-sS --connect-timeout 5 --max-time 25 -H "Accept: application/json" -H "User-Agent: CleanMD-Curl/1.3")

echo "1) Health:"
curl "${CURL_OPTS[@]}" "${BASE_URL}/health"
echo -e "\n\n2) Account Usage (/v1/usage):"
curl "${CURL_OPTS[@]}" "${AUTH_HDR[@]}" "${BASE_URL}/v1/usage"
echo -e "\n\n3) Scrape URL + RAG Chunks (/v1/scrape):"
curl "${CURL_OPTS[@]}" -X POST "${BASE_URL}/v1/scrape" "${AUTH_HDR[@]}" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com","include_intel":true,"chunk_tokens":200}'
echo -e "\n\n4) Batch Domain Intel (/v1/intel):"
curl "${CURL_OPTS[@]}" -X POST "${BASE_URL}/v1/intel" "${AUTH_HDR[@]}" \
  -H "Content-Type: application/json" \
  -d '{"domains":["iana.org","example.com"]}'
echo -e "\n\n5) Bounded Site Crawl + RAG Chunks (/v1/crawl):"
curl "${CURL_OPTS[@]}" -X POST "${BASE_URL}/v1/crawl" "${AUTH_HDR[@]}" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://www.iana.org","max_pages":2,"include_intel":true,"chunk_tokens":200}'
echo ""
