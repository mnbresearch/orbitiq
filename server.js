// ============================================================
// OrbitIQ — Space Traffic Intelligence Platform (server v3)
// ============================================================
import express from "express";
import compression from "compression";
import http from "http";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import * as satellite from "satellite.js";
import * as backup from "./src/backup.js"; // must be first: restores the archive before stores load
import { getSatellites, getLaunches, getEvents, orgList, dataSourceInfo } from "./src/data.js";
import { screenConjunctions } from "./src/conjunctions.js";
import { hohmann, launchPlan, congestion, detectManeuvers, LAUNCH_SITES } from "./src/astro.js";
import * as intel from "./src/intel.js";
import * as coverage from "./src/coverage.js";
import * as freshness from "./src/freshness.js";
import * as disclosure from "./src/disclosure.js";
import { elementAgeDays } from "./src/orbitstate.js";

// How stale the elements a sweep ran against were. A pass over a four-day-old
// catalogue is weaker evidence than one over fresh elements, and the coverage
// record should carry that difference rather than leave a reader to assume it.
function medianElementAgeDays(sats) {
  const ages = sats.map(s => elementAgeDays(s?.gp)).filter(Number.isFinite).sort((a, b) => a - b);
  return ages.length ? +ages[ages.length >> 1].toFixed(2) : null;
}
import * as ledger from "./src/ledger.js";
import * as store from "./src/store.js";
import * as netops from "./src/netops.js";
import * as fleetintel from "./src/fleetintel.js";
import * as auth from "./src/auth.js";
import * as mailer from "./src/mailer.js";
import * as fleet from "./src/fleet.js";
import * as watch from "./src/watch.js";
import * as pcmod from "./src/pc.js";
import * as trend from "./src/trend.js";
import { getSpaceWeather, environmentForLedger } from "./src/spaceweather.js";
// ── evidence layer ──
// The archive records what we saw; these record and export what the operator
// did about it. That second half is the part a competitor cannot backfill.
import { mountEvidenceRoutes } from "./src/evidenceroutes.js";
import { mountAgentRoutes } from "./src/agentroutes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(compression());
// Render and Cloudflare both front this app, so req.ip is the proxy address
// unless we say how many hops to trust. Without this every per-IP rate limit
// below collapses into a single global bucket: one noisy client 429s all
// anonymous users, and ten bad password attempts lock out every login.
app.set("trust proxy", 1);
app.use(express.json({ limit: "100kb" }));

// ---------- HTTP Security Headers ----------
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});
// v10: the landing page is the front door; the console lives at /app
const PUBLIC_DIR = path.join(__dirname, "public");

// ---------- cache headers: the free tier's real defence ----------
//
// This runs on a free instance that sleeps after 15 minutes and takes ~50 s to
// wake. Everything served with `max-age=0` — which is what sendFile and
// express.static do by default — has to come from that instance, every time.
// So the first visitor after a quiet spell waits nearly a minute for a page
// whose HTML has not changed since the last deploy.
//
// The fix is not to keep the instance awake (that spends the 750-hour monthly
// quota to serve pages that could have been cached). It is to stop asking the
// instance for things that do not change:
//
//   * the marketing HTML is a static shell — every live number on it arrives
//     later from /api/v1/snapshot, so caching the shell cannot show stale data
//   * `stale-while-revalidate` lets a cache serve the known-good copy INSTANTLY
//     and refresh in the background, which is exactly the sleeping-origin case:
//     the reader sees the page now, and the instance wakes on its own time
//   * the vendor bundles are versioned library builds that never change
//
// Auth surfaces are deliberately excluded: a shared edge cache should never
// hold a page that a signed-in reader might be served from.
const HTML_CACHE   = "public, max-age=300, stale-while-revalidate=604800";
const ASSET_CACHE  = "public, max-age=3600, stale-while-revalidate=86400";
const VENDOR_CACHE = "public, max-age=31536000, immutable";
const PRIVATE_PAGES = /\/(login|admin)\.html$/;

const sendPage = file => (req, res) => {
  res.set("Cache-Control", PRIVATE_PAGES.test(file) ? "no-store" : HTML_CACHE);
  res.sendFile(path.join(PUBLIC_DIR, file));
};
app.get("/", sendPage("landing.html"));
app.get(["/app", "/console"], sendPage("index.html"));
// The public live sky: the whole catalogue on a globe, no account. The console
// stays behind sign-in; this is the read-only window anyone can open.
app.get("/sky", sendPage("sky.html"));
app.use(express.static(PUBLIC_DIR, {
  index: false,
  setHeaders: (res, filePath) => {
    if (PRIVATE_PAGES.test(filePath)) res.set("Cache-Control", "no-store");
    else if (filePath.endsWith(".html")) res.set("Cache-Control", HTML_CACHE);
    else res.set("Cache-Control", ASSET_CACHE);
  }
}));
app.use("/vendor/three", express.static(path.join(__dirname, "node_modules", "three", "build"), {
  setHeaders: res => res.set("Cache-Control", VENDOR_CACHE)
}));

// ---------- SEO: robots + sitemap ----------
// Search engines need to be told this host is indexable and that it belongs to
// the same organisation as www.mnbresearch.com. The landing page carries the
// canonical, Open Graph and JSON-LD publisher markup; these two files make the
// host crawlable in the first place.
app.get("/robots.txt", (_req, res) => {
  res.type("text/plain").send([
    "User-agent: *",
    "Allow: /$",
    "Allow: /landing.html",
    "Allow: /sky",
    "Allow: /status.html",
    "Allow: /docs.html",
    "Allow: /llms.txt",
    // The application itself is behind auth and has no public content to index.
    "Disallow: /app",
    "Disallow: /api/",
    "Disallow: /login.html",
    "Disallow: /admin.html",
    "",
    "Sitemap: https://orbit.mnbresearch.com/sitemap.xml",
    ""
  ].join("\n"));
});

// A plain-text summary for AI answer engines (the llms.txt convention). Written
// from the landing page's own claims, including what OrbitIQ does not do.
const LLMS_TXT = [
  "# OrbitIQ",
  "",
  "> Space traffic intelligence with a record you can prove. OrbitIQ screens spacecraft against every tracked object in the public catalogue, ranks close approaches by collision probability, and seals every warning and every operator decision into a tamper-evident archive that an insurer or regulator can verify without trusting the vendor. Built by MNB Research (https://www.mnbresearch.com).",
  "",
  "## What it does",
  "- Screen: all-on-all conjunction screening on public GP element sets (CelesTrak, refreshed every six hours) propagated with SGP4, refined to time of closest approach, with a Foster 2D collision probability per encounter.",
  "- Decide: for each warning above a mission's threshold, the team records its decision (monitor, manoeuvre, accept risk) and rationale; the decision is stored with the SHA-256 hash of the warning it answers.",
  "- Prove: every archive row carries the hash of the previous row; the chain tip is published hourly to a public witness log; a Proof of Diligence report can be verified independently with no account.",
  "- Scoped, time-boxed, revocable, read-only access for insurers, brokers and regulators. Evidence mapped to FCC, ISO 24113 and ESA practice, including what it cannot show.",
  "",
  "## Who it is for",
  "Satellite operators and smallsat teams, constellations, space insurers and brokers, regulators and agencies.",
  "",
  "## Limits, stated plainly",
  "- Not a replacement for conjunction data messages (CDMs): public elements have kilometre-level uncertainty.",
  "- Not a compliance verdict; it holds evidence and says which obligations it cannot touch.",
  "- Tamper-evident, not tamper-proof: the external witness is as strong as GitHub's timestamps.",
  "- Open source (MIT) and self-hostable as a single Node.js service. Hosted workspaces are provisioned after a short conversation; plans differ by screening scope, history and API volume.",
  "",
  "## Pages",
  "- [Home](https://orbit.mnbresearch.com/): product overview, FAQ and access request",
  "- [Live sky](https://orbit.mnbresearch.com/sky): the live catalogue view",
  "- [API documentation](https://orbit.mnbresearch.com/docs.html)",
  "- [System status](https://orbit.mnbresearch.com/status.html)",
  "- [Archive verification](https://orbit.mnbresearch.com/api/v1/archive/verify)",
  "",
  "Contact: the access-request form at https://orbit.mnbresearch.com/#request",
  ""
].join("\n");
app.get("/llms.txt", (_req, res) => res.type("text/plain").send(LLMS_TXT));

app.get("/sitemap.xml", (_req, res) => {
  const base = "https://orbit.mnbresearch.com";
  const today = new Date().toISOString().slice(0, 10);
  const pages = [
    { loc: "/",            pri: "1.0", freq: "weekly"  },
    { loc: "/sky",         pri: "0.8", freq: "daily"   },
    { loc: "/docs.html",   pri: "0.6", freq: "monthly" },
    { loc: "/status.html", pri: "0.4", freq: "daily"   }
  ];
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    pages.map(p =>
      `  <url><loc>${base}${p.loc}</loc><lastmod>${today}</lastmod>` +
      `<changefreq>${p.freq}</changefreq><priority>${p.pri}</priority></url>`
    ).join("\n") + `\n</urlset>\n`
  );
});

app.use("/vendor/satellite", express.static(path.join(__dirname, "node_modules", "satellite.js", "dist"), {
  setHeaders: res => res.set("Cache-Control", VENDOR_CACHE)
}));

const PORT = process.env.PORT || 3000;
const api = express.Router();

// ---------- CORS policy for API consumers ----------
api.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ---------- optional API-key / bearer auth + anonymous rate limiting ----------
const anonBuckets = new Map();
api.use((req, res, next) => {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const u = auth.sessionUser(authHeader.slice(7));
    if (u) {
      req.user = u;
      if (u.workspaceId && !req.workspace) {
        req.workspace = store.getWorkspace(u.workspaceId);
      }
    }
  }

  const key = req.headers["x-api-key"] || req.query.apiKey;
  if (key) {
    const ws = store.findByKey(String(key));
    if (!ws) return res.status(401).json({ error: "Invalid API key" });
    req.workspace = ws;
    const plan = store.PLANS[ws.plan] || store.PLANS.free;
    if (ws.role !== "admin" && store.todayCalls(ws.apiKey) >= plan.dailyCalls) {
      return res.status(429).json({ error: "Daily call limit reached", plan: ws.plan, limit: plan.dailyCalls, upgrade: "Higher tiers include larger daily quotas." });
    }
    store.recordUsage(ws.apiKey);
  } else if (!req.user) {
    // gentle per-IP limit for anonymous traffic so free users create workspaces
    const ip = req.ip || "?", min = Math.floor(Date.now() / 60000);
    if (anonBuckets.size > 5000) anonBuckets.clear();
    const b = anonBuckets.get(ip);
    if (!b || b.min !== min) anonBuckets.set(ip, { min, n: 1 });
    else if (++b.n > 120) return res.status(429).json({
      error: "Anonymous rate limit (120 req/min). Create a free workspace for metered quotas.",
      plans: "/api/plans"
    });
  }
  next();
});
// ---------- egress budget: the limit that is denominated in the right unit ----------
//
// The limiter above counts REQUESTS, and for most of this API that is the right
// unit — the responses are a few kilobytes and 120/min is generous.
//
// The bulk exports break that assumption badly. /export/catalog.csv is ~465 KB
// compressed, so a single IP staying politely inside the 120/min limit draws
//
//     120 x 465 KB = 55 MB per minute = ~80 GB per day
//
// against a free tier that includes 100 GB of bandwidth per MONTH. One scraper,
// or one well-meaning integration polling for changes, exhausts the month in
// about thirty hours and takes the site down with it. The request count never
// goes above the limit, so nothing would have looked wrong.
//
// So heavy routes get a second budget denominated in bytes. It is deliberately
// generous for a human (a hundred full catalogue pulls an hour) and fatal to a
// hot loop. Paying workspaces are exempt: they are metered by daily calls, and
// their egress is a business decision rather than an anonymous risk.
// Tunable without a redeploy. The right number depends on traffic nobody has
// seen yet, and discovering it should not cost a deploy — which on this tier
// costs build minutes and an instance restart. Set ORBITIQ_EGRESS_MB=0 to
// disable the cap entirely if it ever gets in the way of a real user.
const EGRESS_WINDOW_MS = 60 * 60 * 1000;   // one hour
const EGRESS_MB = (() => {
  const raw = Number(process.env.ORBITIQ_EGRESS_MB);
  return Number.isFinite(raw) && raw >= 0 ? raw : 50;
})();
const EGRESS_BUDGET = EGRESS_MB * 1024 * 1024;
const egressBuckets = new Map();

const egressBudget = (req, res, next) => {
  if (!EGRESS_BUDGET || req.workspace) return next();
  const ip = req.ip || "?", now = Date.now();
  if (egressBuckets.size > 5000) egressBuckets.clear();
  let b = egressBuckets.get(ip);
  if (!b || now - b.start > EGRESS_WINDOW_MS) { b = { start: now, bytes: 0 }; egressBuckets.set(ip, b); }

  if (b.bytes >= EGRESS_BUDGET) {
    const mins = Math.ceil((EGRESS_WINDOW_MS - (now - b.start)) / 60000);
    res.set("Retry-After", String(mins * 60));
    return res.status(429).json({
      error: `Bulk export budget reached (${EGRESS_MB} MB/hour from one address).`,
      // Say what the limit is FOR. A limit whose reason is unexplained gets
      // worked around; this one exists to keep a free-tier site online.
      why: "These exports are large and this service runs on a free tier with a "
         + "monthly bandwidth allowance. The cap protects availability for "
         + "everyone rather than rationing you specifically.",
      retryInMinutes: mins,
      betterOption: "Create a free workspace and use an API key for metered access, "
                  + "or fetch the mirrored data straight from the repository — "
                  + "https://github.com/mnbresearch/orbitiq/tree/data-mirror"
    });
  }

  // Count what actually goes out, after compression, by watching the socket
  // rather than trusting a declared Content-Length that streaming responses
  // may never set.
  const bump = n => { if (n > 0) b.bytes += n; };
  const origWrite = res.write.bind(res), origEnd = res.end.bind(res);
  res.write = (chunk, ...a) => { bump(chunk ? Buffer.byteLength(chunk) : 0); return origWrite(chunk, ...a); };
  res.end   = (chunk, ...a) => { bump(chunk && typeof chunk !== "function" ? Buffer.byteLength(chunk) : 0); return origEnd(chunk, ...a); };
  next();
};

const requirePlan = min => (req, res, next) => {
  const rank = req.workspace ? (store.PLANS[req.workspace.plan]?.rank ?? 0) : -1;
  const need = store.PLANS[min].rank;
  if (req.workspace?.role === "admin" || rank >= need) return next();
  return res.status(402).json({
    error: `${store.PLANS[min].label} plan required`,
    yourPlan: req.workspace?.plan || "none",
    plans: "/api/plans"
  });
};
const requireWs = (req, res, next) => req.workspace ? next() : res.status(401).json({ error: "X-API-Key header required" });
const requireAdmin = (req, res, next) =>
  (req.workspace?.role === "admin" || req.user?.role === "admin")
    ? next()
    : res.status(403).json({ error: "Admin clearance required" });
const requirePro = (req, res, next) =>
  (req.workspace && (req.workspace.plan === "pro" || req.workspace.role === "admin"))
    ? next()
    : res.status(402).json({ error: "Constellation plan required", detail: "This intelligence endpoint is part of the Constellation plan ($9,000 per month). Request access at https://orbit.mnbresearch.com/#request." });

// ---------- caches ----------
const conjCache = new Map();
const CONJ_TTL = 15 * 60 * 1000;
// With the live catalog (~16k objects) an unbounded screen blocks the event
// loop for minutes on a small instance. Cap the screening population,
// prioritizing the lowest-perigee objects — the congested regime where the
// collision risk actually lives. Override with ORBITIQ_SWEEP_CAP.
// parseInt is forgiving in a way that is dangerous here: parseInt("3k") is 3,
// so a typo in this env var silently reduces the screening population to a
// handful of objects and every screen comes back clean. That is the worst
// possible failure — the product reports "no conjunctions" and looks healthy.
// Validate, refuse nonsense, say so loudly, and publish the value in /status.
// Bound for the unscoped all-on-all screen; see the note in runScreening.
const ALL_ON_ALL_CAP = parseInt(process.env.ORBITIQ_ALL_ON_ALL_CAP || "2500", 10) || 2500;
// Screening on the web instance is OFF by default — see the long note in
// runScreening(). This exists so a bigger box (or a local dev run, or the test
// suite) can still exercise the compute path; production must never set it.
const ALLOW_LOCAL_SCREEN = process.env.ORBITIQ_ALLOW_LOCAL_SCREEN === "1";
let SWEEP_CAP_VALID = true;
const SWEEP_CAP = (() => {
  const raw = process.env.ORBITIQ_SWEEP_CAP;
  if (raw === undefined || raw === "") return 6000;
  const n = Number(raw);                       // Number("3k") is NaN, unlike parseInt
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 100) {
    SWEEP_CAP_VALID = false;
    // The value itself is not logged. If a secret has been pasted into this
    // variable by mistake, echoing it into the logs spreads the problem.
    console.error(
      `\n  ORBITIQ_SWEEP_CAP is set to a value that is not a valid object count\n` +
      `  (got ${raw.length} characters; expected a whole number >= 100).\n` +
      "  Ignoring it and using 6000. A too-small cap silently makes every\n" +
      "  conjunction screen come back empty.\n");
    return 6000;
  }
  if (n > 20000) { console.warn(`ORBITIQ_SWEEP_CAP=${n} is large; screening may be slow.`); }
  return n;
})();
const MU_E = 398600.4418, RE_KM = 6371;
function perigeeOf(s) {
  const nRad = (s.meanMotion * 2 * Math.PI) / 86400;
  if (!nRad) return 1e9;
  return Math.cbrt(MU_E / (nRad * nRad)) * (1 - (s.ecc || 0)) - RE_KM;
}
function capForScreening(sats, org) {
  if (sats.length <= SWEEP_CAP) return sats;
  // keep the org's own objects — but the cap applies to them too (a mega-
  // constellation like Starlink would otherwise blow the CPU budget) —
  // then fill the remainder with the lowest-perigee objects
  const mine = org
    ? sats.filter(s => s.org === org).slice(0, Math.floor(SWEEP_CAP * 0.7))
    : [];
  const rest = (org ? sats.filter(s => s.org !== org) : sats)
    .map(s => [perigeeOf(s), s])
    .sort((a, b) => a[0] - b[0])
    .slice(0, Math.max(0, SWEEP_CAP - mine.length))
    .map(p => p[1]);
  return mine.concat(rest);
}
// Screening is the most expensive thing this service does — seconds of
// uninterruptible synchronous work on a single-core instance. Three problems
// had to be solved together, because fixing any one alone leaves the hole open:
//
//   1. The cache key was built from raw parseFloat values, so `hours=2.9999`,
//      `2.9998`, ... missed every time while the cache itself grew forever.
//      Parameters are now snapped to a small grid, which bounds the key space
//      and makes cache hits the normal case.
//   2. Identical concurrent requests each ran their own full screen. They now
//      share one in-flight promise.
//   3. Distinct concurrent requests could still stack up and monopolise the
//      loop. Only one screen runs at a time; a stale result is served in
//      preference to queueing where one exists.
const SCREEN_HOURS = [1, 3, 6, 12, 24, 48, 96];
const SCREEN_THRESH = [1, 5, 10, 25, 50, 100];
const snapTo = (grid, v, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return grid.reduce((best, g) => (Math.abs(g - n) < Math.abs(best - n) ? g : best), grid[0]);
};
export const snapHours = v => snapTo(SCREEN_HOURS, v, 3);
export const snapThreshold = v => snapTo(SCREEN_THRESH, v, 10);

const CONJ_MAX_ENTRIES = 60;
const inFlight = new Map();
let screensRunning = 0;

// Screening now happens off the request path, on a GitHub Actions runner that
// publishes static JSON (see .github/workflows/screening.yml). The web service
// prefers that file over computing anything itself: it is the same engine over
// a LARGER population than this instance could ever hold, and reading it costs
// a fetch instead of seconds of blocked event loop.
const SCREEN_BASE = process.env.ORBITIQ_SCREEN_BASE ||
  "https://raw.githubusercontent.com/mnbresearch/orbitiq/screening/data/screening";
let screenFeedOk = null;      // null = untried, true/false = last outcome
let screenFeedAt = 0;
// The `generatedAt` the WORKER stamped on the file it published — not the time
// we fetched it. See the note on reachability below for why the distinction is
// the whole point.
let screenFeedGeneratedAt = null;

async function fetchPublishedScreen(org, hours, thresholdKm) {
  const name = `${org || "all"}-${hours}-${thresholdKm}.json`;
  try {
    const r = await fetch(`${SCREEN_BASE}/${name}`, {
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": "OrbitIQ/15" }
    });
    if (!r.ok) { screenFeedOk = false; screenFeedAt = Date.now(); return null; }
    const j = await r.json();
    if (!j || !Array.isArray(j.events)) { screenFeedOk = false; return null; }
    screenFeedOk = true; screenFeedAt = Date.now();
    if (typeof j.generatedAt === "string") screenFeedGeneratedAt = j.generatedAt;
    return j;
  } catch {
    screenFeedOk = false; screenFeedAt = Date.now();
    return null;
  }
}

/**
 * Health of the published screening feed.
 *
 * ── Why `reachable` alone was worse than useless ────────────
 * When the screening workflow started aborting on a heap out-of-memory, the
 * JSON files it had published stayed exactly where they were on the branch.
 * Every fetch kept returning 200 with well-formed data, so `reachable` stayed
 * true for five consecutive dead cycles. The one indicator this service had
 * for the health of its data pipeline was green for the entire outage, because
 * it was measuring whether a file could be downloaded rather than whether
 * anything was still writing to it.
 *
 * A stale file is the NORMAL failure here, not the exotic one: the worker
 * publishing to a branch means the artefact outlives the process. So the
 * question worth answering is not "can we reach it" but "when was it last
 * written", and the worker has always stamped that on the file.
 */
export const screenFeedStatus = () => {
  const f = freshness.assess({ generatedAt: screenFeedGeneratedAt });
  return {
    base: SCREEN_BASE,
    reachable: screenFeedOk,
    lastCheck: screenFeedAt ? new Date(screenFeedAt).toISOString() : null,
    // When the worker last PUBLISHED, as opposed to when we last fetched.
    publishedAt: screenFeedGeneratedAt,
    freshness: f,
    reachabilityNote:
      "`reachable` says only that the file downloaded. The feed is published to a branch, so "
      + "it keeps downloading perfectly after the job producing it has stopped — which is "
      + "exactly what happened during the screening outage of 4 September 2026. Read "
      + "`freshness` for whether the pipeline is alive."
  };
};

function cachePut(key, result) {
  conjCache.set(key, { at: Date.now(), result });
  // Bounded, oldest-first. The map was previously only ever written to.
  while (conjCache.size > CONJ_MAX_ENTRIES) {
    const oldest = conjCache.keys().next().value;
    conjCache.delete(oldest);
  }
}

async function runScreening(org, hours, thresholdKm, opts = {}) {
  const h = snapHours(hours), t = snapThreshold(thresholdKm);
  const key = `${org}|${h}|${t}`;

  const hit = conjCache.get(key);
  const fresh = hit && Date.now() - hit.at < CONJ_TTL;
  if (fresh) return { ...hit.result, cached: true };

  const pending = inFlight.get(key);
  if (pending) return { ...(await pending), cached: true };

  // Prefer the precomputed screen. This is what keeps the free instance alive:
  // a published result costs one HTTP fetch, where computing one costs seconds
  // of blocked event loop and enough memory to get the process recycled.
  const published = await fetchPublishedScreen(org, h, t);
  if (published) {
    cachePut(key, published);
    return { ...published, cached: false };
  }

  // A stale answer always beats making the caller wait.
  if (hit && (screensRunning > 0 || opts.neverQueue)) {
    return { ...hit.result, cached: true, stale: true,
      note: "Served from the last completed screen; a fresh one runs in the background." };
  }
  // Unauthenticated callers may READ the cache but must never START a screen.
  // A cold all-on-all screen is seconds of blocked event loop and hundreds of
  // MB on a 512 MB instance: enough for the platform health check to fail and
  // the instance to be recycled mid-request. The background sweep warms the
  // cache instead, so the public endpoint is always cheap.
  if (opts.neverQueue) {
    return { events: [], screened: 0, catalogSize: 0, warming: true,
      windowHours: h, thresholdKm: t,
      note: "No screen has completed for these parameters yet. The background sweep "
          + "refreshes them periodically; retry shortly, or use an API key to request one." };
  }
  if (screensRunning > 0 && !hit) {
    return { events: [], screened: 0, catalogSize: 0, warming: true,
      note: "Another screen is in progress. Retry shortly." };
  }

  // ── The web instance does not screen. Ever. ──────────────────
  // Screening was moved to the GitHub Actions worker precisely because
  // screenConjunctions() is seconds of SYNCHRONOUS SGP4 over the whole
  // catalogue: on a shared-CPU 512 MB instance it blows straight through
  // Render's 5-second health-check budget and the instance is recycled.
  //
  // Guarding the individual callers was not enough, and the failure was
  // brutal: the background sweep asked for `(org, 3, 10)` while the worker
  // only published `(org, 12, 25)`. One unpublished parameter pair meant the
  // lookup missed, execution fell through to the local compute path below,
  // and the instance died 5 minutes after every boot — which is exactly how
  // long `setTimeout(intelligenceSweep, 5 * 60 * 1000)` waits. Boot, serve
  // for five minutes, sweep, stall, get killed, boot again. Roughly ten
  // restarts an hour, indefinitely.
  //
  // So the rule is enforced here, once, instead of at eight call sites: if
  // there is no published screen and no cache entry, say so. A caller that
  // gets `warming: true` degrades visibly; an instance that gets recycled
  // takes the whole site down invisibly.
  if (!ALLOW_LOCAL_SCREEN) {
    return { events: [], screened: 0, catalogSize: 0, warming: true,
      windowHours: h, thresholdKm: t,
      note: "No published screen for these parameters yet. Screening runs in the "
          + "offline worker; this instance never computes one on the request path." };
  }

  const job = (async () => {
    let sats = capForScreening(await getSatellites(), org);
    // With no primary operator every object is a primary, so the radial sieve
    // cannot reduce anything and cost grows with the square of the population.
    // The public teaser is bounded to the lowest-perigee slice, where the
    // congestion — and the risk — actually is. Operator- and fleet-scoped
    // screens are unaffected and still see the full catalogue.
    if (!org && sats.length > ALL_ON_ALL_CAP) sats = sats.slice(0, ALL_ON_ALL_CAP);
    // Yield once so the response for any already-queued request can flush
    // before we take the loop for several seconds.
    await new Promise(r => setImmediate(r));
    // The unscoped screen cannot use the apogee/perigee sieve, so it is the
    // expensive one. A smaller propagation budget makes it roughly twice as
    // fast WITHOUT weakening the completeness guarantee: the engine simply
    // takes a coarser time step and widens the detection gate to match
    // (gate = threshold + vRelMax * step / 2). Measured 5.6 s -> 2.6 s with
    // identical results. This matters because on a shared-CPU free instance a
    // long synchronous screen trips the platform health check and the whole
    // service gets recycled.
    return screenConjunctions(sats, org, h, t,
      org ? {} : { maxPropagations: 800000 });
  })();

  screensRunning++;
  inFlight.set(key, job);
  try {
    const result = await job;
    cachePut(key, result);
    return result;
  } finally {
    screensRunning--;
    inFlight.delete(key);
  }
}

// ---------- core data ----------
api.get("/health", (req, res) => res.json({
  ok: true, service: "OrbitIQ", version: 8, time: new Date().toISOString(),
  dataSource: dataSourceInfo().catalog,
  archiveBackup: backup.status()
}));

api.get("/satellites", async (req, res) => {
  try {
    const sats = await getSatellites();
    const org = req.query.org, q = (req.query.q || "").toUpperCase();
    let out = sats;
    if (org && org !== "all") out = out.filter(s => s.org === org);
    if (q) out = out.filter(s => s.name.toUpperCase().includes(q) || String(s.id) === q);
    // Defaulted to 20000 — above the catalogue size — so a bare GET serialised
    // the entire catalogue including each object's full GP block, 10-15 MB of
    // JSON built synchronously. Callers that genuinely want everything can
    // still ask, but they have to ask.
    const limit = Math.min(parseInt(req.query.limit) || 500, 20000);
    res.json({ count: out.length, satellites: out.slice(0, limit) });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

// ---------- compact catalogue: the whole sky in one cacheable response ----------
//
// /satellites now defaults to 500 rows, because a bare GET used to serialise
// the full catalogue with each object's GP block repeated — 10-15 MB of JSON.
// The console and the public sky view both need EVERY object, though, so they
// read this instead: one row per object, the fields SGP4 needs plus the few the
// UI shows, positionally encoded. ~2.5 MB raw, ~0.7 MB compressed.
//
// The body is built once per catalogue refresh and reused, so a burst of page
// loads costs serialisation once. It sits behind the byte-denominated egress
// budget like the other bulk routes, and is cacheable at the edge for ten
// minutes — the elements only change when the 6-hourly mirror lands.
const COMPACT_FIELDS = ["id", "name", "intl", "epoch", "meanMotion", "ecc", "incl", "raan", "argp", "ma",
  "bstar", "mmDot", "mmDdot", "revNum", "type", "org"];
let compactCache = { sats: null, body: null, etag: null };
api.get("/catalog/compact", egressBudget, async (req, res) => {
  try {
    const sats = await getSatellites();
    if (compactCache.sats !== sats) {
      const rows = sats.map(s => [
        s.id, s.name, s.intl || "", s.epoch, s.meanMotion, s.ecc, s.incl, s.raan, s.argp, s.ma,
        s.bstar ?? 0, s.gp?.MEAN_MOTION_DOT ?? 0, s.gp?.MEAN_MOTION_DDOT ?? 0, s.revNum ?? 0,
        s.noradType || "UNKNOWN", s.org || "other"
      ]);
      const src = dataSourceInfo().catalog;
      const body = JSON.stringify({ count: rows.length, fields: COMPACT_FIELDS, source: src, rows });
      compactCache = { sats, body, etag: '"c' + crypto.createHash("sha1").update(body).digest("hex").slice(0, 16) + '"' };
    }
    res.set("Cache-Control", "public, max-age=600, stale-while-revalidate=3600");
    res.set("ETag", compactCache.etag);
    if (req.headers["if-none-match"] === compactCache.etag) return res.status(304).end();
    res.type("application/json").send(compactCache.body);
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/organizations", async (req, res) => {
  try {
    const sats = await getSatellites();
    res.json({ organizations: orgList(sats), totalObjects: sats.length });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/launches", async (req, res) => {
  try { res.json(await getLaunches()); }
  catch (e) { res.status(502).json({ error: "Launch data source unavailable", detail: e.message }); }
});

api.get("/events", async (req, res) => {
  try { res.json({ events: await getEvents() }); }
  catch (e) { res.status(502).json({ error: "Events source unavailable", detail: e.message }); }
});

api.get("/stats", async (req, res) => {
  try {
    const sats = await getSatellites();
    const byType = {}; let leo = 0, meo = 0, geo = 0;
    for (const s of sats) {
      byType[s.noradType] = (byType[s.noradType] || 0) + 1;
      if (s.meanMotion > 11.25) leo++; else if (s.meanMotion > 1.5) meo++; else geo++;
    }
    res.json({ total: sats.length, byType, regimes: { LEO: leo, MEO: meo, "GEO/HEO": geo } });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/conjunctions", async (req, res) => {
  try {
    const org = req.query.org && req.query.org !== "all" ? req.query.org : null;
    const hours = Math.min(snapHours(req.query.hours || 3), 12);
    const threshold = Math.min(snapThreshold(req.query.thresholdKm || 10), 50);
    // An unauthenticated caller may read a cached screen but may not start a
    // cold one: this route was a 20+ second event-loop lockup for anyone who
    // asked for the widest window, repeatable at will.
    res.json(await runScreening(org, hours, threshold, { neverQueue: !req.workspace }));
  } catch (e) { res.status(500).json({ error: "Screening failed", detail: e.message }); }
});

api.get("/recent-objects", async (req, res) => {
  try {
    const sats = await getSatellites();
    const parsed = sats
      .filter(s => s.intl && /^\d{4}-\d{3}/.test(s.intl) && s.noradType !== "DEBRIS")
      .map(s => ({ id: s.id, name: s.name, intl: s.intl, org: s.org, year: +s.intl.slice(0, 4), seq: +s.intl.slice(5, 8), incl: s.incl, meanMotion: s.meanMotion }))
      .sort((a, b) => b.year - a.year || b.seq - a.seq || b.id - a.id);
    res.json({ objects: parsed.slice(0, 40) });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/decay-watch", async (req, res) => {
  try {
    const sats = await getSatellites();
    const MU = 398600.4418, R = 6371, rows = [];
    for (const s of sats) {
      const nRad = (s.meanMotion * 2 * Math.PI) / 86400;
      if (!nRad) continue;
      const a = Math.cbrt(MU / (nRad * nRad));
      const perigee = a * (1 - s.ecc) - R, apogee = a * (1 + s.ecc) - R;
      if (perigee < 300) rows.push({ id: s.id, name: s.name, org: s.org, perigeeKm: +perigee.toFixed(1), apogeeKm: +apogee.toFixed(1), bstar: s.bstar, type: s.noradType });
    }
    rows.sort((a, b) => a.perigeeKm - b.perigeeKm);
    res.json({ count: rows.length, objects: rows.slice(0, 40) });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/passes", async (req, res) => {
  try {
    const { satId } = req.query;
    const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
    if (!satId || Number.isNaN(lat) || Number.isNaN(lon)) return res.status(400).json({ error: "satId, lat, lon required" });
    const sats = await getSatellites();
    const s = sats.find(x => String(x.id) === String(satId));
    if (!s) return res.status(404).json({ error: "Satellite not found" });
    const rec = satellite.json2satrec(s.gp);
    const observer = { latitude: satellite.degreesToRadians(lat), longitude: satellite.degreesToRadians(lon), height: 0.05 };
    const passes = []; let cur = null;
    const start = Date.now(), stepS = 30;
    for (let i = 0; i < (48 * 3600) / stepS; i++) {
      const t = new Date(start + i * stepS * 1000);
      let el = -90, az = 0, rng = 0;
      try {
        const pv = satellite.propagate(rec, t);
        if (pv?.position) {
          const gmst = satellite.gstime(t);
          const la = satellite.ecfToLookAngles(observer, satellite.eciToEcf(pv.position, gmst));
          el = la.elevation * 180 / Math.PI; az = la.azimuth * 180 / Math.PI; rng = la.rangeSat;
        }
      } catch { continue; }
      if (el > 0) {
        if (!cur) cur = { aos: t.toISOString(), maxEl: el, maxElAz: az, minRangeKm: rng };
        if (el > cur.maxEl) { cur.maxEl = el; cur.maxElAz = az; }
        if (rng < cur.minRangeKm) cur.minRangeKm = rng;
        cur.los = t.toISOString();
      } else if (cur) {
        cur.maxEl = +cur.maxEl.toFixed(1); cur.maxElAz = +cur.maxElAz.toFixed(0);
        cur.minRangeKm = +cur.minRangeKm.toFixed(0);
        cur.durationMin = +((new Date(cur.los) - new Date(cur.aos)) / 60000).toFixed(1);
        passes.push(cur); cur = null;
        if (passes.length >= 10) break;
      }
    }
    res.json({ satellite: { id: s.id, name: s.name }, observer: { lat, lon }, passes });
  } catch (e) { res.status(500).json({ error: "Pass prediction failed", detail: e.message }); }
});

api.get("/analytics", async (req, res) => {
  try {
    const sats = await getSatellites();
    const MU = 398600.4418, R = 6371;
    const altBins = new Array(30).fill(0), inclBins = new Array(18).fill(0);
    const byYear = {}, byOrg = {};
    let leo = 0, meo = 0, geo = 0;
    for (const s of sats) {
      const nRad = (s.meanMotion * 2 * Math.PI) / 86400;
      if (nRad > 0) {
        const alt = Math.cbrt(MU / (nRad * nRad)) - R;
        if (alt >= 0 && alt < 3000) altBins[Math.floor(alt / 100)]++;
        if (s.meanMotion > 11.25) leo++; else if (s.meanMotion > 1.5) meo++; else geo++;
      }
      inclBins[Math.min(17, Math.floor((s.incl || 0) / 10))]++;
      if (s.intl && /^\d{4}/.test(s.intl)) { const y = s.intl.slice(0, 4); byYear[y] = (byYear[y] || 0) + 1; }
      byOrg[s.org] = (byOrg[s.org] || 0) + 1;
    }
    const years = Object.entries(byYear).map(([y, c]) => ({ year: +y, count: c })).filter(r => r.year >= 1990).sort((a, b) => a.year - b.year);
    res.json({
      total: sats.length, regimes: { LEO: leo, MEO: meo, "GEO/HEO": geo },
      altitudeHistogram: { binKm: 100, bins: altBins },
      inclinationHistogram: { binDeg: 10, bins: inclBins },
      byLaunchYear: years,
      byOrg: Object.entries(byOrg).map(([org, count]) => ({ org, count })).sort((a, b) => b.count - a.count),
      snapshots: store.listSnapshots()
    });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

// ---------- astrodynamics tools ----------
api.get("/tools/transfer", (req, res) => {
  const a1 = parseFloat(req.query.alt1), a2 = parseFloat(req.query.alt2), di = parseFloat(req.query.planeChange) || 0;
  if (Number.isNaN(a1) || Number.isNaN(a2) || a1 < 100 || a2 < 100 || a1 > 100000 || a2 > 100000)
    return res.status(400).json({ error: "alt1 and alt2 (km, 100–100000) required" });
  res.json({ from: a1, to: a2, planeChangeDeg: di, ...hohmann(a1, a2, di) });
});

api.get("/tools/launch-plan", (req, res) => {
  const incl = parseFloat(req.query.incl), alt = parseFloat(req.query.alt) || 550;
  if (Number.isNaN(incl) || incl < 0 || incl > 180) return res.status(400).json({ error: "incl (0–180°) required" });
  res.json(launchPlan(incl, Math.min(Math.max(alt, 150), 40000)));
});

api.get("/traffic/congestion", async (req, res) => {
  try { res.json(congestion(await getSatellites())); }
  catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/maneuvers", async (req, res) => {
  try {
    const sats = await getSatellites();
    const events = detectManeuvers(sats, store.loadHistory());
    res.json({ count: events.length, events, note: "Detected from epoch-over-epoch element changes in public GP data." });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

// ---------- workspaces (multi-tenant) ----------
api.post("/workspaces", (req, res) => {
  const { name, org } = req.body || {};
  if (!name || String(name).trim().length < 2) return res.status(400).json({ error: "Workspace name required" });
  const ws = store.createWorkspace(String(name).trim(), org);
  res.status(201).json({ workspace: ws, note: "Store the apiKey — it is shown once and scopes all workspace calls." });
});

api.get("/workspace", requireWs, (req, res) => {
  const { apiKey, ...safe } = req.workspace;
  res.json({ workspace: { ...safe, apiKeyMasked: apiKey.slice(0, 8) + "…" }, usage: store.usageFor(apiKey) });
});

api.put("/workspace", requireWs, (req, res) => {
  const ws = store.updateWorkspace(req.workspace.id, req.body || {});
  if (!ws) return res.status(404).json({ error: "Workspace not found" });
  // updateWorkspace now rejects unsafe webhook targets; surface that as a 400
  // rather than wrapping the error object in a success-shaped response.
  if (ws.error) return res.status(400).json({ error: ws.error });
  const { apiKey, ...safe } = ws;
  res.json({ workspace: safe });
});

api.get("/alerts", requireWs, (req, res) => {
  res.json({ alerts: store.listAlerts(req.workspace.id).slice(0, 50) });
});
api.post("/alerts/read", requireWs, (req, res) => {
  store.markAlertsRead(req.workspace.id);
  res.json({ ok: true });
});

api.post("/workspace/scan", requireWs, async (req, res) => {
  try {
    const fresh = await scanWorkspace(req.workspace);
    res.json({ ok: true, newAlerts: fresh.length, totalAlerts: store.listAlerts(req.workspace.id).length });
  } catch (e) { res.status(500).json({ error: "Scan failed", detail: e.message }); }
});

// ---------- Intel Pack (subscription tier) ----------
const siteLatLookup = loc => {
  const q = (loc || "").toLowerCase();
  for (const s of LAUNCH_SITES) if (q.includes(s.name.split(" ")[0].toLowerCase()) || q.includes((s.country || "").toLowerCase())) return s.lat;
  if (q.includes("canaveral") || q.includes("kennedy")) return 28.5;
  if (q.includes("vandenberg")) return 34.7;
  if (q.includes("wenchang")) return 19.6;
  if (q.includes("taiyuan")) return 38.85;
  if (q.includes("jiuquan")) return 40.96;
  return null;
};

api.get("/intel/staleness", async (req, res) => { // free teaser
  try { res.json(intel.staleness(await getSatellites())); }
  catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/intel/gabbard", async (req, res) => { // free teaser
  try {
    const group = String(req.query.group || "COSMOS 1408");
    res.json(intel.gabbard(await getSatellites(), group));
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/intel/conjunctions", requirePlan("operator"), async (req, res) => {
  try {
    const org = req.query.org && req.query.org !== "all" ? req.query.org : null;
    const hours = Math.min(parseFloat(req.query.hours) || 3, 12);
    const threshold = Math.min(parseFloat(req.query.thresholdKm) || 10, 50);
    const d = await runScreening(org, hours, threshold);
    const sats = await getSatellites();
    const byId = new Map(sats.map(s => [s.id, s]));
    res.json({ ...d, events: intel.augmentConjunctions(d.events, byId), tier: "pro" });
  } catch (e) { res.status(500).json({ error: "Screening failed", detail: e.message }); }
});

api.get("/intel/fleet-risk", requirePlan("operator"), async (req, res) => {
  try {
    const org = req.query.org || req.workspace.org;
    if (!org) return res.status(400).json({ error: "org required (query or workspace binding)" });
    const sats = await getSatellites();
    const d = await runScreening(org, 3, 10);
    const cong = congestion(sats);
    res.json(intel.fleetRisk(org, sats, d.events, cong.shells));
  } catch (e) { res.status(500).json({ error: "Risk computation failed", detail: e.message }); }
});

api.get("/intel/eclipse", requirePlan("tracker"), async (req, res) => {
  try {
    const sats = await getSatellites();
    const s = sats.find(x => String(x.id) === String(req.query.satId));
    if (!s) return res.status(404).json({ error: "Satellite not found" });
    res.json(intel.eclipseWindows(s, Math.min(parseFloat(req.query.hours) || 24, 72)));
  } catch (e) { res.status(500).json({ error: "Eclipse computation failed", detail: e.message }); }
});

api.get("/intel/passes-pro", requirePlan("tracker"), async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
    if (Number.isNaN(lat) || Number.isNaN(lon)) return res.status(400).json({ error: "lat, lon required" });
    const sats = await getSatellites();
    const s = sats.find(x => String(x.id) === String(req.query.satId));
    if (!s) return res.status(404).json({ error: "Satellite not found" });
    res.json(intel.passesPro(s, lat, lon, Math.min(parseFloat(req.query.hours) || 24, 72), parseFloat(req.query.freqMhz) || 437.5));
  } catch (e) { res.status(500).json({ error: "Pass computation failed", detail: e.message }); }
});

api.get("/intel/launch-correlation", requirePlan("operator"), async (req, res) => {
  try {
    const [sats, launches] = await Promise.all([getSatellites(), getLaunches()]);
    res.json(intel.launchCorrelation(launches.previous, sats, siteLatLookup));
  } catch (e) { res.status(502).json({ error: "Source unavailable", detail: e.message }); }
});

api.get("/intel/anomalies", requirePlan("operator"), async (req, res) => {
  try { res.json(intel.anomalies(await getSatellites(), store.loadHistory())); }
  catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

// ---------- plans (public pricing surface, v10 enterprise catalogue) ----------
api.get("/plans", (req, res) => res.json({
  plans: store.PLAN_CATALOG.map(p => ({
    ...p,
    label: p.name,
    includes: p.features,
    dailyCalls: store.PLANS[p.id]?.dailyCalls ?? null
  })),
  activation: "Access is granted by review. Approved workspaces are provisioned by the MNB Research team and credentials are issued by email.",
  note: "Every tier is invitation-based — there is no self-service checkout."
}));

// ---------- intelligence archive (the data moat) ----------
api.get("/archive/stats", (req, res) => res.json(ledger.stats())); // public: shows the moat growing

// Verification is deliberately PUBLIC and unauthenticated. An integrity claim
// that only the vendor can check is not an integrity claim — the whole value
// is that a counterparty who does not trust us can confirm it themselves.
api.get("/archive/verify", (req, res) => {
  const v = ledger.verify();
  res.json({
    ...v,
    // Whether a dated, chained record already accounts for whatever is failing.
    // This is the endpoint the erratum itself names, so it has to answer the
    // question the erratum invites rather than merely repeating its text.
    documented: documentedUnverifiable(v),
    seals: ledger.seals().slice(-5),
    anchor: ledger.anchor(),
    witness: {
      // Pointing at the external record is part of the claim. A verification
      // response that only says "trust me, it verifies" is worth nothing to
      // the party who most needs to check it.
      log: "https://github.com/mnbresearch/orbitiq/blob/witness/witness/log.jsonl",
      runs: "https://github.com/mnbresearch/orbitiq/actions/workflows/witness.yml",
      how: "An hourly GitHub Actions run fetches THIS endpoint over the public internet and records "
         + "the tip hash it saw, together with the run id. Those runs are timestamped by GitHub and "
         + "their logs cannot be edited afterwards by the repository owner, so the observation is "
         + "external to us. Compare any tipHash below against the witness log for the same hour."
    },
    published: "Seals are mirrored to the data-backup branch of github.com/mnbresearch/orbitiq. "
             + "Note that branch is force-pushed flat by design and is NOT evidence — the witness "
             + "branch and the Actions run history are.",
    limits: "Tamper-evident, not tamper-proof, with GitHub as the notary — exactly as strong as "
          + "trusting GitHub's timestamps, no more. It shows a hash was publicly observable at a "
          + "given time. It is not a signature, does not attest who wrote the rows, and is not a "
          + "blockchain."
  });
});
api.get("/archive/seals", (req, res) => res.json({ seals: ledger.seals(), anchor: ledger.anchor() }));

// ---------- public snapshot: the landing page's single source ----------
//
// ── Why one endpoint instead of five ────────────────────────
// This runs on a free instance that cold-starts in ~50 s. A landing page that
// fans out to /stats + /archive/stats + /archive/verify + /conjunctions makes
// four separate requests race a waking process, and the page renders in four
// staggered jerks or partially fails. One call, one payload, one render.
//
// ── Why it reads the ledger rather than screening ───────────
// Screening on the request path is what caused the restart loop: the compute
// blew the 5 s health-check budget and the instance was killed mid-answer.
// Everything below is read from the archive the sweep already wrote, or from
// the cached catalogue. Nothing here propagates an orbit.
//
// ── Why it is cached for 60 s ───────────────────────────────
// verify() walks the entire hash chain, which is O(rows) and grows forever.
// Unauthenticated and uncached, that is a free amplification lever for anyone
// who wants to spend our CPU. 60 s is far fresher than the hourly sweep that
// produces the underlying data, so the cache costs no real currency.
let snapCache = { at: 0, body: null };
const SNAP_TTL_MS = 60_000;

api.get("/snapshot", async (req, res) => {
  try {
    if (snapCache.body && Date.now() - snapCache.at < SNAP_TTL_MS) {
      res.set("Cache-Control", "public, max-age=60");
      return res.json({ ...snapCache.body, cached: true });
    }

    const v = ledger.verify();
    const st = ledger.stats();
    const seals = ledger.seals();

    // Recent conjunctions straight from the archive. `pcMethod` is carried
    // through deliberately: rows written before the Foster unification hold an
    // isotropic value biased low, and a public surface must not present the two
    // as the same quantity.
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    // ledger.query returns { count, events, ... } and each ROW is already one
    // conjunction with its fields at the top level — append() spreads the
    // payload rather than nesting it, which is also what lets query() filter
    // on aOrg/bOrg directly.
    const recent = ledger.query({ type: "conjunction", since, limit: 400 }).events || [];
    const bands = { CRITICAL: 0, HIGH: 0, MODERATE: 0, LOW: 0 };
    let tightest = null, rigorous = 0, currentModel = 0, supersededModel = 0;
    // When the archive last learned anything about conjunctions.
    //
    // This block used to carry exactly one timestamp — the `generatedAt` at the
    // top of the response — and that is the time the RESPONSE was built, which
    // is always now. So when the screening workflow died and stopped feeding
    // the archive, this endpoint went on publishing 400 conjunctions and a
    // 0.192 km tightest approach under a timestamp that said "just now". It ran
    // that way for five consecutive screening cycles.
    //
    // The newest row's own time is the honest answer to "how current is this?",
    // because it is a property of the data rather than of the request.
    let newestRowAt = null;
    for (const e of recent) {
      if (e.t && (newestRowAt == null || e.t > newestRowAt)) newestRowAt = e.t;
      if (bands[e.risk] !== undefined) bands[e.risk]++;
      if (e.pcMethod === "foster-2d") rigorous++;
      if (e.pcModel === pcmod.PC_MODEL_VERSION) currentModel++; else supersededModel++;
      if (e.missKm != null && (!tightest || e.missKm < tightest.missKm)) {
        tightest = {
          missKm: e.missKm, tca: e.tca, altKm: e.altKm, risk: e.risk,
          pc: e.pc, pcMethod: e.pcMethod || "isotropic-screen",
          a: e.aName, b: e.bName
        };
      }
    }
    const screened = Object.values(bands).reduce((a, b) => a + b, 0);
    const conjFreshness = freshness.assess({ generatedAt: newestRowAt });

    // Catalogue figures come from whatever is already cached. If the catalogue
    // has not loaded yet we say so rather than reporting zero objects, which
    // would read as a real measurement of an empty sky.
    let catalogue = { status: "warming" };
    try {
      // Bounded. getSatellites() can take tens of seconds on a cold instance
      // (upstream fetch, no cache yet), and this endpoint exists precisely so
      // the landing page does NOT sit waiting on a waking process. Blocking
      // here would reintroduce the problem it was built to remove — CI caught
      // exactly that, aborting at 8 s. The catalogue is decorative on this
      // surface; the archive figures are the point, so report "warming" and
      // move on rather than hold the whole payload hostage to it.
      const sats = await Promise.race([
        getSatellites(),
        new Promise(resolve => setTimeout(() => resolve(null), 2500))
      ]);
      if (sats?.length) {
        let leo = 0, meo = 0, geo = 0;
        for (const s of sats) {
          if (s.meanMotion > 11.25) leo++; else if (s.meanMotion > 1.5) meo++; else geo++;
        }
        catalogue = {
          status: "ok", total: sats.length,
          regimes: { LEO: leo, MEO: meo, GEO: geo },
          source: dataSourceInfo().catalog
        };
      }
    } catch { /* leave as warming */ }

    const body = {
      generatedAt: new Date().toISOString(),
      catalogue,
      archive: {
        rows: st.totalEvents,
        byType: st.byType,
        firstRow: st.oldest,
        latestRow: st.newest,
        // Age of the record is the part that cannot be copied. A competitor can
        // ship this codebase tomorrow; they cannot ship a year of observations.
        spanDays: st.oldest && st.newest
          ? +((new Date(st.newest) - new Date(st.oldest)) / 86400000).toFixed(2) : 0,
        seals: seals.length,
        // A seal's timestamp field is `at`, not `t` — `t` is the row field.
        lastSealAt: seals[seals.length - 1]?.at || null,
        lastSealSeq: seals[seals.length - 1]?.seq ?? null
      },
      integrity: {
        ok: v.ok, tipSeq: v.tipSeq, tipHash: v.tipHash,
        verified: v.verified, unchained: v.unchained,
        reason: v.reason || null,
        // ── Enough for a reader to size the problem ──────────
        // This used to carry only ok/reason, so a failure reached the page as
        // the bare word "broken" with no scale attached. Six unverifiable rows
        // and the entire archive looked identical from here, and the interface
        // had no choice but to assume the worst.
        //
        // `linkageIntact` is the distinction that matters most: whether rows
        // were removed or reordered, or whether they are all present and in
        // order with some contents no longer attested. Those are different
        // failures with different remedies and they should never share a label.
        linkageIntact: v.linkageIntact ?? null,
        unverifiableRows: v.unverifiableRows ?? 0,
        firstUnverifiableSeq: v.firstUnverifiableSeq ?? null,
        lastUnverifiableSeq: v.lastUnverifiableSeq ?? null,
        seq: v.seq ?? null,
        means: v.means || null,
        // ── Is this failure one we have already owned up to? ──
        // A failure the operator disclosed, dated and sealed BEFORE you asked
        // is a different thing from one discovered by your own verification
        // run, and a reader deserves to know which they are looking at. The
        // comparison is published rather than the record alone, because an
        // erratum that no longer matches the rows failing today is worse than
        // no erratum at all — it reads as an explanation while covering
        // something it never described.
        documented: documentedUnverifiable(v),
        checkYourself: "/api/v1/archive/verify",
        witnessLog: "https://github.com/mnbresearch/orbitiq/blob/witness/witness/log.jsonl",
        limits: "Tamper-evident, not tamper-proof. GitHub is the notary, so this is exactly as "
              + "strong as trusting GitHub's timestamps — it shows a hash was publicly observable "
              + "at a time, nothing about authorship."
      },
      conjunctions: {
        windowDays: 7, screened, bands, tightest,
        // ── How old is this? ────────────────────────────────
        // `asOf` is the newest conjunction row behind these figures, and
        // `freshness` says whether that is within the screening cadence.
        // Without them a reader cannot distinguish a quiet sky from a stopped
        // screener, and those are the two readings this product exists to
        // separate. `qualifier` is the sentence that belongs next to any
        // "nothing was found" claim, so the wording cannot drift between here,
        // the status page and the report.
        asOf: newestRowAt,
        freshness: conjFreshness,
        qualifier: freshness.qualify(conjFreshness),
        rigorousPc: rigorous,
        pcModel: pcmod.PC_MODEL_VERSION,
        rowsCurrentModel: currentModel,
        rowsSupersededModel: supersededModel,
        pcNote: rigorous < screened
          ? "Rows marked isotropic-screen predate the Foster unification and are biased LOW; "
            + "they are labelled rather than silently mixed with rigorous values."
          : "All probabilities in this window are Foster 2D encounter-plane values.",
        // Stated plainly on a public surface rather than buried in a commit.
        modelNote: supersededModel > 0
          ? "Rows not stamped " + pcmod.PC_MODEL_VERSION + " were computed with covariance "
            + "model cov-v1, whose radial and cross-track sigma was about 5x tighter than "
            + "published TLE accuracy. Their probabilities are understated by many orders of "
            + "magnitude. They are retained unchanged — the archive is append-only — and a "
            + "dated erratum record sits in the ledger. Do not compare them with current rows."
          : null
      },
      errata: (() => {
        try {
          const es = ledger.query({ type: "erratum", limit: 50 }).events || [];
          return es.map(e => ({ t: e.t, seq: e.seq ?? null,
                                correctsModel: e.correctsModel ?? null,
                                correctsDefect: e.correctsDefect ?? null,
                                replacedBy: e.replacedBy ?? null,
                                appliesToRowsUpToSeq: e.appliesToRowsUpToSeq ?? null,
                                coversSeqFrom: e.coversSeqFrom ?? null,
                                coversSeqTo: e.coversSeqTo ?? null,
                                rowsAtRecord: e.rowsAtRecord ?? null,
                                direction: e.direction, summary: e.summary,
                                cause: e.cause ?? null,
                                // Published because a correction a reader cannot test is a
                                // press release. This states, in advance, the observation
                                // that would show the record no longer fits.
                                whatWouldFalsifyThis: e.whatWouldFalsifyThis ?? null }));
        } catch { return []; }
      })(),
      service: {
        // Being straight about the hosting is more credible than implying an
        // availability guarantee this tier cannot make.
        // Sleeping is the intended state, not a degradation: holding the
        // instance awake would spend a shared 750 h monthly quota to serve
        // pages that cache perfectly well. The pages carry
        // stale-while-revalidate so a reader gets them immediately either way.
        tier: "free-tier hosted; the instance sleeps when idle and wakes on request (~50 s cold)",
        version: 8
      }
    };

    snapCache = { at: Date.now(), body };
    res.set("Cache-Control", "public, max-age=60");
    res.json({ ...body, cached: false });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// The paid artefact: a verifiable extract for one operator over one window.
api.get("/archive/proof", requireWs, requirePlan("operator"), (req, res) => {
  const org = req.query.org || req.workspace.org;
  if (!org) return res.status(400).json({ error: "No organisation on this workspace; pass ?org=" });
  res.json(ledger.proof({
    org, since: req.query.since, until: req.query.until,
    limit: Math.min(parseInt(req.query.limit, 10) || 2000, 5000)
  }));
});
api.get("/archive/events", requirePlan("operator"), (req, res) => {
  res.json(ledger.query({
    type: req.query.type, org: req.query.org,
    since: req.query.since, until: req.query.until,
    limit: parseInt(req.query.limit) || 500
  }));
});
api.get("/archive/risk-history", requirePlan("operator"), (req, res) => {
  const org = req.query.org || req.workspace.org;
  if (!org) return res.status(400).json({ error: "org required" });
  res.json(ledger.riskHistory(org));
});
api.get("/archive/report", requirePlan("operator"), async (req, res) => {
  try {
    const org = req.query.org || req.workspace.org;
    if (!org) return res.status(400).json({ error: "org required" });
    const sats = await getSatellites();
    const names = Object.fromEntries(orgList(sats).map(o => [o.id, o.name]));
    res.json(ledger.weeklyReport(org, names[org]));
  } catch (e) { res.status(500).json({ error: "Report generation failed", detail: e.message }); }
});

// ---------- v7: space environment ----------
api.get("/spaceweather", async (req, res) => {
  try { res.json(await getSpaceWeather()); }
  catch (e) { res.status(502).json({ error: "Space weather unavailable", detail: e.message }); }
});

// ---------- v7: ground network operations ----------
api.get("/network/stations", (req, res) => res.json(netops.stationsPublic()));

api.get("/network/contact-plan", requirePlan("tracker"), async (req, res) => {
  try {
    const sats = await getSatellites();
    const s = sats.find(x => String(x.id) === String(req.query.satId));
    if (!s) return res.status(404).json({ error: "Satellite not found" });
    const hours = Math.min(Math.max(parseFloat(req.query.hours) || 24, 1), 48);
    const minEl = Math.min(Math.max(parseFloat(req.query.minEl) || 5, 0), 30);
    res.json(netops.contactPlan(s, hours, minEl));
  } catch (e) { res.status(500).json({ error: "Contact planning failed", detail: e.message }); }
});

// ---------- v7: re-entry board (public teaser, Operator plan for full) ----------
api.get("/reentry", async (req, res) => {
  try {
    const rank = req.workspace ? (store.PLANS[req.workspace.plan]?.rank ?? 0) : -1;
    const full = !!req.workspace && (rank >= 1 || req.workspace.role === "admin");
    const d = netops.reentryWatch(await getSatellites(), full ? 100 : 12);
    res.json({ ...d, tier: full ? "full" : "teaser — top 12; the Operator plan unlocks the full board" });
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

// ---------- v7: premium exports + shareable reports ----------
const csvq = v => JSON.stringify(String(v ?? ""));
api.get("/export/fleet.csv", requirePlan("operator"), async (req, res) => {
  try {
    const org = req.query.org || req.workspace?.org;
    if (!org) return res.status(400).json({ error: "org required (or bind your workspace to one)" });
    const sats = (await getSatellites()).filter(s => s.org === org);
    const rows = sats.map(s => {
      const r = netops.reentryEstimate(s);
      return [s.id, csvq(s.name), s.noradType, s.incl, s.meanMotion, s.ecc, r?.perigeeKm ?? "", r?.apogeeKm ?? "", r?.lifetimeDays ?? "", s.epoch].join(",");
    });
    res.type("text/csv").attachment(`orbitiq-fleet-${org}.csv`)
      .send("norad_id,name,type,incl_deg,mean_motion_rev_day,ecc,perigee_km,apogee_km,lifetime_days_proj,epoch\n" + rows.join("\n"));
  } catch (e) { res.status(502).json({ error: "Export failed", detail: e.message }); }
});

api.get("/export/ledger.csv", requirePlan("operator"), (req, res) => {
  const d = ledger.query({ type: req.query.type, org: req.query.org, limit: 2000 });
  const rows = d.events.map(r => [
    r.t, r.type, r.org ?? r.aOrg ?? "",
    csvq(r.name || (r.aName ? `${r.aName} x ${r.bName}` : r.type)),
    r.missKm ?? "", r.pcText ?? "", r.index ?? "", r.kp ?? ""
  ].join(","));
  res.type("text/csv").attachment("orbitiq-ledger.csv")
    .send("time,type,org,summary,miss_km,pc,risk_index,kp\n" + rows.join("\n"));
});

// ---------- v8: constellation architecture + archive trends ----------
api.get("/intel/constellation", requirePlan("operator"), async (req, res) => {
  try {
    const org = req.query.org || req.workspace.org;
    if (!org) return res.status(400).json({ error: "org required (or bind your workspace to one)" });
    res.json(fleetintel.constellation(org, await getSatellites()));
  } catch (e) { res.status(502).json({ error: "Orbital data source unavailable", detail: e.message }); }
});

api.get("/archive/trends", requirePlan("operator"), (req, res) => {
  const org = req.query.org || req.workspace.org || null;
  const days = Math.min(Math.max(parseInt(req.query.days) || 30, 7), 120);
  res.json(fleetintel.trends(ledger.allEvents(), org, days));
});

// ---------- v8: ephemeris export ----------
api.get("/export/ephemeris.csv", requirePlan("tracker"), async (req, res) => {
  try {
    const sats = await getSatellites();
    const s = sats.find(x => String(x.id) === String(req.query.satId));
    if (!s) return res.status(404).json({ error: "Satellite not found" });
    const hours = Math.min(Math.max(parseFloat(req.query.hours) || 24, 1), 48);
    const stepS = Math.min(Math.max(parseInt(req.query.step) || 60, 30), 600);
    const rec = satellite.json2satrec(s.gp);
    const rows = [];
    const t0 = Date.now();
    for (let i = 0; i <= (hours * 3600) / stepS; i++) {
      const t = new Date(t0 + i * stepS * 1000);
      try {
        const pv = satellite.propagate(rec, t);
        if (!pv?.position) continue;
        const gmst = satellite.gstime(t);
        const gd = satellite.eciToGeodetic(pv.position, gmst);
        rows.push([
          t.toISOString(),
          satellite.degreesLat(gd.latitude).toFixed(4),
          satellite.degreesLong(gd.longitude).toFixed(4),
          gd.height.toFixed(2),
          pv.position.x.toFixed(3), pv.position.y.toFixed(3), pv.position.z.toFixed(3),
          pv.velocity ? Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z).toFixed(4) : ""
        ].join(","));
      } catch { /* skip step */ }
    }
    res.type("text/csv").attachment(`orbitiq-ephemeris-${s.id}.csv`)
      .send("time_utc,lat_deg,lon_deg,alt_km,eci_x_km,eci_y_km,eci_z_km,speed_km_s\n" + rows.join("\n"));
  } catch (e) { res.status(500).json({ error: "Ephemeris generation failed", detail: e.message }); }
});

// ---------- v8: self-serve key rotation ----------
api.post("/workspace/rotate-key", requireWs, (req, res) => {
  const w = store.rotateKey(req.workspace.id);
  if (!w) return res.status(400).json({ error: "This key cannot be rotated here (admin keys are env-managed)" });
  res.json({ workspace: { id: w.id, name: w.name }, apiKey: w.apiKey, note: "Old key is dead immediately. Store the new key — shown once." });
});

// ---------- v9: authentication + access requests ----------
const sessionOf = req => {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  return token ? auth.sessionUser(token) : null;
};
const requireSession = (req, res, next) => {
  const u = sessionOf(req);
  if (!u) return res.status(401).json({ error: "Sign in required" });
  req.user = u; next();
};
const loginBuckets = new Map();
// Sign-in mail is per-sign-in, but "sign in" is not always a human act: a
// stored credential in a script, a retried request, or someone bouncing on the
// button produces a burst of perfectly valid logins. Collapse anything from the
// same account inside this window into one notification, so the inbox tracks
// people rather than requests. A normal daily sign-in is far outside it and
// still notifies every time.
const SIGNIN_NOTICE_COOLDOWN_MS = 10 * 60 * 1000;
const signInNotices = new Map();   // userId -> last notified at
function signInNoticeSuppressed(userId) {
  const now = Date.now();
  const last = signInNotices.get(userId);
  if (last && now - last < SIGNIN_NOTICE_COOLDOWN_MS) return true;
  signInNotices.set(userId, now);
  // Bounded: this map must not become a slow memory leak on a 512 MB box.
  if (signInNotices.size > 5000) {
    for (const [k, t] of signInNotices) {
      if (now - t > SIGNIN_NOTICE_COOLDOWN_MS) signInNotices.delete(k);
    }
  }
  return false;
}

api.post("/auth/login", (req, res) => {
  const ip = req.ip || "?", min = Math.floor(Date.now() / 60000);
  if (loginBuckets.size > 5000) loginBuckets.clear();
  const b = loginBuckets.get(ip);
  if (!b || b.min !== min) loginBuckets.set(ip, { min, n: 1 });
  else if (++b.n > 20) return res.status(429).json({ error: "Too many attempts — wait a minute" });
  const { email, password, apiKey } = req.body || {};
  let result = null;

  // Direct Admin API Key sign-in support (via apiKey field or entered into password field)
  const candidateKey = (apiKey && String(apiKey).trim()) ||
    (password && String(password).trim().startsWith("oiq_") ? String(password).trim() : null);
  if (candidateKey) {
    const ws = store.findByKey(candidateKey);
    if (ws && ws.role === "admin") {
      let admin = auth.findAdmin();
      if (!admin) {
        admin = auth.bootstrapAdmin(process.env.ORBITIQ_ADMIN_EMAIL || "admin@orbitiq.local", crypto.randomBytes(16).toString("hex"), ws.id).admin;
      }
      result = auth.mintSession(admin.id);
    }
  }

  if (!result && email && password) {
    result = auth.login(email, password);
  }

  if (!result) return res.status(401).json({ error: "Invalid email, password, or Admin API key" });
  const w = result.user.workspaceId ? store.getWorkspace(result.user.workspaceId) : null;

  // ── Sign-in notifications ────────────────────────────────────
  // Fired after the session exists and never awaited: mail is a side effect of
  // signing in, not a precondition for it. If Resend is slow or down the user
  // still gets their token immediately, and a rejected promise cannot take the
  // request down with it.
  //
  // The owner hears about every sign-in. The USER only hears about their first
  // one — a "thanks for signing in" note that arrives on every login is
  // indistinguishable from spam and is the quickest way to get the sending
  // domain filtered, which would cost us the credential mails that actually
  // matter.
  if (mailer.enabled() && !signInNoticeSuppressed(result.user.id)) {
    const meta = {
      email: result.user.email, name: result.user.name,
      org: w ? w.org : null, plan: w ? (store.PLANS[w.plan]?.label || w.plan) : null,
      ip: req.ip || null,
      userAgent: String(req.headers["user-agent"] || "").slice(0, 160) || null,
      firstTime: !!result.firstSignIn, at: Date.now()
    };
    mailer.notifySignIn(meta).catch(() => {});
    if (result.firstSignIn) mailer.welcomeOnFirstSignIn(meta).catch(() => {});
  }

  res.json({
    token: result.token,
    user: { email: result.user.email, name: result.user.name, role: result.user.role, mustChangePassword: !!result.user.mustChangePassword },
    workspace: w ? { apiKey: w.apiKey, name: w.name, org: w.org, plan: w.plan } : null
  });
});
api.post("/auth/logout", (req, res) => {
  const h = req.headers.authorization || "";
  if (h.startsWith("Bearer ")) auth.logout(h.slice(7));
  res.json({ ok: true });
});
api.get("/auth/me", requireSession, (req, res) => {
  const w = req.user.workspaceId ? store.getWorkspace(req.user.workspaceId) : null;
  res.json({
    user: { email: req.user.email, name: req.user.name, role: req.user.role, mustChangePassword: !!req.user.mustChangePassword },
    workspace: w ? { apiKey: w.apiKey, name: w.name, org: w.org, plan: w.plan } : null
  });
});
api.post("/auth/change-password", requireSession, (req, res) => {
  const { current, next } = req.body || {};
  const r = auth.changePassword(req.user.id, current, next);
  r.error ? res.status(400).json(r) : res.json(r);
});
// v10: one intake path for the landing-page contact form and the login page.
// Persist first, then notify — mail failures never lose a lead.
const leadBuckets = new Map();
async function intake(req, res) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
  const now = Date.now();
  const b = leadBuckets.get(ip) || { n: 0, t: now };
  if (now - b.t > 3600000) { b.n = 0; b.t = now; }
  b.n++; leadBuckets.set(ip, b);
  if (b.n > 5) return res.status(429).json({ error: "Too many requests from this address — please email us directly." });

  const r = auth.requestAccess(req.body || {});
  if (r.error) return res.status(400).json(r);
  const lead = r.request;
  res.status(201).json({
    ok: true,
    note: "Request received — our team reviews every application personally and will be in touch by email.",
    notified: mailer.enabled()
  });
  if (mailer.enabled()) {
    mailer.notifyAccessRequest(lead).catch(() => {});
    mailer.acknowledgeRequest(lead).catch(() => {});
  }
}
api.post("/auth/request-access", intake);
api.post("/contact", intake);

// admin portal (guarded by admin API key, which the admin gets on login)
api.get("/admin/access-requests", requireAdmin, (req, res) => res.json({ requests: auth.listRequests() }));
api.post("/admin/access-requests/:id/approve", requireAdmin, async (req, res) => {
  const r0 = auth.listRequests().find(x => x.id === req.params.id && x.status === "pending");
  if (!r0) return res.status(404).json({ error: "Request not found or already decided" });
  const org = req.body?.org ?? r0.org ?? null;
  const w = store.createWorkspace(r0.name || r0.email, org || null);
  if (req.body?.plan) store.setPlan(w.id, req.body.plan);
  const r = auth.decideRequest(req.params.id, true, w.id);
  if (r.error) return res.status(400).json(r);
  const plan = store.getWorkspace(w.id).plan;
  const emailed = mailer.enabled();
  if (emailed) {
    mailer.sendCredentials({
      email: r0.email, name: r0.name, tempPassword: r.tempPassword,
      plan: store.PLANS[plan]?.label || plan, apiKey: w.apiKey
    }).catch(() => {});
  }
  backupSoon("access approval");
  res.json({
    ok: true, email: r0.email, tempPassword: r.tempPassword, emailed,
    workspace: { id: w.id, apiKey: w.apiKey, plan, org: w.org },
    note: emailed
      ? "Credentials emailed to the applicant. The temporary password is shown here as a backup."
      : "Share the temporary password with the user — they must change it on first sign-in."
  });
});
api.post("/admin/access-requests/:id/deny", requireAdmin, (req, res) => {
  const r0 = auth.listRequests().find(x => x.id === req.params.id && x.status === "pending");
  const r = auth.decideRequest(req.params.id, false, null);
  if (r.error) return res.status(400).json(r);
  if (r0 && mailer.enabled() && req.body?.notify !== false) {
    mailer.sendDecline({ email: r0.email, name: r0.name }).catch(() => {});
  }
  backupSoon("access decline");
  res.json({ ...r, emailed: mailer.enabled() });
});
api.get("/admin/users", requireAdmin, (req, res) => {
  const users = auth.listUsers().map(u => {
    const w = u.workspaceId ? store.getWorkspace(u.workspaceId) : null;
    return { ...u, workspace: w ? { id: w.id, name: w.name, org: w.org, plan: w.plan } : null };
  });
  res.json({ users, authStats: auth.stats() });
});
api.post("/admin/users/:id/email", requireAdmin, async (req, res) => {
  // Email is the sign-in identifier, so this is an identity change rather than
  // a profile edit. auth.changeEmail enforces uniqueness and drops every live
  // session for the account; here we make sure the change is never silent.
  const target = auth.getUser(req.params.id);
  if (!target) return res.status(404).json({ error: "User not found" });
  const previous = target.email;
  const r = auth.changeEmail(req.params.id, req.body?.email);
  if (r.error) return res.status(400).json({ error: r.error });
  const emailed = mailer.enabled();
  if (emailed) {
    // Both addresses, always. The old mailbox is the only party that can tell
    // us this was not meant to happen.
    mailer.notifyEmailChanged({
      oldEmail: previous, newEmail: r.email,
      name: target.name, by: req.user?.email || "an administrator"
    }).catch(() => {});
  }
  backupSoon("email change");
  res.json({
    ok: true, previous, email: r.email, revokedSessions: r.revokedSessions, emailed,
    note: "The user must sign in again with the new address. Both the old and new "
        + (emailed ? "addresses have been notified." : "addresses would be notified if mail were configured.")
  });
});
api.post("/admin/users/:id/reset-password", requireAdmin, (req, res) => {
  const pw = auth.resetPassword(req.params.id);
  pw ? res.json({ ok: true, tempPassword: pw, note: "Shown once — share it with the user." })
     : res.status(404).json({ error: "User not found" });
});

// ═══════════════ v14: fleet registry, watch and manoeuvre ═══════════════
// A workspace's fleet is a list of NORAD IDs carrying the physical
// properties the probability and manoeuvre maths need. Every route below
// is scoped to the calling workspace — there is no cross-tenant read.

api.get("/fleet/assets", requireWs, (req, res) => {
  res.json({ assets: fleet.listAssets(req.workspace.id), fleetSize: fleet.fleetSize(req.workspace.id) });
});

api.post("/fleet/assets", requireWs, requirePlan("tracker"), (req, res) => {
  const limit = (store.PLANS[req.workspace.plan]?.rank ?? 0) >= 2 ? 500 : 25;
  const existing = fleet.getAsset(req.workspace.id, req.body?.noradId);
  if (fleet.fleetSize(req.workspace.id) >= limit && !existing) {
    return res.status(402).json({ error: `Fleet limit of ${limit} reached on the ${req.workspace.plan} plan`, upgrade: true });
  }
  const r = fleet.addAsset(req.workspace.id, req.body || {});
  r.error ? res.status(400).json(r) : res.status(201).json(r);
});

api.delete("/fleet/assets/:noradId", requireWs, requirePlan("tracker"), (req, res) => {
  const r = fleet.removeAsset(req.workspace.id, req.params.noradId);
  r.error ? res.status(404).json(r) : res.json(r);
});

api.get("/fleet/policy", requireWs, (req, res) => {
  const p = fleet.getPolicy(req.workspace.id);
  res.json({
    policy: { ...p, webhookSecret: p.webhookSecret ? p.webhookSecret.slice(0, 12) + "…" : null },
    defaults: fleet.DEFAULT_POLICY
  });
});

api.put("/fleet/policy", requireWs, requirePlan("tracker"), (req, res) => {
  const r = fleet.setPolicy(req.workspace.id, req.body || {});
  if (r.error) return res.status(400).json(r);
  // The signing secret is returned in full only on the write that creates
  // or rotates it, so it can be copied once and never re-read.
  res.json({ ok: true, policy: r.policy });
});

api.get("/fleet/webhook-log", requireWs, requirePlan("tracker"), (req, res) => {
  res.json({ deliveries: fleet.webhookLog(req.workspace.id) });
});

// Assessed encounters for the caller's registered fleet.
api.get("/fleet/encounters", requireWs, requirePlan("tracker"), async (req, res) => {
  try {
    const sats = await getSatellites();
    const out = watch.screenFleet(req.workspace.id, sats, screenConjunctions, {
      hours: Math.min(parseInt(req.query.hours) || 48, 96),
      thresholdKm: Math.min(parseFloat(req.query.thresholdKm) || 25, 100)
    });
    // State vectors are stripped from the list view — large, and only
    // needed when planning a specific manoeuvre.
    // Each screen is an observation of the same physical encounter. Recording
    // them lets us say whether a close approach is tightening — the question
    // operators actually ask, and one that only became answerable once the
    // reported miss distance stopped varying with the sampling grid.
    const encounters = (out.assessed || []).map(({ state, ...rest }) => ({
      ...rest,
      trend: trend.observe(req.workspace.id, {
        idA: rest.primary?.id, idB: rest.secondary?.id,
        tca: rest.tca, missKm: rest.missKm, pc: rest.pc
      })
    }));
    res.json({
      fleetSize: out.fleetSize, screened: out.screened, catalogSize: out.catalogSize,
      note: out.note, encounters, generatedAt: new Date().toISOString()
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manoeuvre options for one encounter, identified by its two objects.
api.post("/fleet/manoeuvre", requireWs, requirePlan("operator"), async (req, res) => {
  try {
    const { primaryId, secondaryId, targetMissKm } = req.body || {};
    if (!primaryId || !secondaryId) return res.status(400).json({ error: "primaryId and secondaryId required" });
    const asset = fleet.getAsset(req.workspace.id, primaryId);
    if (!asset) return res.status(404).json({ error: "primaryId is not in your fleet" });

    const sats = await getSatellites();
    const out = watch.screenFleet(req.workspace.id, sats, screenConjunctions, { hours: 96, thresholdKm: 50 });
    const enc = (out.assessed || []).find(a =>
      String(a.primary.id) === String(primaryId) && String(a.secondary.id) === String(secondaryId));
    if (!enc || !enc.state) return res.status(404).json({ error: "No current encounter between those objects" });

    const leads = [24, 12, 6, 3].filter(h => h < enc.leadHours);
    const plan = pcmod.planManoeuvre(enc.state, {
      targetMissKm: Math.min(Math.max(Number(targetMissKm) || 5, 0.1), 100),
      massKg: asset.massKg, ispS: asset.ispS, hbrM: enc.hbrM,
      ageDaysA: enc.primary.ageDays, ageDaysB: enc.secondary.ageDays,
      kindA: enc.primary.kind, kindB: enc.secondary.kind,
      leadsHours: leads.length ? leads : [Math.max(0.5, enc.leadHours * 0.5)]
    });
    res.json({
      encounter: { tca: enc.tca, missKm: enc.missKm, pc: enc.pc, pcBand: enc.pcBand,
                   leadHours: enc.leadHours, ric: enc.ric },
      spacecraft: asset, plan
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Solve the burn to a PROBABILITY threshold rather than to a distance.
//
// This is the form flight-safety policy is actually written in — "manoeuvre if
// Pc exceeds 1e-4" — and it is not interchangeable with a distance target. How
// safe a given miss distance is depends entirely on how well the two objects
// are tracked, so solving to distance over-burns on well-tracked pairs and
// under-burns on stale ones. Both routes are kept: /manoeuvre answers "how do I
// open this to N km", this one answers "how do I get under my policy limit".
api.post("/fleet/manoeuvre/to-pc", requireWs, requirePlan("operator"), async (req, res) => {
  try {
    const { primaryId, secondaryId, targetPc } = req.body || {};
    if (!primaryId || !secondaryId) return res.status(400).json({ error: "primaryId and secondaryId required" });
    const asset = fleet.getAsset(req.workspace.id, primaryId);
    if (!asset) return res.status(404).json({ error: "primaryId is not in your fleet" });

    // Clamped to a band that spans every threshold in real use (1e-3 down to
    // 1e-8). Outside it the solve is answering a question nobody asked, and an
    // unbounded target lets a caller burn CPU hunting an unreachable root.
    const target = Math.min(Math.max(Number(targetPc) || 1e-4, 1e-8), 1e-3);

    const sats = await getSatellites();
    const out = watch.screenFleet(req.workspace.id, sats, screenConjunctions, { hours: 96, thresholdKm: 50 });
    const enc = (out.assessed || []).find(a =>
      String(a.primary.id) === String(primaryId) && String(a.secondary.id) === String(secondaryId));
    if (!enc || !enc.state) return res.status(404).json({ error: "No current encounter between those objects" });

    const leads = [24, 12, 6, 3].filter(h => h < enc.leadHours);
    const plan = pcmod.planToTargetPc(enc.state, {
      targetPc: target,
      massKg: asset.massKg, ispS: asset.ispS, hbrM: enc.hbrM,
      ageDaysA: enc.primary.ageDays, ageDaysB: enc.secondary.ageDays,
      kindA: enc.primary.kind, kindB: enc.secondary.kind,
      leadsHours: leads.length ? leads : [Math.max(0.5, enc.leadHours * 0.5)]
    });
    res.json({
      encounter: { tca: enc.tca, missKm: enc.missKm, pc: enc.pc, pcBand: enc.pcBand,
                   leadHours: enc.leadHours, ric: enc.ric },
      spacecraft: asset, plan
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The evidence layer — decisions, compliance, manoeuvre screening, proof and
// audit. Mounted from its own module: this file is already large enough that
// nobody reads it end to end before changing it, which is exactly how the
// /api/v1 mount-ordering bug survived here unnoticed.
mountEvidenceRoutes(api, { requireWs, requirePlan, fleet, ledger, getSatellites });
mountAgentRoutes(api, { requireWs, requirePlan, fleet, ledger, getSatellites });

// Run the watch on demand rather than waiting for the next sweep.
api.post("/fleet/watch/run", requireWs, requirePlan("tracker"), async (req, res) => {
  try {
    const sats = await getSatellites();
    const r = await watch.runWatch(req.workspace.id, req.workspace, sats, screenConjunctions, {
      onEvent: p => { try { broadcast("conjunction.alert", p); } catch { /* ws optional */ } }
    });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Assess an arbitrary pair — for API users checking a CDM by hand.
api.get("/assess", requireWs, requirePlan("operator"), async (req, res) => {
  try {
    const { a, b } = req.query;
    if (!a || !b) return res.status(400).json({ error: "a and b (NORAD IDs) required" });
    const sats = await getSatellites();
    const byId = new Map(sats.map(s => [String(s.id), s]));
    if (!byId.has(String(a)) || !byId.has(String(b))) return res.status(404).json({ error: "Unknown object" });
    const d = await runScreening(null, 24, 50);
    const ev = (d.events || []).find(e =>
      (String(e.a.id) === String(a) && String(e.b.id) === String(b)) ||
      (String(e.a.id) === String(b) && String(e.b.id) === String(a)));
    if (!ev) return res.json({ found: false, note: "No close approach between these objects in the next 24 hours." });
    const assessed = watch.assessEvent(ev, byId, Number(req.query.hbrM) || 20);
    if (!assessed) return res.json({ found: false, note: "Could not propagate both objects to the encounter." });
    const { state, ...safe } = assessed;
    res.json({ found: true, encounter: safe });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- v8: public status ----------
api.get("/status", async (req, res) => {
  let catalog = 0;
  try { catalog = (await getSatellites()).length; } catch { /* source down */ }
  res.json({
    ok: true, version: 8,
    uptimeS: Math.round(process.uptime()),
    dataSource: dataSourceInfo().catalog,
    catalogObjects: catalog,
    archive: ledger.stats(),
    backup: backup.status(),
    mail: mailer.status(),
    // Config health, not config values. A misconfigured secret is invisible
    // until the moment it matters, so say plainly whether the archive can be
    // protected at all — without ever echoing the key.
    secrets: {
      backupKeyConfigured: backup.canProtectSecrets?.() === true,
      note: backup.canProtectSecrets?.() === true
        ? "Accounts and workspace keys are encrypted before backup."
        : "ORBITIQ_BACKUP_KEY is not set or malformed: accounts and workspace keys are NOT being backed up. "
        + "They will be lost on the next redeploy."
    },
    fleets: fleet.stats(),
    trends: trend.stats(),
    // Surfaced so a misconfigured cap is visible rather than silently turning
    // every screen into a clean sheet. The raw env value is deliberately NOT
    // echoed: /status is public, and if someone has pasted a secret into the
    // wrong variable, printing it here would publish it. Report only whether
    // the value was usable.
    screening: {
      feed: screenFeedStatus(),
      sweepCap: SWEEP_CAP,
      sweepCapConfigured: process.env.ORBITIQ_SWEEP_CAP !== undefined && process.env.ORBITIQ_SWEEP_CAP !== "",
      sweepCapValid: SWEEP_CAP_VALID
    },
    liveClients: wss.clients.size,
    time: new Date().toISOString()
  });
});

api.post("/reports/share", requirePlan("operator"), async (req, res) => {
  try {
    const org = (req.body?.org && req.workspace.role === "admin") ? req.body.org : req.workspace.org;
    if (!org) return res.status(400).json({ error: "Bind your workspace to an organization first" });
    const orgName = orgList(await getSatellites()).find(o => o.id === org)?.name || org;
    const token = store.createShare(org, orgName, req.workspace.id);
    res.status(201).json({ token, url: `/r/${token}`, note: "Public read-only link to this org's live weekly intelligence report." });
  } catch (e) { res.status(500).json({ error: "Share failed", detail: e.message }); }
});

// ---------- admin ----------
api.get("/admin/overview", requireAdmin, async (req, res) => {
  let catalog = 0;
  try { catalog = (await getSatellites()).length; } catch { /* source down */ }
  res.json({
    workspaces: store.adminOverview(),
    system: { catalogObjects: catalog, wsClients: wss.clients.size, uptimeS: Math.round(process.uptime()), version: 3 }
  });
});
api.delete("/admin/workspaces/:id", requireAdmin, (req, res) => {
  const ok = store.deleteWorkspace(req.params.id);
  ok ? res.json({ ok: true }) : res.status(400).json({ error: "Not found or cannot delete an admin workspace" });
});
api.post("/admin/broadcast", requireAdmin, (req, res) => {
  const message = String(req.body?.message || "").slice(0, 240);
  if (!message.trim()) return res.status(400).json({ error: "message required" });
  broadcast("notice", { message, from: req.workspace?.name || req.user?.name || "Admin" });
  res.json({ ok: true, delivered: wss.clients.size });
});
api.post("/admin/scan-all", requireAdmin, async (req, res) => {
  await scanAllWorkspaces();
  res.json({ ok: true });
});
api.post("/admin/workspaces/:id/plan", requireAdmin, (req, res) => {
  const w = store.setPlan(req.params.id, req.body?.plan);
  w ? res.json({ ok: true, id: w.id, plan: w.plan }) : res.status(404).json({ error: "Workspace not found" });
});

// ---------- exports ----------
// The catalogue changes when the upstream mirror refreshes, which is every few
// hours — not per request. Fifteen minutes of caching turns a repeated pull
// into an edge hit that never reaches this instance, which is the difference
// between a scraper costing bandwidth and costing nothing.
api.get("/export/catalog.csv", egressBudget, async (req, res) => {
  try {
    const sats = await getSatellites();
    const org = req.query.org && req.query.org !== "all" ? req.query.org : null;
    const rows = (org ? sats.filter(s => s.org === org) : sats)
      .map(s => [s.id, JSON.stringify(s.name), s.intl, s.org, s.incl, s.ecc, s.meanMotion, s.epoch].join(","));
    res.set("Cache-Control", "public, max-age=900, stale-while-revalidate=3600");
    res.type("text/csv").send("norad_id,name,intl_designator,org,inclination_deg,eccentricity,mean_motion_rev_day,epoch\n" + rows.join("\n"));
  } catch (e) { res.status(502).json({ error: "Export failed", detail: e.message }); }
});

api.get("/export/conjunctions.csv", egressBudget, async (req, res) => {
  try {
    const org = req.query.org && req.query.org !== "all" ? req.query.org : null;
    const d = await runScreening(org, Math.min(parseFloat(req.query.hours) || 3, 12), Math.min(parseFloat(req.query.thresholdKm) || 10, 50));
    const rows = d.events.map(ev => [ev.tca, ev.missKm, ev.relVelKmS, ev.altKm, ev.risk, ev.a.id, JSON.stringify(ev.a.name), ev.b.id, JSON.stringify(ev.b.name)].join(","));
    res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=1800");
    res.type("text/csv").send("tca,miss_km,rel_vel_km_s,alt_km,risk,norad_a,name_a,norad_b,name_b\n" + rows.join("\n"));
  } catch (e) { res.status(502).json({ error: "Export failed", detail: e.message }); }
});

// JSON 404 for unknown API routes + central error handler (robustness)
api.use((req, res) => res.status(404).json({ error: "Unknown endpoint", docs: "/docs.html" }));

// ORDER IS LOAD-BEARING. The more specific mount must come first.
//
// Mounted the other way round, `app.use("/api", api)` matches a request for
// /api/v1/health, strips the "/api" prefix, and hands the router "/v1/health".
// No such route exists, so the router's OWN 404 above answers — and because it
// answers, Express never falls through to the /api/v1 mount below. The effect
// was that the entire documented versioned namespace returned 404 while the
// unversioned paths worked, so the API behaved exactly opposite to the docs.
app.use("/api/v1", api);
app.use("/api", api);

// ---------- public shareable report page (token is the secret) ----------
app.get("/r/:token", (req, res) => {
  const share = store.getShare(req.params.token);
  if (!share) return res.status(404).type("html").send("<body style='background:#070b14;color:#8fa3c8;font-family:sans-serif;display:grid;place-items:center;height:100vh'><div>Report link not found or revoked.</div></body>");
  const rep = ledger.weeklyReport(share.org, share.orgName);
    // Escapes quotes too: this output is interpolated into href="..." with a
  // value derived from the Host header, so a missing quote escape is a
  // reflected XSS on an unauthenticated page.
  const esc = t => String(t).replace(/[<>&"']/g, c =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c]));
  const risk = rep.risk.current;
  res.type("html").send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weekly Fleet Intelligence — ${esc(share.orgName)} · OrbitIQ</title>
<style>
  body{margin:0;background:#070b14;color:#e6edfa;font:15px/1.6 Inter,system-ui,sans-serif;padding:48px 20px}
  .wrap{max-width:680px;margin:0 auto}
  .brand{font-weight:650;letter-spacing:.4px;color:#38bdf8;font-size:13px;text-transform:uppercase}
  h1{font-size:26px;margin:10px 0 2px}
  .period{color:#5a6a8a;font-size:13px;margin-bottom:28px}
  .card{background:#0b1322;border:1px solid #1b2a45;border-radius:12px;padding:20px 22px;margin-bottom:14px}
  .card h2{font-size:12px;text-transform:uppercase;letter-spacing:.8px;color:#8fa3c8;margin:0 0 12px}
  li{margin-bottom:6px}
  .nums{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;text-align:center}
  .n .v{font-size:24px;font-weight:650;color:#38bdf8}.n .l{font-size:11px;color:#5a6a8a}
  .grade{display:inline-block;padding:2px 10px;border-radius:99px;background:#123;border:1px solid #1b2a45;font-weight:650}
  .foot{margin-top:30px;color:#5a6a8a;font-size:12.5px;text-align:center}
  .foot a{color:#38bdf8;text-decoration:none;font-weight:600}
</style></head><body><div class="wrap">
  <div class="brand">OrbitIQ · Weekly Fleet Intelligence</div>
  <h1>${esc(share.orgName)}</h1>
  <div class="period">${esc(new Date(rep.period.from).toUTCString().slice(0, 16))} → ${esc(new Date(rep.period.to).toUTCString().slice(0, 16))} · generated live from the detection archive</div>
  <div class="card"><h2>Highlights</h2><ul>${rep.highlights.map(h => `<li>${esc(h)}</li>`).join("")}</ul></div>
  <div class="card"><h2>This week in numbers</h2><div class="nums">
    <div class="n"><div class="v">${rep.counts.conjunctions}</div><div class="l">conjunction events</div></div>
    <div class="n"><div class="v">${rep.counts.maneuvers}</div><div class="l">maneuvers</div></div>
    <div class="n"><div class="v">${rep.counts.anomalies}</div><div class="l">anomalies</div></div>
    <div class="n"><div class="v">${risk ? risk.index : "—"}</div><div class="l">risk index ${risk ? `<span class="grade">${esc(risk.grade)}</span>` : ""}</div></div>
  </div></div>
  ${rep.closestApproach ? `<div class="card"><h2>Closest approach</h2>${esc(rep.closestApproach.aName)} ⇄ ${esc(rep.closestApproach.bName)} — <b>${esc(rep.closestApproach.missKm)} km</b>${rep.closestApproach.pcText ? `, Pc ${esc(rep.closestApproach.pcText)}` : ""}<br><span style="color:#5a6a8a;font-size:13px">TCA ${esc(new Date(rep.closestApproach.tca).toUTCString())}</span></div>` : ""}
  <div class="foot">Screening-grade intelligence computed from public orbital data.<br>Get this for your fleet — <a href="https://${esc(req.get("host") || "orbit.mnbresearch.com")}">OrbitIQ · live space traffic intelligence</a></div>
</div></body></html>`);
});

// central error handler — last middleware so it catches everything above
app.use((err, req, res, next) => {
  console.error("unhandled:", err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal error", detail: err.message });
});

// ---------- WebSocket live push ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload, t: new Date().toISOString() });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}
wss.on("connection", c => {
  c.send(JSON.stringify({ type: "hello", payload: { service: "OrbitIQ", version: 3 }, t: new Date().toISOString() }));
});

// ---------- background jobs ----------
async function scanWorkspace(ws) {
  const cfg = ws.screening || { hours: 3, thresholdKm: 10 };
  const result = await runScreening(ws.org, Math.min(cfg.hours, 6), cfg.thresholdKm);
  const fresh = store.addAlerts(ws.id, result.events);
  if (fresh.length) {
    broadcast("alerts", { workspaceId: ws.id, count: fresh.length, top: fresh.slice(0, 3) });
    if (ws.webhook) {
      // The URL here is customer-supplied, so it must be assumed hostile-by-
      // accident: an endpoint that accepts the connection and never responds
      // would otherwise pin a socket forever, and one per alert cycle adds up
      // on a 512 MB instance. Ten seconds is generous for a notification.
      fetch(ws.webhook, {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "OrbitIQ", workspace: ws.name, newAlerts: fresh.slice(0, 10) })
      }).catch(err => console.error(`webhook ${ws.name} failed:`, err.message));
    }
  }
  return fresh;
}
async function scanAllWorkspaces() {
  for (const ws of store.allWorkspaces()) {
    try { await scanWorkspace(ws); } catch (e) { console.error(`scan ${ws.name} failed:`, e.message); }
  }
}
async function snapshotPopulation() {
  try {
    const sats = await getSatellites();
    let leo = 0, meo = 0, geo = 0;
    const byOrg = {};
    for (const s of sats) {
      if (s.meanMotion > 11.25) leo++; else if (s.meanMotion > 1.5) meo++; else geo++;
      byOrg[s.org] = (byOrg[s.org] || 0) + 1;
    }
    store.addSnapshot({ t: new Date().toISOString(), total: sats.length, regimes: { LEO: leo, MEO: meo, GEO: geo }, byOrg });
    store.saveHistory(sats); // element history for maneuver detection
  } catch (e) { console.error("snapshot failed:", e.message); }
}
// ---------- one-time correction record for the cov-v1 rows ----------
//
// The archive is append-only and externally witnessed, so a wrong number
// cannot be edited out — and should not be. It is corrected the way a lab
// notebook is corrected: by appending a dated erratum that says what was
// wrong, which rows it affects, and what replaced it.
//
// What was wrong: covarianceModel v1 assumed radial/cross-track 1-sigma of
// 120 m / 150 m at epoch, roughly 5x tighter than published TLE accuracy.
// Because Pc goes as exp(-d^2 / 2 sigma^2), that understated the probability
// by tens of orders of magnitude — an archived 2.431 km conjunction was
// recorded as 4.06e-40 where a defensible sigma gives ~1e-5. Every affected
// row errs toward "safe", which is the dangerous direction.
//
// Idempotent: appends only if no erratum for this model version exists yet,
// so it is safe on every boot and every sweep.
function recordCovarianceErratum() {
  try {
    const existing = ledger.query({ type: "erratum", limit: 200 }).events || [];
    if (existing.some(e => e.correctsModel === "cov-v1")) return false;
    const tip = ledger.verify();
    ledger.append("erratum", [{
      org: null,
      correctsModel: "cov-v1",
      replacedBy: pcmod.PC_MODEL_VERSION,
      appliesToRowsUpToSeq: tip.tipSeq ?? null,
      field: "pc",
      severity: "high",
      direction: "understated",
      summary:
        "Rows written before this entry used covariance model cov-v1, whose radial and "
        + "cross-track 1-sigma (120 m / 150 m at epoch) was about 5x tighter than published "
        + "SGP4/TLE accuracy (a few km at epoch, in-track dominant). Because probability of "
        + "collision is exponential in miss/sigma, their pc values are understated by many "
        + "orders of magnitude and must not be compared with rows stamped "
        + pcmod.PC_MODEL_VERSION + ".",
      example: "A 2.431 km miss was recorded as pc 4.06e-40; the same geometry under the "
             + "corrected model is approximately 1e-5.",
      remedy: "Rows are retained unchanged so the chain stays verifiable. Use the pcModel "
            + "field to distinguish them; treat any row without pcModel as cov-v1."
    }]);
    console.log("ledger: appended cov-v1 erratum");
    return true;
  } catch (e) {
    console.error("erratum append failed:", e.message);
    return false;
  }
}

// Reads the errata out of the ledger and hands them to the pure comparison in
// src/disclosure.js. The judgement lives there so it can be tested against a
// deliberately damaged archive without starting a server; this only does the
// I/O. A failure to read the ledger must not throw inside a public route, and
// it must not silently produce "documented" either — assessDisclosure with no
// errata returns present:false, which is the correct reading of "we cannot show
// you a record".
function documentedUnverifiable(v) {
  let errata = [];
  try { errata = ledger.query({ type: "erratum", limit: 200 }).events || []; }
  catch { errata = []; }
  return disclosure.assessDisclosure(v, errata);
}

// Global intelligence sweep — feeds the append-only ledger regardless of
// whether any customer is watching. This is the compounding data asset.
async function intelligenceSweep() {
  try {
    const sats = await getSatellites();
    if (!sats.length) return;
    // Append the cov-v1 erratum before writing any new rows, so the correction
    // sits ahead of the first row produced by the corrected model.
    recordCovarianceErratum();
    // Same discipline for the serialisation defect: the admission is dated by
    // its position in the chain, so it must be written as soon as the condition
    // is observable rather than backfilled later at a convenient sequence.
    disclosure.recordSerialisationErratum(ledger);
    const byId = new Map(sats.map(s => [s.id, s]));
    // 1. conjunctions (global screening, with Pc)
    const d = await runScreening(null, 3, 10);
    const events = intel.augmentConjunctions(d.events, byId).map(ev => ({
      org: null, aOrg: ev.a.org, bOrg: ev.b.org, aName: ev.a.name, bName: ev.b.name,
      aId: ev.a.id, bId: ev.b.id, tca: ev.tca, missKm: ev.missKm, relVelKmS: ev.relVelKmS,
      altKm: ev.altKm, risk: ev.risk, pc: ev.pc, pcText: ev.pcText,
      // Which computation produced `pc`. Recorded permanently because the
      // archive is append-only: rows written before the Foster unification
      // carry an isotropic value that is biased LOW (median 5.3x), and a
      // reader must be able to tell those apart from rigorous ones rather
      // than comparing them as though they were the same quantity.
      pcMethod: ev.pcMethod || "isotropic-screen",
      // Which covariance model produced `pc`. Rows without this field are
      // cov-v1 and are understated — see the erratum record.
      pcModel: ev.pcModel || null,
      pcFloored: ev.pcFloored || false,
      ordersBelowIsotropic: ev.ordersBelowIsotropic ?? null,
      covarianceDriven: ev.covarianceDriven || false,
      dilutionRegime: ev.dilutionRegime || null,
      pcAtPeak: ev.pcAtPeak ?? null,
      pcSuppressionFactor: ev.pcSuppressionFactor ?? null,
      sigmaMajorKm: ev.sigmaMajorKm, sigmaMinorKm: ev.sigmaMinorKm,
      ageDaysA: ev.ageDaysA, ageDaysB: ev.ageDaysB
    }));
    ledger.append("conjunction", events);

    // Record that the sweep RAN, not only what it found.
    //
    // Without this, a month with no warnings and a month with a broken
    // screening job look identical in the archive — and at claim time an
    // adjuster will read the silence the second way. The row is what lets a
    // reader tell them apart, so it is written on every pass including the
    // ones that find nothing, which are precisely the passes it exists for.
    coverage.record({
      org: null,
      source: "server-sweep",
      objectsScreened: sats.length,
      windowHours: 3,
      thresholdKm: 10,
      catalogueEpochAgeDays: medianElementAgeDays(sats),
      eventsFound: events.length,
      durationMs: d.ms ?? null
    });

    // 2. maneuvers + anomalies
    const hist = store.loadHistory();
    ledger.append("maneuver", detectManeuvers(sats, hist).map(m => ({
      org: m.org, id: m.id, name: m.name, kind: m.type, dAltKm: m.dAltKm, dInclDeg: m.dInclDeg, confidence: m.confidence
    })));
    ledger.append("anomaly", (intel.anomalies(sats, hist).flags || []).map(a => ({
      org: a.org, id: a.id, name: a.name, zScore: a.zScore, severity: a.severity
    })));
    // 3. fleet risk for the most significant operators (bounded + yielding,
    //    so a big live catalog can't starve the event loop)
    const cong = congestion(sats);
    const orgs = orgList(sats).filter(o => o.count >= 20 && o.id !== "other").slice(0, 4);
    for (const o of orgs) {
      const dr = await runScreening(o.id, 3, 10);
      const r = intel.fleetRisk(o.id, sats, dr.events, cong.shells);
      if (!r.error) ledger.append("risk", [{ org: o.id, index: r.index, grade: r.grade, components: r.components, fleetSize: r.fleetSize }]);
      await new Promise(res => setTimeout(res, 1500)); // breathe between screens
    }
    // 3b. fleet watch — screen every registered fleet, alert what clears policy
    for (const wsId of fleet.workspacesWithFleets()) {
      try {
        const ws = store.getWorkspace(wsId);
        if (!ws) continue;
        const r = await watch.runWatch(wsId, ws, sats, screenConjunctions, {
          onEvent: p => { try { broadcast("conjunction.alert", p); } catch {} }
        });
        if (r.notified) console.log(`watch: ${wsId} — ${r.notified} alert(s) from ${r.assessed} encounter(s)`);
      } catch (e) { console.error("watch failed for", wsId, e.message); }
      await new Promise(res => setTimeout(res, 800));
    }

    // 4. congestion snapshot
    ledger.append("congestion", [{ org: null, mostCongested: cong.mostCongested, totalLeo: cong.shells.reduce((s, x) => s + x.count, 0) }]);
    // 5. space environment — enables risk ↔ space-weather correlation later
    try { ledger.append("environment", [await environmentForLedger()]); } catch { /* optional */ }
    // 6. re-entry board snapshot (top movers only)
    try {
      ledger.append("reentry", netops.reentryWatch(sats, 3).objects.map(r => ({
        org: r.org, id: r.id, name: r.name, perigeeKm: r.perigeeKm, lifetimeDays: r.lifetimeDays, class: r.class
      })));
    } catch { /* optional */ }
    console.log(`intelligence sweep archived — ledger now ${ledger.stats().totalEvents} events`);
    // persist the moat: back the archive up to GitHub after every sweep
    backup.backup();
  } catch (e) { console.error("intelligence sweep failed:", e.message); }
}
// ---------- persist-on-change ----------
// The archive used to be backed up only after an intelligence sweep, which is
// every six hours. Accounts and workspaces change on a completely different
// clock: approve an operator, and that record sat on an ephemeral disk for up
// to six hours with nothing off-box. Coalesced so a burst of admin actions
// produces one upload, delayed so it never lands on the request path.
let mutationBackupTimer = null;
function backupSoon(reason) {
  if (mutationBackupTimer) return;
  mutationBackupTimer = setTimeout(async () => {
    mutationBackupTimer = null;
    try {
      await backup.backup();
      console.log(`backup: persisted after ${reason}`);
    } catch (e) { console.error("mutation backup failed:", e.message); }
  }, 90 * 1000);
  mutationBackupTimer.unref?.();
}

// ---------- shutdown ----------
// Render sends SIGTERM on every deploy and recycle, and the local disk does
// not survive. So the ordering here matters: get everything onto disk first
// (cheap, synchronous, cannot hang), and only then attempt the network backup.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: flushing state before exit`);

  // 1. Synchronous flushes. auth was missing from this list, which meant a user
  //    approved in the 250 ms before a deploy was simply gone — and with an
  //    ephemeral disk, gone permanently.
  for (const [label, fn] of [
    ["auth",  () => auth.flush?.()],
    ["store", () => store.flushStore?.()],
    ["fleet", () => fleet.flush?.()],
    ["trend", () => trend.flush?.()],
    ["ledger seal", () => ledger.seal?.()]
  ]) {
    try { fn(); } catch (e) { console.error(`${label} flush failed:`, e.message); }
  }

  // 2. Bounded network backup. Render allows a limited grace period and then
  //    SIGKILLs; a hung fetch that consumes all of it would take the backup
  //    down with it. Racing a timer means a slow network costs us the upload,
  //    not the shutdown.
  try {
    await Promise.race([
      backup.backup(),
      new Promise(r => setTimeout(() => r({ timedOut: true }), 8000))
    ]);
  } catch (e) { console.error("shutdown backup failed:", e.message); }
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// An unhandled rejection terminates the process by default on Node 20+, and
// several public async routes had code paths outside their try/catch. Log and
// keep serving rather than dropping every in-flight request.
process.on("unhandledRejection", (reason) => {
  console.error("unhandled rejection:", reason?.stack || reason);
});

// setInterval does not await an async callback, so a run that takes longer
// than its period starts overlapping copies of itself — each holding its own
// catalogue and screening state, on a 512 MB instance. Past a dozen or so
// workspaces scanAllWorkspaces genuinely does exceed 30 minutes. This runs
// each job on a self-scheduling timer that only re-arms once the previous
// pass has finished, and logs a skip rather than silently piling up.
function everyNonOverlapping(fn, periodMs, label) {
  let running = false;
  const tick = async () => {
    if (running) { console.warn(`${label}: previous run still in progress, skipping`); return; }
    running = true;
    const t0 = Date.now();
    try { await fn(); }
    catch (e) { console.error(`${label} failed:`, e?.message || e); }
    finally {
      running = false;
      const ms = Date.now() - t0;
      if (ms > periodMs) console.warn(`${label}: took ${Math.round(ms / 1000)}s, longer than its ${Math.round(periodMs / 1000)}s period`);
    }
  };
  const timer = setInterval(tick, periodMs);
  timer.unref?.();
  return timer;
}

async function warmScreeningCache() {
  // Populates the cache the public endpoint reads from. Sequential and
  // awaited, so it never overlaps itself or another screen.
  for (const [hours, thresholdKm] of [[3, 10], [12, 25]]) {
    try { await runScreening(null, hours, thresholdKm); }
    catch (e) { console.error("warm screen failed:", e.message); }
  }
}
// Deliberately NOT run at boot. A cold screen during startup makes the health
// check fail before the instance is marked live, and it gets recycled — a boot
// loop that looks like a crash. Let it come up and serve traffic first.
setTimeout(() => { warmScreeningCache(); }, 3 * 60 * 1000).unref?.();
everyNonOverlapping(warmScreeningCache, 20 * 60 * 1000, "screening cache warm");
everyNonOverlapping(scanAllWorkspaces, 30 * 60 * 1000, "workspace scan");
everyNonOverlapping(async () => { const n = trend.prune(); if (n) console.log(`trend: pruned ${n} past encounters`); }, 6 * 60 * 60 * 1000, "trend prune");
everyNonOverlapping(snapshotPopulation, 6 * 60 * 60 * 1000, "population snapshot");
// Seal hourly — AND shortly after boot.
//
// The hourly timer alone produced zero seals in practice, and the reason is
// worth writing down: everyNonOverlapping only fires after a full period has
// elapsed, so an hourly seal needs 60 minutes of CONTINUOUS uptime. A free
// instance that spins down, redeploys, or gets recycled more often than that
// never reaches the first tick. The checkpoint that was supposed to anchor the
// archive silently never happened.
//
// Four minutes is after the health check has settled but well inside a typical
// uptime window, so a short-lived instance still contributes a checkpoint.
setTimeout(() => {
  const r = ledger.seal();
  if (r.ok && !r.unchanged) console.log(`ledger: sealed at seq ${r.seal.seq} (${r.seal.hash})`);
}, 4 * 60 * 1000).unref?.();
everyNonOverlapping(async () => {
  const r = ledger.seal();
  if (r.ok && !r.unchanged) console.log(`ledger: sealed at seq ${r.seal.seq} (${r.seal.hash})`);
  if (!r.ok && r.error !== "nothing to seal yet") console.error("ledger seal refused:", r.error);
}, 60 * 60 * 1000, "ledger seal");
everyNonOverlapping(intelligenceSweep, 6 * 60 * 60 * 1000, "intelligence sweep");
// stagger heavy boot work so the instance passes health checks first
setTimeout(snapshotPopulation, 90 * 1000);
setTimeout(intelligenceSweep, 5 * 60 * 1000);

// bootstrap the admin workspace
const { admin, created } = store.ensureAdmin(process.env.ORBITIQ_ADMIN_KEY || null);
if (created && !process.env.ORBITIQ_ADMIN_KEY) {
  console.log("─".repeat(60));
  console.log("ADMIN WORKSPACE CREATED — store this key (shown once):");
  console.log("  " + admin.apiKey);
  console.log("Set ORBITIQ_ADMIN_KEY env var to keep it stable across restarts.");
  console.log("─".repeat(60));
} else {
  console.log(`Admin workspace ready (${admin.name})`);
}
// v9: bootstrap the admin login (email/password → full-access session).
// Override via ORBITIQ_ADMIN_EMAIL / ORBITIQ_ADMIN_PASSWORD; change the
// password from the UI after first sign-in or use `npm run reset-admin`.
{
  const adminEmail = process.env.ORBITIQ_ADMIN_EMAIL || "admin@orbitiq.local";
  let adminPass = process.env.ORBITIQ_ADMIN_PASSWORD;
  const existing = auth.findAdmin();
  if (adminPass) {
    auth.setAdminPassword(adminPass, adminEmail, admin.id);
    console.log(`auth: admin password configured for ${adminEmail} from environment`);
  } else if (!existing) {
    adminPass = crypto.randomBytes(18).toString("base64url");
    console.warn(
      "\n  ORBITIQ_ADMIN_EMAIL / ORBITIQ_ADMIN_PASSWORD are not both set.\n" +
      "  A random admin password has been generated for this boot only:\n\n" +
      `      email:    ${adminEmail}\n` +
      `      password: ${adminPass}\n\n` +
      "  Run `npm run reset-admin` or sign in with your Admin API key at any time.\n");
    auth.bootstrapAdmin(adminEmail, adminPass, admin.id);
  } else {
    console.log(`auth: admin account active (${existing.email}). Use 'npm run reset-admin' or Admin API key to reset.`);
  }
}

server.listen(PORT, () => console.log(`OrbitIQ v8 listening on http://localhost:${PORT}  (API: /api/v1, WS: /ws)`));
