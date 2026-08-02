/**
 * Live Grand Exchange prices.
 *
 * The only network request the plugin makes. The API sets
 * `Access-Control-Allow-Origin: *` and `Cache-Control: max-age=60`, so we can
 * call it straight from the page and refresh about once a minute.
 *
 * Responses are cached in localStorage so the tool opens instantly and still
 * works offline — with the price age shown, because a stale price silently
 * presented as current is how a calculator lies to you.
 */

import type { PriceMap, VolumeMap } from '../engine/disassembly.ts';

const BASE = 'https://prices.runescape.wiki/api/v2/rs';

/** Matches the API's own cache lifetime. */
const PRICE_TTL_MS = 60_000;
/** Volumes are a daily aggregate; refreshing hourly is plenty. */
const VOLUME_TTL_MS = 60 * 60_000;

const STORAGE_PREFIX = 'rs3inv.';

export interface PriceSnapshot {
  prices: PriceMap;
  volumes: VolumeMap;
  /** When we retrieved the prices. */
  fetchedAt: number;
  /** True when served from localStorage without a successful refresh. */
  fromCache: boolean;
  /** Set when the last refresh attempt failed. */
  error?: string;
}

interface CacheEntry<T> {
  at: number;
  data: T;
}

function readCache<T>(key: string): CacheEntry<T> | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as CacheEntry<T>;
    if (typeof parsed?.at !== 'number' || parsed.data === undefined) return undefined;
    return parsed;
  } catch {
    // Corrupt or unavailable storage is not worth failing over.
    return undefined;
  }
}

function writeCache<T>(key: string, data: T): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({ at: Date.now(), data }));
  } catch {
    // Quota exceeded or storage disabled — the app works without the cache.
  }
}

async function getJson<T>(path: string): Promise<T> {
  /*
   * This MUST stay a "simple" CORS request — no custom headers, no non-default
   * options. The API responds to the CORS preflight OPTIONS request with
   * HTTP 400, so adding any header that triggers preflight (including
   * `X-User-Agent`) makes every request fail in the browser.
   *
   * The wiki asks API consumers to identify themselves, and browsers forbid
   * setting User-Agent, so identification lives where it can: the appconfig
   * description, the README, and the descriptive UA sent by the build-time
   * fetch script.
   */
  const response = await fetch(`${BASE}${path}`, {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
  });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return (await response.json()) as T;
}

interface LatestResponse {
  data: PriceMap;
}
interface VolumesResponse {
  timestamp: number;
  data: VolumeMap;
}

/**
 * Fetch prices and volumes, falling back to cache on failure.
 * `force` bypasses the freshness check.
 */
export async function loadPrices(force = false): Promise<PriceSnapshot> {
  const cachedPrices = readCache<PriceMap>('prices');
  const cachedVolumes = readCache<VolumeMap>('volumes');
  const now = Date.now();

  const pricesFresh = cachedPrices && now - cachedPrices.at < PRICE_TTL_MS;
  const volumesFresh = cachedVolumes && now - cachedVolumes.at < VOLUME_TTL_MS;

  if (!force && pricesFresh && volumesFresh) {
    return {
      prices: cachedPrices.data,
      volumes: cachedVolumes.data,
      fetchedAt: cachedPrices.at,
      fromCache: true,
    };
  }

  try {
    const [latest, volumes] = await Promise.all([
      pricesFresh && !force
        ? Promise.resolve({ data: cachedPrices.data })
        : getJson<LatestResponse>('/latest'),
      volumesFresh && !force
        ? Promise.resolve({ data: cachedVolumes.data, timestamp: 0 })
        : getJson<VolumesResponse>('/volumes'),
    ]);

    writeCache('prices', latest.data);
    writeCache('volumes', volumes.data);

    return { prices: latest.data, volumes: volumes.data, fetchedAt: Date.now(), fromCache: false };
  } catch (err) {
    // Offline or the API is down: serve whatever we have and say so.
    if (cachedPrices) {
      return {
        prices: cachedPrices.data,
        volumes: cachedVolumes?.data ?? {},
        fetchedAt: cachedPrices.at,
        fromCache: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      prices: {},
      volumes: {},
      fetchedAt: 0,
      fromCache: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** "just now", "3m ago", "2h ago" — for the freshness indicator. */
export function describeAge(timestamp: number, now = Date.now()): string {
  if (!timestamp) return 'never';
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
