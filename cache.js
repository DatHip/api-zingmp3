const NodeCache = require("node-cache")

const STALE_MULTIPLIER = Number(process.env.CACHE_STALE_MULT || 3)
const MAX_KEYS = Number(process.env.CACHE_MAX_KEYS || 5000)
const BREAKER_WINDOW_MS = Number(process.env.BREAKER_WINDOW_MS || 30_000)
const BREAKER_THRESHOLD = Number(process.env.BREAKER_THRESHOLD || 3)
const BREAKER_OPEN_MS = Number(process.env.BREAKER_OPEN_MS || 5 * 60_000)

// On Vercel every instance is short-lived and there are N of them, so the
// in-memory layer below (store / inFlight / breaker) is best-effort only —
// the real protection is the CDN Cache-Control written by setCdnCache().
// Self-hosted, the same code is the primary cache. Anything that depends on
// surviving past the response (background revalidation) is disabled on
// serverless because the instance is frozen the moment we finish writing.
const IS_SERVERLESS = Boolean(process.env.VERCEL)

const STATIC_TTL = { ttl: 3600, swr: 86400, browserTtl: 300 }
const CATALOG_TTL = { ttl: 3600, swr: 86400, browserTtl: 600 }
const SEARCH_TTL = { ttl: 600, swr: 3600, browserTtl: 120 }
// Vercel Edge only caches 200/404/410/3xx (not 451). Returning a 200 payload
// for geo-blocked tracks lets Vercel Edge + browsers cache the verdict for 1h+
// instead of invoking the serverless function on every click.
const GEO_BLOCK_ROUTE = { ttl: 3600, swr: 86400, browserTtl: 3600 }

// ttl: seconds Vercel Edge CDN serves fresh (s-maxage) and in-memory stays fresh.
// swr: seconds Vercel Edge CDN serves stale while revalidating asynchronously.
// browserTtl: seconds browsers cache locally (max-age), cutting Vercel CDN requests.
// query: the only query params that belong in the cache key — everything else is
// dropped so `?utm_source=x` can't grow the in-memory key space.
const ROUTES = {
   "/api/home": STATIC_TTL,
   "/api/homechart": STATIC_TTL,
   "/api/newreleasechart": STATIC_TTL,
   "/api/top100": CATALOG_TTL,
   "/api/hubhome": CATALOG_TTL,
   "/api/radio": STATIC_TTL,
   "/api/recommendkeyword": CATALOG_TTL,
   "/api/songlyrics": { ttl: 86400, swr: 86400, browserTtl: 3600 },
   "/api/songinfo": CATALOG_TTL,
   // Signed stream URLs carry expiring tokens — keep edge & browser cache short
   // (3 min edge, 1 min browser) so playback links never go stale while still
   // absorbing bursts on popular tracks.
   "/api/song": { ttl: 180, swr: 60, browserTtl: 60 },
   "/api/artist": CATALOG_TTL,
   "/api/playlist": STATIC_TTL,
   "/api/hubdetails": CATALOG_TTL,
   "/api/categorymv": CATALOG_TTL,
   "/api/mv": STATIC_TTL,
   "/api/events": STATIC_TTL,
   "/api/eventinfo": STATIC_TTL,
   "/api/weekchart": { ...CATALOG_TTL, query: ["week", "year"] },
   "/api/suggestedplaylists": CATALOG_TTL,
   "/api/newfeeds": { ...SEARCH_TTL, query: ["id", "page"] },
   "/api/searchall": { ...SEARCH_TTL, query: ["keyword"] },
   "/api/searchtype": { ...SEARCH_TTL, query: ["keyword", "type", "page", "count"] },
   "/api/suggestionkeyword": { ttl: 300, swr: 1800, browserTtl: 60, query: ["keyword"] },
   "/api/listmv": { ...STATIC_TTL, query: ["id", "page", "count", "sort"] },
}

// Entries expire on their own (ttl passed to store.set) and the store is
// bounded, so a flood of distinct search keywords can't grow it without limit.
const store = new NodeCache({ stdTTL: 0, checkperiod: 120, useClones: false, maxKeys: MAX_KEYS })
const inFlight = new Set()
// Coalesce concurrent cache misses for the same key within one instance so a
// sudden burst doesn't stampede upstream Zing with duplicate requests.
const inFlightMiss = new Map()
const breaker = new Map()

function routeFor(path) {
   for (const key of Object.keys(ROUTES)) {
      if (path === key || path.startsWith(key + "/")) return ROUTES[key]
   }
   return null
}

function ttlFor(url) {
   const route = routeFor(url.split("?")[0])
   return route ? route.ttl : 0
}

// Normalized so `?a=1&b=2`, `?b=2&a=1` and `?a=1&b=2&junk=x` share one entry.
function cacheKey(req) {
   const path = req.originalUrl.split("?")[0]
   const route = routeFor(path)
   const allowed = route?.query
   if (!allowed?.length) return path
   const parts = []
   for (const name of [...allowed].sort()) {
      const value = req.query[name]
      if (value !== undefined && value !== "") parts.push(`${name}=${value}`)
   }
   return parts.length ? `${path}?${parts.join("&")}` : path
}

function breakerOpen(key) {
   const b = breaker.get(key)
   return Boolean(b && b.openUntil > Date.now())
}

// The breaker exists to stop hammering an upstream that is down. A verdict
// Zing delivered on purpose — not found, or licensed out of our region — is
// not an outage, and counting it would take one permanently unplayable track
// and open the circuit for every caller of that key.
function isOutage(err) {
   const status = err?.status
   return !(status >= 400 && status < 500)
}

function recordFail(key) {
   const now = Date.now()
   const b = breaker.get(key) || { fails: [], openUntil: 0 }
   b.fails = b.fails.filter((t) => now - t < BREAKER_WINDOW_MS)
   b.fails.push(now)
   if (b.fails.length >= BREAKER_THRESHOLD) b.openUntil = now + BREAKER_OPEN_MS
   breaker.set(key, b)
}

function recordSuccess(key) {
   breaker.delete(key)
}

function isWithinStaleWindow(entry, ttl) {
   const age = (Date.now() - entry.storedAt) / 1000
   return age < ttl * STALE_MULTIPLIER
}

// maxKeys makes store.set throw once the cache is full. A failed write just
// means the next request is a miss, which is strictly better than crashing the
// request that happened to be the one to hit the ceiling.
function put(key, body, ttl, cacheRoute) {
   try {
      store.set(key, { body, storedAt: Date.now(), ttl, cacheRoute }, Math.ceil(ttl * STALE_MULTIPLIER))
   } catch {
      /* cache full — serve uncached */
   }
}

function geoBlockPayload(err) {
   return {
      err: err?.upstream?.err ?? -201,
      reason: "region",
      msg: err?.message || "Bài này bị Zing giới hạn theo quốc gia.",
      data: null,
   }
}

function setCdnCache(res, route) {
   // Vercel Edge / CDN + browser caching.
   // max-age caches in the browser (cuts CDN requests), s-maxage caches at
   // Vercel Edge (cuts Function Invocations), stale-while-revalidate lets edge
   // serve stale while refreshing asynchronously in the background.
   const swr = route.swr ?? route.ttl * STALE_MULTIPLIER
   const maxAgePart = route.browserTtl ? `max-age=${route.browserTtl}, ` : ""
   res.setHeader("Cache-Control", `public, ${maxAgePart}s-maxage=${route.ttl}, stale-while-revalidate=${swr}`)
}

function circuitOpenResponse(res) {
   res.setHeader("X-Cache", "CIRCUIT-OPEN")
   res.setHeader("Cache-Control", "no-store")
   return res.status(503).json({ err: 1, msg: "upstream circuit open" })
}

async function cachedFetch(req, res, fetcher) {
   const key = cacheKey(req)
   const route = routeFor(key.split("?")[0])
   const ttl = route ? route.ttl : 0

   if (!ttl) {
      if (breakerOpen(key)) return circuitOpenResponse(res)
      try {
         const body = await fetcher()
         recordSuccess(key)
         res.setHeader("X-Cache", "BYPASS")
         return res.json(body)
      } catch (err) {
         if (isOutage(err)) recordFail(key)
         throw err
      }
   }

   // NOTE: useClones is false, so `entry.body` is handed out by reference.
   // Never mutate a response body downstream of this point or the cache is
   // poisoned for every subsequent hit.
   const entry = store.get(key)

   if (entry) {
      const entryTtl = entry.ttl || ttl
      const entryRoute = entry.cacheRoute || route
      const age = (Date.now() - entry.storedAt) / 1000
      if (age < entryTtl) {
         setCdnCache(res, entryRoute)
         res.setHeader("X-Cache", "HIT")
         return res.json(entry.body)
      }
      // Serve-stale-and-revalidate only works where the process outlives the
      // response. On serverless we fall through to a blocking fetch and let the
      // edge's stale-while-revalidate absorb the latency instead; otherwise the
      // revalidation is killed mid-flight and `inFlight` leaks the key forever.
      if (!IS_SERVERLESS && isWithinStaleWindow(entry, entryTtl)) {
         setCdnCache(res, entryRoute)
         res.setHeader("X-Cache", "STALE")
         res.json(entry.body)
         if (!inFlight.has(key) && !breakerOpen(key)) {
            inFlight.add(key)
            fetcher()
               .then((body) => {
                  put(key, body, ttl, route)
                  recordSuccess(key)
               })
               .catch((err) => {
                  if (err?.status === 451) {
                     put(key, geoBlockPayload(err), GEO_BLOCK_ROUTE.ttl, GEO_BLOCK_ROUTE)
                     return
                  }
                  if (isOutage(err)) recordFail(key)
               })
               .finally(() => inFlight.delete(key))
         }
         return
      }
   }

   if (breakerOpen(key)) {
      if (entry) {
         setCdnCache(res, entry.cacheRoute || route)
         res.setHeader("X-Cache", "STALE-CIRCUIT")
         return res.json(entry.body)
      }
      return circuitOpenResponse(res)
   }

   try {
      let pending = inFlightMiss.get(key)
      if (!pending) {
         pending = Promise.resolve()
            .then(() => fetcher())
            .then((body) => {
               put(key, body, ttl, route)
               recordSuccess(key)
               return { body, cacheRoute: route }
            })
            .catch((err) => {
               if (err?.status === 451) {
                  const body = geoBlockPayload(err)
                  put(key, body, GEO_BLOCK_ROUTE.ttl, GEO_BLOCK_ROUTE)
                  return { body, cacheRoute: GEO_BLOCK_ROUTE }
               }
               if (isOutage(err)) recordFail(key)
               throw err
            })
            .finally(() => {
               inFlightMiss.delete(key)
            })
         inFlightMiss.set(key, pending)
      }
      const { body, cacheRoute } = await pending
      setCdnCache(res, cacheRoute)
      res.setHeader("X-Cache", "MISS")
      return res.json(body)
   } catch (err) {
      if (entry) {
         setCdnCache(res, entry.cacheRoute || route)
         res.setHeader("X-Cache", "STALE-ERROR")
         return res.json(entry.body)
      }
      throw err
   }
}

function stats() {
   const now = Date.now()
   let fresh = 0
   let stale = 0
   for (const key of store.keys()) {
      const entry = store.get(key)
      if (!entry) continue
      const age = (now - entry.storedAt) / 1000
      if (age < ttlFor(key)) fresh++
      else stale++
   }
   const openBreakers = [...breaker.entries()].filter(([, b]) => b.openUntil > now).map(([k]) => k)
   return {
      keys: store.keys().length,
      maxKeys: MAX_KEYS,
      fresh,
      stale,
      openBreakers,
      inFlight: inFlight.size + inFlightMiss.size,
   }
}

// Test seam: the module keeps process-wide state, so suites need a clean slate.
function reset() {
   store.flushAll()
   inFlight.clear()
   inFlightMiss.clear()
   breaker.clear()
}

module.exports = { cachedFetch, stats, ttlFor, cacheKey, reset }
