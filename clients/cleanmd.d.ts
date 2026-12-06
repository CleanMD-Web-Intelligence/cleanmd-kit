export interface ErrorBody {
  error: string;
  code?: string;
  message?: string;
}

export interface HealthResponse {
  status: string;
  service: string;
  ram_state: "green" | "yellow" | "red";
  zone: "GREEN" | "YELLOW" | "RED";
  in_flight: number;
  max_flight: number;
  bulk_in_flight?: number;
  bulk_max_flight?: number;
  ext_in_flight?: number;
  ext_idle_ms?: number;
  yield_bulk?: boolean;
  yield_reason?: string;
  mem_avail_mb: number;
  heap_mb: number;
  r429?: number;
  err5xx?: number;
  uds_queue_len?: number;
  uds_queue_cap?: number;
  uds_puts_ok?: number;
  uds_puts_drop?: number;
  uds_put_errs?: number;
  total_reqs?: number;
  success_reqs?: number;
  total_us?: number;
  single_reqs?: number;
  single_us?: number;
  batch_reqs?: number;
  batch_items?: number;
  batch_us?: number;
  threats_blocked?: number;
  client_keys_loaded?: number;
  hdd?: Record<string, unknown>;
}

export interface SupportedResponse {
  service: string;
  product: string;
  max_batch_size: number;
  max_intel_batch: number;
  max_crawl_pages: number;
  max_html_mb: number;
  cache_ttl_sec: number;
  cold_ttl_sec: number;
  fresh_max_age_sec: number;
  fetch_timeout_sec: number;
  bulk_fetch_timeout_sec: number;
  yield_idle_ms: number;
  max_redirects: number;
  auth_headers: string[];
  endpoints: string[];
  ssrf_policy: Record<string, unknown>;
  mcp_tool: Record<string, unknown>;
  mcp_tools: string[];
}

export interface UsageResponse {
  auth_mode: "direct_key" | "rapidapi_gateway" | "open" | string;
  client?: string;
  id?: string;
  plan?: string;
  month: string;
  requests_used?: number;
  monthly_quota?: number;
  remaining?: number;
  rate_limit_rps?: number;
  expires_at?: number;
}

export interface ScrapeMetadata {
  description?: string;
  canonical?: string;
  lang?: string;
  author?: string;
  published_time?: string;
  og?: Record<string, string>;
  twitter?: Record<string, string>;
}

export interface DomainIntel {
  domain: string;
  tld: string;
  alive: boolean;
  parked_or_login_wall?: boolean;
  social_profiles?: Record<string, string[]>;
  tech_hints?: string[];
  schema_types?: string[];
  contact_links?: string[];
  emails?: string[];
  phones?: string[];
  pricing_urls?: string[];
  careers_urls?: string[];
  docs_urls?: string[];
  app_store_urls?: string[];
  has_pricing_page?: boolean;
  is_hiring?: boolean;
}

export interface MarkdownChunk {
  index: number;
  heading?: string;
  markdown: string;
  word_count: number;
  char_count: number;
  estimated_tokens: number;
}

export interface ScrapeOptions {
  include_links?: boolean;
  include_metadata?: boolean;
  include_intel?: boolean;
  mode?: "article" | "intel";
  max_chars?: number;
  chunk_tokens?: number;
  chunk_chars?: number;
  fresh?: boolean;
  max_age?: number;
}

export interface ScrapeBatchItemInput extends ScrapeOptions {
  url: string;
}

export interface ScrapeResponse {
  url: string;
  final_url: string;
  status_code: number;
  content_type?: string;
  title: string;
  markdown: string;
  word_count: number;
  char_count: number;
  estimated_tokens: number;
  js_shell_warning: boolean;
  cached: boolean;
  age_sec: number;
  fetch_ms: number;
  metadata?: ScrapeMetadata;
  json_ld?: Array<Record<string, unknown>>;
  links?: string[];
  intel?: DomainIntel;
  chunks?: MarkdownChunk[];
}

export interface MetadataOptions {
  fresh?: boolean;
  max_age?: number;
}

export interface MetadataResponse {
  url: string;
  final_url: string;
  status_code: number;
  title: string;
  description?: string;
  canonical?: string;
  lang?: string;
  author?: string;
  published_time?: string;
  og?: Record<string, string>;
  twitter?: Record<string, string>;
  json_ld: Array<Record<string, unknown>>;
  intel?: DomainIntel;
  cached: boolean;
  age_sec: number;
  fetch_ms: number;
}

export interface BatchScrapeItem extends ScrapeResponse {
  error?: string;
}

export interface BatchScrapeResponse {
  count: number;
  results: BatchScrapeItem[];
}

export interface IntelOptions {
  domain?: string;
  url?: string;
  cache_only?: boolean;
  fresh?: boolean;
  max_age?: number;
}

export interface IntelResponse {
  url: string;
  final_url: string;
  domain: string;
  title?: string;
  description?: string;
  word_count: number;
  cached: boolean;
  cache_layer?: string;
  age_sec: number;
  fetch_ms: number;
  intel: DomainIntel;
}

export interface BatchIntelItem {
  domain: string;
  url?: string;
  final_url?: string;
  title?: string;
  description?: string;
  word_count?: number;
  cached?: boolean;
  cache_layer?: string;
  age_sec?: number;
  fetch_ms?: number;
  intel?: DomainIntel;
  error?: string;
}

export interface BatchIntelResponse {
  count: number;
  all_cached: boolean;
  fetch_ms: number;
  results: BatchIntelItem[];
}

export interface CrawlOptions {
  max_pages?: number;
  include_intel?: boolean;
  include_pages?: boolean;
  include_metadata?: boolean;
  include_links?: boolean;
  include_paths?: string[];
  exclude_paths?: string[];
  chunk_tokens?: number;
  chunk_chars?: number;
  max_chars?: number;
  fresh?: boolean;
}

export interface CrawlPageOut {
  url: string;
  final_url?: string;
  status_code?: number;
  title?: string;
  word_count: number;
  char_count: number;
  estimated_tokens: number;
  cached: boolean;
  fetch_ms: number;
  metadata?: ScrapeMetadata;
  links?: string[];
  error?: string;
}

export interface CrawlResponse {
  url: string;
  final_url: string;
  domain: string;
  max_pages: number;
  pages_crawled: number;
  combined_markdown: string;
  total_words: number;
  total_chars: number;
  estimated_tokens: number;
  fetch_ms: number;
  intel?: DomainIntel;
  pages?: CrawlPageOut[];
  chunks?: MarkdownChunk[];
}

export interface CleanMDOptions {
  apiKey?: string;
  rapidapiKey?: string;
  rapidapiHost?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export declare class CleanMDError extends Error {
  status: number;
  body: ErrorBody | unknown;
  requestId: string;
  code: string;
  retryAfter: number | null;
}

export declare const ScrapeIntelError: typeof CleanMDError;

export declare class CleanMDClient {
  constructor(options?: CleanMDOptions);
  health(): Promise<HealthResponse>;
  supported(): Promise<SupportedResponse>;
  usage(): Promise<UsageResponse>;
  scrape(url: string, opts?: ScrapeOptions): Promise<ScrapeResponse>;
  metadata(url: string, opts?: MetadataOptions): Promise<MetadataResponse>;
  batch(items: ScrapeBatchItemInput[]): Promise<BatchScrapeResponse>;
  intel(domain: string, opts?: Omit<IntelOptions, "domain">): Promise<IntelResponse>;
  intel(opts: IntelOptions): Promise<IntelResponse>;
  intelBatch(
    domains: string[],
    opts?: { cache_only?: boolean; fresh?: boolean; max_age?: number },
  ): Promise<BatchIntelResponse>;
  crawl(url: string, opts?: CrawlOptions): Promise<CrawlResponse>;
}

export declare const ScrapeIntelClient: typeof CleanMDClient;
