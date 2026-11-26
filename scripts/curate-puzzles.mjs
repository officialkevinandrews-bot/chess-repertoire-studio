/**
 * Offline Curated Puzzle Pack Builder (Stockfish 19 NNUE MultiPV=2 Verified)
 *
 * Streams the official CC0 Lichess Puzzle Database (lichess_db_puzzle.csv.zst),
 * extracts top community-rated opening puzzles across the 9 consolidated motifs,
 * splits them into 3 rating bands (Band 1: L1-3, Band 2: L4-6, Band 3: L7-9),
 * and runs parallel Stockfish 19 workers to generate safe, cook-free progressive
 * simplification (L1 isolated 1-move -> L2 setup -> L3 full original board).
 *
 * Usage:
 *   node scripts/curate-puzzles.mjs --opening pirc-defense --zst <path-to-zst> [--perBand 50] [--workers 6]
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import os from "node:os";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const OPENING_CONFIGS = {
  "pirc-defense": {
    id: "pirc-defense",
    name: "Pirc Defense",
    perspective: "black",
    primaryTags: ["Pirc_Defense"],
    sisterTags: ["Modern_Defense"], // Direct fianchetto transposition family (1.e4 g6 / d6)
  },
  "kings-indian-attack": {
    id: "kings-indian-attack",
    name: "King's Indian Attack",
    perspective: "white",
    primaryTags: ["Kings_Indian_Attack"],
    sisterTags: ["Reti_Opening"],
  },
  "kings-indian-defense": {
    id: "kings-indian-defense",
    name: "King's Indian Defense",
    perspective: "black",
    primaryTags: ["Kings_Indian_Defense"],
    sisterTags: ["Modern_Defense", "Benoni_Defense"],
  },
  "london-system": {
    id: "london-system",
    name: "London System",
    perspective: "white",
    primaryTags: ["London_System"],
    sisterTags: ["Queens_Pawn_Game_London_System", "Jobava_London"],
  },
};

const openingSlug = getArg("opening", "pirc-defense");
const zstPath = getArg(
  "zst",
  "C:/Users/Toadm/.gemini/antigravity/brain/bd1a439d-7640-4e91-bc49-a575ec763ac6/scratch/lichess_db_puzzle.csv.zst",
);
const perBand = parseInt(getArg("perBand", "50"), 10);
const numWorkers = parseInt(getArg("workers", String(Math.max(2, Math.min(8, os.cpus().length - 1)))), 10);

const cfg = OPENING_CONFIGS[openingSlug];
if (!cfg) {
  console.error("Unknown opening:", openingSlug);
  process.exit(1);
}

const CANONICAL_MOTIFS = [
  "Fork / Double Attack",
  "Pin",
  "Skewer & X-Ray",
  "Discovered Attack",
  "Deflection & Decoy",
  "Removal of the Defender",
  "Intermezzo (In-Between Move)",
  "Trapped Piece",
  "Advanced Pawn / Breakthrough",
];

// Ordered from most specific/rare to broadest so rarer motifs get priority when a puzzle carries multiple themes
const THEME_PRIORITY = [
  ["windmill", "Discovered Attack"],
  ["xRayAttack", "Skewer & X-Ray"],
  ["skewer", "Skewer & X-Ray"],
  ["promotion", "Advanced Pawn / Breakthrough"],
  ["advancedPawn", "Advanced Pawn / Breakthrough"],
  ["desperado", "Intermezzo (In-Between Move)"],
  ["intermezzo", "Intermezzo (In-Between Move)"],
  ["trappedPiece", "Trapped Piece"],
  ["interference", "Removal of the Defender"],
  ["clearance", "Removal of the Defender"],
  ["capturingDefender", "Removal of the Defender"],
  ["overload", "Deflection & Decoy"],
  ["deflection", "Deflection & Decoy"],
  ["attraction", "Deflection & Decoy"],
  ["discoveredCheck", "Discovered Attack"],
  ["discoveredAttack", "Discovered Attack"],
  ["pin", "Pin"],
  ["doubleCheck", "Fork / Double Attack"],
  ["fork", "Fork / Double Attack"],
];

console.log(`=== Curating ${cfg.name} (${cfg.perspective.toUpperCase()}) | Target: ${perBand}/band × 3 bands × ${CANONICAL_MOTIFS.length} motifs ===`);
console.log(`Reading ${zstPath} with ${numWorkers} Stockfish 19 workers...`);

// Step 1: Stream all pzstd frames and collect opening-verified candidates
const candidatesByMotif = Object.fromEntries(CANONICAL_MOTIFS.map((m) => [m, []]));
const fd = fs.openSync(zstPath, "r");
const fileSize = fs.fstatSync(fd).size;

let offset = 0;
let leftover = "";
let totalRows = 0;
let matchedRows = 0;

// In Lichess CSV, FEN is BEFORE opponent's blunder Moves[0].
// If perspective === "black", White makes blunder Moves[0] -> FEN has " w "
// If perspective === "white", Black makes blunder Moves[0] -> FEN has " b "
const requiredPreBlunderTurn = cfg.perspective === "black" ? " w " : " b ";

function processCsvLine(line) {
  totalRows++;
  if (totalRows === 1) return;

  // Ultra-fast substring pre-filter
  let hasPrimary = false;
  for (const tag of cfg.primaryTags) {
    if (line.includes(tag)) {
      hasPrimary = true;
      break;
    }
  }
  let hasSister = false;
  if (!hasPrimary) {
    for (const tag of cfg.sisterTags) {
      if (line.includes(tag)) {
        hasSister = true;
        break;
      }
    }
  }
  if (!hasPrimary && !hasSister) return;

  const parts = line.split(",");
  if (parts.length < 10) return;
  const [id, fen, movesStr, ratingStr, rdStr, popStr, playsStr, themesStr, gameUrl, openingTagsStr] = parts;
  if (!openingTagsStr) return;

  const openingTags = openingTagsStr.split(" ").filter(Boolean);
  const isPrimaryOpening = openingTags.some((t) => cfg.primaryTags.some((pt) => t.startsWith(pt)));
  const isSisterOpening = !isPrimaryOpening && openingTags.some((t) => cfg.sisterTags.some((st) => t.startsWith(st)));
  if (!isPrimaryOpening && !isSisterOpening) return;

  if (!fen.includes(requiredPreBlunderTurn)) return;

  const themes = themesStr.split(" ").filter(Boolean);
  // Strict isolation: NEVER include checkmate puzzles in Tactics Suite
  if (themes.some((t) => t.toLowerCase().includes("mate"))) return;

  const moves = movesStr.split(" ").filter(Boolean);
  // Accept 3+ move puzzles (moves.length >= 6) primarily, and 2-move (moves.length === 4) as secondary pool for rarer motifs
  if (moves.length < 4 || moves.length % 2 !== 0) return;

  const rating = parseInt(ratingStr, 10) || 1500;
  const rd = parseInt(rdStr, 10) || 100;
  const popularity = parseInt(popStr, 10) || 0;
  const nbPlays = parseInt(playsStr, 10) || 0;

  if (popularity < 65 || nbPlays < 30 || rd > 110) return;

  const matchedMotifs = [];
  for (const [th, mot] of THEME_PRIORITY) {
    if (themes.includes(th) && !matchedMotifs.includes(mot)) {
      matchedMotifs.push(mot);
    }
  }
  if (matchedMotifs.length === 0) return;

  matchedRows++;
  const entry = {
    id,
    fen,
    moves,
    rating,
    rd,
    popularity,
    nbPlays,
    themes,
    matchedMotifs,
    gameUrl,
    openingTags,
    isPrimaryOpening,
    isThreeMovePlus: moves.length >= 6,
  };

  for (const m of matchedMotifs) {
    candidatesByMotif[m].push(entry);
  }
}

const hdr = Buffer.alloc(12);
while (offset < fileSize) {
  if (fs.readSync(fd, hdr, 0, 12, offset) < 8) break;
  const magic = hdr.readUInt32LE(0);
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    const skipSize = hdr.readUInt32LE(4);
    const frameSize = skipSize === 4 ? hdr.readUInt32LE(8) : 0;
    offset += 8 + skipSize;
    if (frameSize > 0) {
      const comp = Buffer.allocUnsafe(frameSize);
      fs.readSync(fd, comp, 0, frameSize, offset);
      offset += frameSize;
      const text = leftover + zlib.zstdDecompressSync(comp).toString("utf8");
      const lines = text.split("\n");
      leftover = lines.pop() || "";
      for (const l of lines) if (l) processCsvLine(l);
    }
  } else if (magic === 0xfd2fb528) {
    const comp = Buffer.allocUnsafe(fileSize - offset);
    fs.readSync(fd, comp, 0, fileSize - offset, offset);
    offset = fileSize;
    const text = leftover + zlib.zstdDecompressSync(comp).toString("utf8");
    const lines = text.split("\n");
    leftover = lines.pop() || "";
    for (const l of lines) if (l) processCsvLine(l);
  } else {
    break;
  }
}
if (leftover) processCsvLine(leftover);
fs.closeSync(fd);

console.log(`Scanned ${totalRows.toLocaleString()} Lichess puzzles -> ${matchedRows.toLocaleString()} eligible ${cfg.name} candidates.`);

// Step 2: Select disjoint, highest-quality candidate queues per motif & 3 rating bands
// Process rarest motifs first so they don't lose shared puzzles to Fork/Pin
const motifsByRarity = [...CANONICAL_MOTIFS].sort(
  (a, b) => candidatesByMotif[a].length - candidatesByMotif[b].length,
);

const globallyAssignedIds = new Set();
const jobs = [];
// Oversample by 1.35x so even if Stockfish rejects a few edge cases during simplification, we still hit 50/band!
const OVERSAMPLE = Math.ceil(perBand * 1.4);
const selectedTargetByMotifBand = {};

for (const motif of motifsByRarity) {
  const raw = candidatesByMotif[motif].filter((c) => !globallyAssignedIds.has(c.id));

  // Quality score prioritizes:
  // 1. 3+ move puzzles (true L1 -> L2 -> L3 depth!)
  // 2. Primary opening tag (Pirc_Defense) before sister transposition (Modern_Defense)
  // 3. Community popularity & play count
  const qualityRank = (c) => {
    let score = c.popularity * 10 + Math.min(500, Math.log10(Math.max(1, c.nbPlays)) * 120);
    if (c.isThreeMovePlus) score += 2000;
    if (c.isPrimaryOpening) score += 600;
    if (c.themes.includes("crushing")) score += 150;
    return score;
  };

  // Pick top up-to (OVERSAMPLE * 3) best-quality candidates, then sort by real Rating into 3 equal bands!
  raw.sort((a, b) => qualityRank(b) - qualityRank(a));
  const topPool = raw.slice(0, OVERSAMPLE * 3);
  topPool.sort((a, b) => a.rating - b.rating);

  const b1End = Math.floor(topPool.length / 3);
  const b2End = Math.floor((topPool.length * 2) / 3);
  const bands = [
    { band: 1, items: topPool.slice(0, b1End) },
    { band: 2, items: topPool.slice(b1End, b2End) },
    { band: 3, items: topPool.slice(b2End) },
  ];

  // Re-sort within each band by qualityRank DESC so Stockfish verifies the very best puzzles first
  for (const { band, items } of bands) {
    items.sort((a, b) => qualityRank(b) - qualityRank(a));
    selectedTargetByMotifBand[`${motif}|${band}`] = 0;
    for (const c of items) {
      globallyAssignedIds.add(c.id);
      jobs.push({
        ...c,
        primaryMotif: motif,
        secondaryMotifs: c.matchedMotifs.filter((m) => m !== motif),
        band,
        openingSystemId: cfg.id,
        openingDisplayName: cfg.name,
      });
    }
  }
}

console.log(`Queued ${jobs.length} top candidates across ${CANONICAL_MOTIFS.length} motifs × 3 bands for Stockfish 19 MultiPV=2 verification...`);

// Step 3: Run parallel Stockfish 19 pruning workers!
const sfPath = path.join(PROJECT_ROOT, "public", "stockfish-19.js");
const workerScript = path.join(__dirname, "sf-prune-worker.cjs");

const verifiedByMotifBand = {};
for (const m of CANONICAL_MOTIFS) {
  for (const b of [1, 2, 3]) verifiedByMotifBand[`${m}|${b}`] = [];
}

let jobCursor = 0;
let processedCount = 0;
let acceptedBaseCount = 0;
let rejectedCount = 0;
const tStart = Date.now();

function nextJob() {
  while (jobCursor < jobs.length) {
    const job = jobs[jobCursor++];
    const bucket = verifiedByMotifBand[`${job.primaryMotif}|${job.band}`];
    if (bucket.length >= perBand) continue; // Band already hit exact 50 base puzzles!
    return job;
  }
  return null;
}

await new Promise((resolveAll) => {
  let activeWorkers = numWorkers;

  for (let w = 0; w < numWorkers; w++) {
    const worker = new Worker(workerScript, { workerData: { sfPath } });
    const dispatch = () => {
      const job = nextJob();
      if (job) {
        worker.postMessage({ type: "job", item: job });
      } else {
        worker.postMessage({ type: "quit" });
      }
    };

    worker.on("message", (msg) => {
      if (msg.type === "ready") {
        dispatch();
      } else if (msg.type === "done") {
        processedCount++;
        if (msg.result && Array.isArray(msg.result) && msg.result.length === 3) {
          const sample = msg.result[0];
          const key = `${sample.primaryMotif}|${sample.band}`;
          if (verifiedByMotifBand[key].length < perBand) {
            verifiedByMotifBand[key].push(msg.result);
            acceptedBaseCount++;
          }
        } else {
          rejectedCount++;
        }

        if (processedCount % 100 === 0) {
          const secs = ((Date.now() - tStart) / 1000).toFixed(1);
          console.log(`[${secs}s] Processed ${processedCount} | Accepted base: ${acceptedBaseCount} (${acceptedBaseCount * 3} puzzles) | Rejected: ${rejectedCount}`);
        }
        dispatch();
      }
    });

    worker.on("exit", () => {
      activeWorkers--;
      if (activeWorkers === 0) resolveAll();
    });
  }
});

// Step 4: Flatten, sort cleanly, and write static JSON pack to public/puzzles/{slug}.json
const finalPuzzles = [];
const motifSummary = {};

for (const motif of CANONICAL_MOTIFS) {
  let motifTotal = 0;
  const bandCounts = {};
  for (const b of [1, 2, 3]) {
    const triples = verifiedByMotifBand[`${motif}|${b}`];
    bandCounts[`B${b}`] = triples.length;
    for (const triple of triples) {
      for (const p of triple) {
        finalPuzzles.push(p);
        motifTotal++;
      }
    }
  }
  motifSummary[motif] = {
    baseB1: bandCounts.B1,
    baseB2: bandCounts.B2,
    baseB3: bandCounts.B3,
    totalScaffolded: motifTotal,
  };
}

// Sort deterministically by motif, tierLevel, rating
finalPuzzles.sort((a, b) => {
  if (a.primaryMotif !== b.primaryMotif) return a.primaryMotif.localeCompare(b.primaryMotif);
  if (a.tierLevel !== b.tierLevel) return a.tierLevel - b.tierLevel;
  return a.rating - b.rating;
});

const outDir = path.join(PROJECT_ROOT, "public", "puzzles");
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${cfg.id}.json`);

const pack = {
  version: 2,
  openingId: cfg.id,
  openingName: cfg.name,
  perspective: cfg.perspective,
  generatedAt: new Date().toISOString(),
  source: "Lichess CC0 Puzzle Database (Stockfish 19 MultiPV=2 Verified & Progressively Simplified)",
  totalPuzzles: finalPuzzles.length,
  motifCounts: Object.fromEntries(CANONICAL_MOTIFS.map((m) => [m, motifSummary[m].totalScaffolded])),
  puzzles: finalPuzzles,
};

fs.writeFileSync(outFile, JSON.stringify(pack));
const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);

console.log(`\n✅ DONE in ${elapsed}s! Wrote ${finalPuzzles.length} Stockfish-19-verified puzzles to ${outFile} (${sizeKb} KB)`);
console.table(motifSummary);
