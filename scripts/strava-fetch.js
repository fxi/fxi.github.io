/**
 * strava-fetch.js
 *
 * Incrementally downloads all Strava activities and their GPS streams.
 * Stores everything locally under data/strava/ (gitignored).
 *
 * Layout:
 *   data/strava/activities.json          — full activity metadata list
 *   data/strava/streams/{id}.json        — latlng + altitude stream per activity
 *
 * Rate limiting:
 *   Strava allows 200 req / 15 min and 2 000 req / day.
 *   This script targets ~40 req/min (one every 1.5 s) — well within limits.
 *   Daily runs only fetch streams for new activities; existing ones are skipped.
 *
 * Usage:
 *   node --env-file=.env scripts/strava-fetch.js
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT          = join(__dirname, "..");
const DATA_DIR      = join(ROOT, "data", "strava");
const STREAMS_DIR   = join(DATA_DIR, "streams");
const ACTIVITIES_PATH = join(DATA_DIR, "activities.json");

mkdirSync(STREAMS_DIR, { recursive: true });

// ── env ───────────────────────────────────────────────────────────────────────

const {
  STRAVA_ID:            stravaClientId,
  STRAVA_SECRET:        stravaClientSecret,
  STRAVA_REFRESH_TOKEN: stravaRefreshToken,
  STRAVA_ACCESS_TOKEN:  stravaAccessTokenEnv,
} = process.env;

if (!stravaClientId || !stravaClientSecret) {
  console.error("Missing STRAVA_ID or STRAVA_SECRET.");
  process.exit(1);
}

// ── rate limiter ──────────────────────────────────────────────────────────────

const INTERVAL_MS = 1500; // 40 req/min — well under 200/15 min limit
let lastRequestAt = 0;

async function rateWait() {
  const elapsed = Date.now() - lastRequestAt;
  const wait    = INTERVAL_MS - elapsed;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

// ── Strava auth ───────────────────────────────────────────────────────────────

async function getStravaToken() {
  if (stravaRefreshToken) {
    await rateWait();
    const res = await fetch("https://www.strava.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id:     stravaClientId,
        client_secret: stravaClientSecret,
        grant_type:    "refresh_token",
        refresh_token: stravaRefreshToken,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      console.log("  ✓ Strava token refreshed");
      return data.access_token;
    }
    console.warn("  ⚠ Refresh failed, falling back to STRAVA_ACCESS_TOKEN");
  }
  if (stravaAccessTokenEnv) return stravaAccessTokenEnv;
  throw new Error(
    "Could not obtain Strava access token — set STRAVA_REFRESH_TOKEN or STRAVA_ACCESS_TOKEN",
  );
}

async function stravaGet(path, token, params = {}) {
  await rateWait();
  const url = new URL(`https://www.strava.com/api/v3${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // Surface rate-limit headers if present
    const usage = res.headers.get("X-RateLimit-Usage") ?? "?";
    const limit = res.headers.get("X-RateLimit-Limit") ?? "?";
    throw new Error(
      `Strava GET ${path} → HTTP ${res.status}: ${body.slice(0, 200)}\n  rate: ${usage}/${limit}`,
    );
  }
  return res.json();
}

// ── helpers ───────────────────────────────────────────────────────────────────

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

function streamPath(id) {
  return join(STREAMS_DIR, `${id}.json`);
}

// Sport types with no GPS (skip stream fetch, write empty sentinel)
const NO_GPS_TYPES = new Set(["VirtualRide", "VirtualRun"]);

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("=== Strava fetch ===");

  const token = await getStravaToken();

  // 1. Load existing cached activities
  const existing = loadJson(ACTIVITIES_PATH, []);
  const existingIds = new Set(existing.map((a) => String(a.id)));
  console.log(`  Cached activities: ${existing.length}`);

  // 2. Fetch current list from Strava (paginated, 200/page)
  console.log("\nFetching activity list from Strava…");
  const remote = [];
  let page = 1;
  while (true) {
    process.stdout.write(`  Page ${page}… `);
    const batch = await stravaGet("/athlete/activities", token, {
      per_page: 200,
      page,
    });
    if (!batch.length) { console.log("done."); break; }
    console.log(`${batch.length} activities`);
    remote.push(...batch);
    if (batch.length < 200) break;
    page++;
  }
  console.log(`  Total on Strava: ${remote.length}`);

  // 3. Merge metadata (always refresh summaries, detect new IDs)
  const mergedById = new Map(existing.map((a) => [String(a.id), a]));
  const newIds = [];
  for (const act of remote) {
    const id = String(act.id);
    mergedById.set(id, act);
    if (!existingIds.has(id)) newIds.push(id);
  }
  const activities = [...mergedById.values()];
  writeFileSync(ACTIVITIES_PATH, JSON.stringify(activities, null, 2) + "\n");
  console.log(`  New activities: ${newIds.length}`);
  console.log(`  Saved ${activities.length} activities → ${ACTIVITIES_PATH}`);

  // 4. Fetch streams for PUBLIC activities that don't have one yet.
  //    Private / followers-only activities get an empty sentinel so we never retry them.
  let skippedPrivate = 0;
  for (const a of activities) {
    const visibility = a.visibility ?? "everyone";
    if (visibility !== "everyone" && !existsSync(streamPath(a.id))) {
      writeFileSync(streamPath(a.id), JSON.stringify({ latlng: [], altitude: [], private: true }));
      skippedPrivate++;
    }
  }
  if (skippedPrivate > 0) console.log(`  Skipped ${skippedPrivate} private/followers-only activities`);

  const needsStream = activities.filter((a) => {
    const sport      = a.sport_type ?? a.type ?? "";
    const visibility = a.visibility ?? "everyone";
    return (
      !existsSync(streamPath(a.id)) &&
      !NO_GPS_TYPES.has(sport) &&
      visibility === "everyone"
    );
  });

  console.log(`\nStreams to fetch: ${needsStream.length}`);
  if (needsStream.length === 0) {
    console.log("  Nothing to do — all streams already cached.");
    return;
  }

  let ok = 0, noGps = 0, errors = 0;

  for (let i = 0; i < needsStream.length; i++) {
    const act   = needsStream[i];
    const id    = String(act.id);
    const sport = (act.sport_type ?? act.type ?? "?").padEnd(20);
    const name  = (act.name ?? "?").slice(0, 40);
    process.stdout.write(`  [${i + 1}/${needsStream.length}] ${id} ${sport} ${name} … `);

    try {
      const data = await stravaGet(
        `/activities/${id}/streams`,
        token,
        { keys: "latlng,altitude", key_by_type: "true" },
      );

      const latlng   = data?.latlng?.data   ?? [];
      const altitude = data?.altitude?.data ?? [];

      if (!latlng.length) {
        console.log("no GPS");
        // Write empty sentinel so we never retry
        writeFileSync(streamPath(id), JSON.stringify({ latlng: [], altitude: [] }));
        noGps++;
      } else {
        writeFileSync(streamPath(id), JSON.stringify({ latlng, altitude }));
        console.log(`✓ ${latlng.length} pts`);
        ok++;
      }
    } catch (err) {
      console.log(`✗ ${err.message.split("\n")[0]}`);
      errors++;
    }
  }

  const totalStreams = existingIds.size + ok + noGps;
  console.log(`\nDone.  fetched: ${ok} ✓  no-GPS: ${noGps}  errors: ${errors}`);
  console.log(`Cached streams: ${totalStreams}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
