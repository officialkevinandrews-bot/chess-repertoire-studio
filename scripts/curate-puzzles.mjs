/**
 * Offline Curated Puzzle Pack Builder (Stockfish 19 NNUE MultiPV=2 Verified)
 *
 * Streams the official CC0 Lichess Puzzle Database (lichess_db_puzzle.csv.zst) ONCE
 * and curates high-popularity, Stockfish-19 MultiPV=2 verified progressive packs
 * (L1 isolated 1-move -> L2 setup -> L3 full original board across Bands 1, 2, 3)
 * for one opening or all 4 installed openings (`--opening all`).
 *
 * Usage:
 *   node scripts/curate-puzzles.mjs --opening all --perBand 50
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
    primarySubstrings: ["Pirc_Defense"],
    sisterSubstrings: ["Modern_Defense"],
  },
  "kings-indian-attack": {
    id: "kings-indian-attack",
    name: "King's Indian Attack",
    perspective: "white",
    primarySubstrings: [
      "Kings_Indian_Attack",
      "French_Defense_Kings_Indian",
      "Zukertort_Opening_Kingside_Fianchetto",
    ],
    sisterSubstrings: [
      "Reti_Opening",
      "Zukertort_Opening_Sicilian_Invitation",
      "Zukertort_Opening_Queens_Gambit",
      "Zukertort_Opening_Slav_Invitation",
      "Zukertort_Opening_Pirc_Invitation",
    ],
  },
  "kings-indian-defense": {
    id: "kings-indian-defense",
    name: "King's Indian Defense",
    perspective: "black",
    primarySubstrings: ["Kings_Indian_Defense"],
    sisterSubstrings: ["Old_Indian_Defense", "Modern_Defense", "Benoni_Defense"],
  },
  "london-system": {
    id: "london-system",
    name: "London System",
    perspective: "white",
    primarySubstrings: [
      "London_System",
      "Queens_Pawn_Game_London",
      "Queens_Pawn_Game_Accelerated_London",
      "Indian_Defense_London",
      "Indian_Defense_Accelerated_London",
      "Jobava",
    ],
    sisterSubstrings: ["Queens_Pawn_Game_Zukertort", "Colle_System"],
  },
};

const openingArg = getArg("opening", "all");
const zstPath = getArg(
  "zst",
  "C:/Users/Toadm/.gemini/antigravity/brain/bd1a439d-7640-4e91-bc49-a575ec763ac6/scratch/lichess_db_puzzle.csv.zst",
);
const perBand = parseInt(getArg("perBand", "50"), 10);
const numWorkers = parseInt(getArg("workers", String(Math.max(2, Math.min(8, os.cpus().length - 1)))), 10);

const targetSlugs =
  openingArg === "all" ? Object.keys(OPENING_CONFIGS) : openingArg.split(",").map((s) => s.trim());

for (const slug of targetSlugs) {
  if (!OPENING_CONFIGS[slug]) {
    console.error("Unknown opening slug:", slug);
    process.exit(1);
  }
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

console.log(`=== Curating [${targetSlugs.join(", ")}] | Target: ${perBand}/band × 3 bands × ${CANONICAL_MOTIFS.length} motifs ===`);
console.log(`Streaming ${zstPath} once for all openings, then running ${numWorkers} Stockfish 19 workers...`);

// Step 1: Single-pass stream of all 6.19M puzzles collecting eligible candidates for every target opening
const candidatesByOpening = {};
for (const slug of targetSlugs) {
  candidatesByOpening[slug] = Object.fromEntries(CANONICAL_MOTIFS.map((m) => [m, []]));
}

// Fast pre-check tokens across all selected openings
const allFastTokens = Array.from(
  new Set(
    targetSlugs.flatMap((slug) => [
      ...OPENING_CONFIGS[slug].primarySubstrings,
      ...OPENING_CONFIGS[slug].sisterSubstrings,
    ]),
  ),
);

const fd = fs.openSync(zstPath, "r");
const fileSize = fs.fstatSync(fd).size;

let offset = 0;
let leftover = "";
let totalRows = 0;

function processCsvLine(line) {
  totalRows++;
  if (totalRows === 1) return;

  // Quick pre-check before splitting
  let anyToken = false;
  for (const tok of allFastTokens) {
    if (line.includes(tok)) {
      anyToken = true;
      break;
    }
  }
  if (!anyToken) return;

  const parts = line.split(",");
  if (parts.length < 10) return;
  const [id, fen, movesStr, ratingStr, rdStr, popStr, playsStr, themesStr, gameUrl, openingTagsStr] = parts;
  if (!openingTagsStr) return;

  const themes = themesStr.split(" ").filter(Boolean);
  if (themes.some((t) => t.toLowerCase().includes("mate"))) return;

  const moves = movesStr.split(" ").filter(Boolean);
  if (moves.length < 4 || moves.length % 2 !== 0) return;

  const rating = parseInt(ratingStr, 10) || 1500;
  const rd = parseInt(rdStr, 10) || 100;
  const popularity = parseInt(popStr, 10) || 0;
  const nbPlays = parseInt(playsStr, 10) || 0;

  // Tightened community quality bar
  if (popularity < 72 || nbPlays < 40 || rd > 105) return;

  const matchedMotifs = [];
  for (const [th, mot] of THEME_PRIORITY) {
    if (themes.includes(th) && !matchedMotifs.includes(mot)) {
      matchedMotifs.push(mot);
    }
  }
  if (matchedMotifs.length === 0) return;

  const openingTags = openingTagsStr.split(" ").filter(Boolean);
  const preBlunderWhite = fen.includes(" w ");
  const preBlunderBlack = fen.includes(" b ");

  for (const slug of targetSlugs) {
    const cfg = OPENING_CONFIGS[slug];
    // Black solver needs White blunder (fen ' w '); White solver needs Black blunder (fen ' b ')
    if (cfg.perspective === "black" && !preBlunderWhite) continue;
    if (cfg.perspective === "white" && !preBlunderBlack) continue;

    const isPrimaryOpening = openingTags.some((t) => cfg.primarySubstrings.some((sub) => t.includes(sub)));
    const isSisterOpening =
      !isPrimaryOpening && openingTags.some((t) => cfg.sisterSubstrings.some((sub) => t.includes(sub)));
    if (!isPrimaryOpening && !isSisterOpening) continue;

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
      candidatesByOpening[slug][m].push(entry);
    }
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
      const lines = (leftover + zlib.zstdDecompressSync(comp).toString("utf8")).split("\n");
      leftover = lines.pop() || "";
      for (const l of lines) if (l) processCsvLine(l);
    }
  } else if (magic === 0xfd2fb528) {
    const comp = Buffer.allocUnsafe(fileSize - offset);
    fs.readSync(fd, comp, 0, fileSize - offset, offset);
    offset = fileSize;
    const lines = (leftover + zlib.zstdDecompressSync(comp).toString("utf8")).split("\n");
    leftover = lines.pop() || "";
    for (const l of lines) if (l) processCsvLine(l);
  } else break;
}
if (leftover) processCsvLine(leftover);
fs.closeSync(fd);

console.log(`Scanned ${totalRows.toLocaleString()} official Lichess puzzles!`);

// Step 2: Build candidate jobs per opening with strict quality ranking and 2.2x oversampling
const jobs = [];
const verifiedBuckets = {};
const OVERSAMPLE = Math.ceil(perBand * 2.2);

for (const slug of targetSlugs) {
  const cfg = OPENING_CONFIGS[slug];
  const byMotif = candidatesByOpening[slug];
  const motifsByRarity = [...CANONICAL_MOTIFS].sort((a, b) => byMotif[a].length - byMotif[b].length);
  const usedInOpening = new Set();

  for (const motif of motifsByRarity) {
    const raw = byMotif[motif].filter((c) => !usedInOpening.has(c.id));

    const qualityRank = (c) => {
      let score = c.popularity * 12 + Math.min(500, Math.log10(Math.max(1, c.nbPlays)) * 130);
      if (c.isThreeMovePlus) score += 2200;
      if (c.isPrimaryOpening) score += 900;
      if (c.themes.includes("crushing")) score += 250;
      return score;
    };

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

    for (const { band, items } of bands) {
      items.sort((a, b) => qualityRank(b) - qualityRank(a));
      const key = `${slug}|${motif}|${band}`;
      verifiedBuckets[key] = [];
      for (const c of items) {
        usedInOpening.add(c.id);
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
}

console.log(`Queued ${jobs.length} top candidates across ${targetSlugs.length} openings for Stockfish 19 MultiPV=2 verification...`);

// Step 3: Run parallel Stockfish 19 workers across all queued jobs
const sfPath = path.join(PROJECT_ROOT, "public", "stockfish-19.js");
const workerScript = path.join(__dirname, "sf-prune-worker.cjs");

let jobCursor = 0;
let processedCount = 0;
let acceptedBaseCount = 0;
let rejectedCount = 0;
const tStart = Date.now();

function nextJob() {
  while (jobCursor < jobs.length) {
    const job = jobs[jobCursor++];
    const key = `${job.openingSystemId}|${job.primaryMotif}|${job.band}`;
    if (verifiedBuckets[key].length >= perBand) continue;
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
      if (job) worker.postMessage({ type: "job", item: job });
      else worker.postMessage({ type: "quit" });
    };

    worker.on("message", (msg) => {
      if (msg.type === "ready") {
        dispatch();
      } else if (msg.type === "done") {
        processedCount++;
        if (msg.result && Array.isArray(msg.result) && msg.result.length === 3) {
          const sample = msg.result[0];
          const key = `${sample.repertoireSystemId}|${sample.primaryMotif}|${sample.band}`;
          if (verifiedBuckets[key] && verifiedBuckets[key].length < perBand) {
            verifiedBuckets[key].push(msg.result);
            acceptedBaseCount++;
          }
        } else {
          rejectedCount++;
        }

        if (processedCount % 250 === 0) {
          const secs = ((Date.now() - tStart) / 1000).toFixed(1);
          console.log(
            `[${secs}s] Processed ${processedCount} | Accepted base: ${acceptedBaseCount} (${acceptedBaseCount * 3} puzzles) | Rejected by strict gate: ${rejectedCount}`,
          );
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

// Step 4: Write each opening's verified JSON pack to public/puzzles/{slug}.json
const outDir = path.join(PROJECT_ROOT, "public", "puzzles");
fs.mkdirSync(outDir, { recursive: true });

for (const slug of targetSlugs) {
  const cfg = OPENING_CONFIGS[slug];
  const finalPuzzles = [];
  const summary = {};

  for (const motif of CANONICAL_MOTIFS) {
    let total = 0;
    const bc = {};
    for (const b of [1, 2, 3]) {
      const triples = verifiedBuckets[`${slug}|${motif}|${b}`] || [];
      bc[`B${b}`] = triples.length;
      for (const triple of triples) {
        for (const p of triple) {
          finalPuzzles.push(p);
          total++;
        }
      }
    }
    summary[motif] = { B1: bc.B1, B2: bc.B2, B3: bc.B3, total };
  }

  finalPuzzles.sort((a, b) => {
    if (a.primaryMotif !== b.primaryMotif) return a.primaryMotif.localeCompare(b.primaryMotif);
    if (a.tierLevel !== b.tierLevel) return a.tierLevel - b.tierLevel;
    return a.rating - b.rating;
  });

  const outFile = path.join(outDir, `${slug}.json`);
  const pack = {
    version: 3,
    openingId: cfg.id,
    openingName: cfg.name,
    perspective: cfg.perspective,
    generatedAt: new Date().toISOString(),
    source: "Lichess CC0 Puzzle Database (Stockfish 19 MultiPV=2 Turning-Point & Safe Pruning Verified)",
    totalPuzzles: finalPuzzles.length,
    motifCounts: Object.fromEntries(CANONICAL_MOTIFS.map((m) => [m, summary[m].total])),
    puzzles: finalPuzzles,
  };

  fs.writeFileSync(outFile, JSON.stringify(pack));
  const kb = (fs.statSync(outFile).size / 1024).toFixed(1);
  console.log(`\n✅ ${cfg.name} (${cfg.perspective.toUpperCase()}): ${finalPuzzles.length} verified puzzles -> ${outFile} (${kb} KB)`);
  console.table(summary);
}

const totalSecs = ((Date.now() - tStart) / 1000).toFixed(1);
console.log(`\n🏁 All ${targetSlugs.length} opening packs generated & verified in ${totalSecs}s!`);
