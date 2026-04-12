/**
 * strava-tiles.js
 *
 * Converts locally cached Strava streams into a PMTiles heatmap and uploads
 * it to Exoscale S3 at: layers/heatmap.pmtiles
 *
 * Steps:
 *   1. Read data/strava/activities.json + data/strava/streams/*.json
 *   2. Emit a GeoJSON FeatureCollection (public activities only, with GPS)
 *   3. Run tippecanoe → data/strava/heatmap.pmtiles
 *   4. Upload to S3
 *
 * Usage:
 *   node --env-file=.env scripts/strava-tiles.js
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import {
  S3Client,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT        = join(__dirname, "..");
const DATA_DIR    = join(ROOT, "data", "strava");
const STREAMS_DIR = join(DATA_DIR, "streams");
const GEOJSON     = join(DATA_DIR, "heatmap.geojson");
const PMTILES     = join(DATA_DIR, "heatmap.pmtiles");
const S3_KEY      = "layers/heatmap.pmtiles";

// ── env ───────────────────────────────────────────────────────────────────────

const {
  EXOSCALE_FXI_ENDPOINT_STORAGE: endpoint,
  EXOSCALE_FXI_S3_REGION:        region,
  EXOSCALE_FXI_S3_BUCKET:        bucket,
  EXOSCALE_FXI_API_KEY:          accessKeyId,
  EXOSCALE_FXI_API_SECRET:       secretAccessKey,
} = process.env;

if (!endpoint || !region || !bucket || !accessKeyId || !secretAccessKey) {
  console.error("Missing S3 env vars (EXOSCALE_FXI_*).");
  process.exit(1);
}

const s3 = new S3Client({
  endpoint,
  region,
  credentials: { accessKeyId, secretAccessKey },
  forcePathStyle: false,
});

const { protocol, host } = new URL(endpoint);
const publicBase = `${protocol}//${bucket}.${host}`;

// ── helpers ───────────────────────────────────────────────────────────────────

function category(sportType = "") {
  const s = sportType.toLowerCase();
  if (/ride|bike|cycling/.test(s))      return "ride";
  if (/run|hike|walk|trek/.test(s))     return "walk";
  return "other";
}

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

// ── 1. Build GeoJSON ──────────────────────────────────────────────────────────

function buildGeoJson() {
  console.log("Building GeoJSON from cached streams…");

  if (!existsSync(join(DATA_DIR, "activities.json"))) {
    console.error("data/strava/activities.json not found — run strava:fetch first");
    process.exit(1);
  }

  const activities = loadJson(join(DATA_DIR, "activities.json"), []);
  const actById    = new Map(activities.map((a) => [String(a.id), a]));

  const features = [];
  const byCat    = {};
  let skippedNoGps  = 0;
  let skippedPrivate = 0;

  for (const file of readdirSync(STREAMS_DIR)) {
    if (!file.endsWith(".json")) continue;
    const id   = file.replace(".json", "");
    const data = loadJson(join(STREAMS_DIR, file), {});

    // Skip private sentinels
    if (data.private) { skippedPrivate++; continue; }

    const latlng = data.latlng ?? [];
    if (!latlng.length) { skippedNoGps++; continue; }

    // GeoJSON coords are [lon, lat]
    const coords = latlng.map(([lat, lon]) => [lon, lat]);

    const act   = actById.get(id) ?? {};
    const sport = act.sport_type ?? act.type ?? "Unknown";
    const cat   = category(sport);

    byCat[cat] = (byCat[cat] ?? 0) + 1;
    features.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: coords },
      properties: {
        id,
        sport_type: sport,
        category:   cat,
        name:       act.name ?? "",
        date:       (act.start_date_local ?? act.start_date ?? "").slice(0, 10),
      },
    });
  }

  const fc = { type: "FeatureCollection", features };
  writeFileSync(GEOJSON, JSON.stringify(fc));

  console.log(`  Activities with GPS: ${features.length}`);
  for (const [cat, n] of Object.entries(byCat).sort()) {
    console.log(`    ${cat.padEnd(8)}: ${n}`);
  }
  console.log(`  Skipped — no GPS: ${skippedNoGps}  private: ${skippedPrivate}`);
  console.log(`  Written → ${GEOJSON}`);
}

// ── 2. Run tippecanoe ─────────────────────────────────────────────────────────

function buildPmtiles() {
  console.log("\nRunning tippecanoe…");

  try {
    execSync("which tippecanoe", { stdio: "ignore" });
  } catch {
    console.error("tippecanoe not found — install with: brew install tippecanoe");
    process.exit(1);
  }

  // Remove existing file (tippecanoe won't overwrite without --force)
  if (existsSync(PMTILES)) {
    execSync(`rm -f "${PMTILES}"`);
  }

  const cmd = [
    "tippecanoe",
    `--output="${PMTILES}"`,
    "--layer=heatmap",
    "--minimum-zoom=2",
    "--maximum-zoom=14",
    "--simplification=4",
    "--simplify-only-low-zooms",
    "--drop-densest-as-needed",
    "--extend-zooms-if-still-dropping",
    "--no-tile-size-limit",
    "--force",
    `"${GEOJSON}"`,
  ].join(" ");

  execSync(cmd, { stdio: "inherit" });

  const sizeKb = Math.round(
    parseInt(execSync(`wc -c < "${PMTILES}"`).toString().trim()) / 1024,
  );
  console.log(`  ✓ PMTiles created: ${PMTILES} (${sizeKb} KB)`);
}

// ── 3. Upload to S3 ───────────────────────────────────────────────────────────

async function uploadToS3() {
  console.log("\nUploading to S3…");

  const body = readFileSync(PMTILES);

  await s3.send(
    new PutObjectCommand({
      Bucket:       bucket,
      Key:          S3_KEY,
      Body:         body,
      ContentType:  "application/octet-stream",
      CacheControl: "public, max-age=86400",
      ACL:          "public-read",
    }),
  );

  const publicUrl = `${publicBase}/${S3_KEY}`;
  console.log(`  ✓ Uploaded → ${publicUrl}`);
  console.log(`\n  Add to .env:`);
  console.log(`  PUBLIC_HEATMAP_URL=${publicUrl}`);
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("=== strava-tiles ===\n");
  buildGeoJson();
  buildPmtiles();
  await uploadToS3();
  console.log("\n=== Done ===");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
