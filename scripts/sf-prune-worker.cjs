/**
 * Stockfish 19 NNUE Worker Thread for Offline Puzzle Curation & Safe Board Simplification.
 *
 * Uses MultiPV=2 verification to guarantee every simplified Level 1 & Level 2 puzzle:
 * 1. Remains 100% legal and non-checkmate.
 * 2. Preserves the exact intended solution move as Stockfish's #1 choice.
 * 3. Maintains a decisive winning margin (>= +1.80 pawns) and strict uniqueness (gap >= 1.50 pawns over #2).
 * 4. Recomputes exact SAN notation on the simplified board (fixing disambiguation like Nbd7 -> Nd7).
 */
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { Chess } = require("chess.js");

const sfPath = path.resolve(workerData.sfPath);
const sfCode = fs.readFileSync(sfPath, "utf8");
const mod = { exports: {} };
const fn = new Function("require", "module", "exports", "__filename", "__dirname", sfCode);
fn(require, mod, mod.exports, sfPath, path.dirname(sfPath));

const sf = mod.exports();

let readyResolve = null;
let searchResolve = null;
let lines = new Map();

sf.listener = (line) => {
  const s = String(line || "").trim();
  if (!s) return;
  if (s === "readyok" && readyResolve) {
    const r = readyResolve;
    readyResolve = null;
    r();
    return;
  }
  if (searchResolve) {
    if (s.startsWith("info ") && s.includes(" pv ") && s.includes(" score ")) {
      const tokens = s.split(/\s+/);
      let multipv = 1;
      let scoreType = "cp";
      let scoreVal = 0;
      let pvMove = "";
      for (let i = 1; i < tokens.length; i++) {
        if (tokens[i] === "multipv" && i + 1 < tokens.length) multipv = parseInt(tokens[++i], 10) || 1;
        else if (tokens[i] === "score" && i + 2 < tokens.length) {
          scoreType = tokens[++i];
          scoreVal = parseInt(tokens[++i], 10) || 0;
        } else if (tokens[i] === "pv" && i + 1 < tokens.length) {
          pvMove = tokens[++i];
          break;
        }
      }
      if (pvMove) {
        lines.set(multipv, { move: pvMove, scoreType, scoreVal });
      }
    } else if (s.startsWith("bestmove ")) {
      const r = searchResolve;
      searchResolve = null;
      r({
        line1: lines.get(1) || null,
        line2: lines.get(2) || null,
      });
    }
  }
};

function initSf() {
  return new Promise((resolve) => {
    readyResolve = resolve;
    sf.processCommand("uci");
    sf.processCommand("setoption name MultiPV value 2");
    sf.processCommand("setoption name Hash value 16");
    sf.processCommand("isready");
  });
}

function evalMultiPv2(fen, depth = 10) {
  return new Promise((resolve) => {
    lines = new Map();
    searchResolve = resolve;
    sf.processCommand(`position fen ${fen}`);
    sf.processCommand(`go depth ${depth}`);
  });
}

function sqToCoords(sq) {
  return [sq.charCodeAt(0) - 97, parseInt(sq[1], 10) - 1];
}

function coordsToSq(f, r) {
  return String.fromCharCode(97 + f) + String(r + 1);
}

/**
 * Removes a set of squares from a FEN and returns a clean FEN with valid castling/ep fields.
 */
function buildPrunedFen(baseFen, removeSet) {
  if (removeSet.size === 0) return baseFen;
  const chess = new Chess(baseFen);
  for (const sq of removeSet) {
    chess.remove(sq);
  }
  const parts = chess.fen().split(" ");
  // Revalidate castling rights against remaining kings/rooks
  let castling = "";
  const origCastling = parts[2];
  if (origCastling.includes("K") && chess.get("e1")?.type === "k" && chess.get("e1")?.color === "w" && chess.get("h1")?.type === "r" && chess.get("h1")?.color === "w") castling += "K";
  if (origCastling.includes("Q") && chess.get("e1")?.type === "k" && chess.get("e1")?.color === "w" && chess.get("a1")?.type === "r" && chess.get("a1")?.color === "w") castling += "Q";
  if (origCastling.includes("k") && chess.get("e8")?.type === "k" && chess.get("e8")?.color === "b" && chess.get("h8")?.type === "r" && chess.get("h8")?.color === "b") castling += "k";
  if (origCastling.includes("q") && chess.get("e8")?.type === "k" && chess.get("e8")?.color === "b" && chess.get("a8")?.type === "r" && chess.get("a8")?.color === "b") castling += "q";
  parts[2] = castling || "-";
  parts[3] = "-"; // Clear en-passant if pawns changed
  return parts.join(" ");
}

/**
 * Validates that testFen is legal, opponent isn't already in check, and expectedUci executes cleanly without checkmate.
 */
function replayAndValidate(testFen, expectedUci) {
  let chess;
  try {
    chess = new Chess(testFen);
  } catch {
    return null;
  }

  // Ensure both kings exist
  let wK = false, bK = false;
  for (const row of chess.board()) {
    for (const p of row) {
      if (p?.type === "k") {
        if (p.color === "w") wK = true;
        else bK = true;
      }
    }
  }
  if (!wK || !bK) return null;

  // Ensure side NOT to move is not currently in check (illegal position)
  const flippedParts = testFen.split(" ");
  flippedParts[1] = flippedParts[1] === "w" ? "b" : "w";
  flippedParts[3] = "-";
  try {
    const oppCheckTest = new Chess(flippedParts.join(" "));
    if (oppCheckTest.inCheck()) return null;
  } catch {
    return null;
  }

  if (chess.isGameOver()) return null;

  const sanPv = [];
  const lanPv = [];
  for (const uci of expectedUci) {
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? uci[4] : undefined;
    try {
      const m = chess.move({ from, to, promotion });
      if (!m) return null;
      if (chess.isCheckmate() || m.san.includes("#")) return null;
      sanPv.push(m.san);
      lanPv.push(`${from}${to}${promotion || ""}`);
    } catch {
      return null;
    }
  }
  return { sanPv, lanPv };
}

/**
 * Computes locked core squares that must NEVER be pruned because they participate in the tactic,
 * king safety, or slider lines of the solution.
 */
function computeCoreAndBystanders(fen, protectedUciMoves) {
  const chess = new Chess(fen);
  const core = new Set();

  // Always lock both kings and pawns directly shielding kings
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = board[r][f];
      if (p?.type === "k") {
        core.add(p.square);
        const [kf, kr] = sqToCoords(p.square);
        const shieldRank = p.color === "w" ? kr + 1 : kr - 1;
        for (let df = -1; df <= 1; df++) {
          const sf = kf + df;
          if (sf >= 0 && sf < 8 && shieldRank >= 0 && shieldRank < 8) {
            const shieldSq = coordsToSq(sf, shieldRank);
            const sp = chess.get(shieldSq);
            if (sp && sp.color === p.color && sp.type === "p") {
              core.add(shieldSq);
            }
          }
        }
      }
    }
  }

  // Lock every square involved in the solution sequence (and continuation targets)
  const sim = new Chess(fen);
  const actionCoords = [];
  for (const uci of protectedUciMoves) {
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? uci[4] : undefined;
    core.add(from);
    core.add(to);
    actionCoords.push(sqToCoords(from), sqToCoords(to));
    try {
      sim.move({ from, to, promotion });
    } catch {
      break;
    }
  }

  // Compute centroid of tactical action
  let cx = 3.5, cy = 3.5;
  if (actionCoords.length > 0) {
    cx = actionCoords.reduce((s, c) => s + c[0], 0) / actionCoords.length;
    cy = actionCoords.reduce((s, c) => s + c[1], 0) / actionCoords.length;
  }

  // Collect candidate bystanders sorted FARTHEST FIRST from tactical centroid
  const bystanders = [];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = board[r][f];
      if (!p || core.has(p.square)) continue;
      const [pf, pr] = sqToCoords(p.square);
      const dist = Math.abs(pf - cx) + Math.abs(pr - cy);
      // Slight preference to prune pawns slightly after idle major/minor pieces or farthest first
      bystanders.push({ square: p.square, dist, type: p.type });
    }
  }

  bystanders.sort((a, b) => b.dist - a.dist);
  return bystanders.map((b) => b.square);
}

/**
 * Checks whether a FEN + expectedUci passes strict Stockfish 19 MultiPV=2 uniqueness,
 * decisive winning margin, AND anti-"already-winning cleanup" verification.
 */
async function passesStockfishCheck(testFen, expectedUci, depth = 10, requireTurningPoint = true) {
  const replay = replayAndValidate(testFen, expectedUci);
  if (!replay) return null;

  // Verify ply 0
  const ev0 = await evalMultiPv2(testFen, depth);
  if (!ev0.line1 || ev0.line1.move !== expectedUci[0]) return null;
  if (ev0.line1.scoreType === "mate") return null; // Never allow checkmates in Tactics Suite
  if (ev0.line1.scoreVal < 220) return null; // Must win decisive material/advantage (>= +2.2 pawns)

  if (ev0.line2) {
    if (ev0.line2.scoreType === "mate" && ev0.line2.scoreVal > 0) return null; // Alternate forced mate!
    const score2Cp = ev0.line2.scoreType === "mate" ? -10000 : ev0.line2.scoreVal;
    // Strict uniqueness: #1 must beat #2 by at least 2.0 full pawns
    if (ev0.line1.scoreVal - score2Cp < 200) return null;
    // Anti-questionable gate: if the 2nd-best move is ALREADY crushing (+2.0 or more),
    // the player doesn't actually need this tactic (e.g. already up a queen on move 3)!
    if (requireTurningPoint && score2Cp > 190) return null;
  }

  // If multi-move (Level 2 setup), also verify ply 2 after opponent's reply
  if (expectedUci.length >= 3) {
    const c2 = new Chess(testFen);
    for (let k = 0; k < 2; k++) {
      const u = expectedUci[k];
      c2.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
    }
    const ev2 = await evalMultiPv2(c2.fen(), depth);
    if (!ev2.line1 || ev2.line1.move !== expectedUci[2]) return null;
    if (ev2.line1.scoreType === "mate") return null;
    if (ev2.line1.scoreVal < 220) return null;
    if (ev2.line2) {
      const s2 = ev2.line2.scoreType === "mate" ? (ev2.line2.scoreVal > 0 ? 10000 : -10000) : ev2.line2.scoreVal;
      if (ev2.line1.scoreVal - s2 < 170) return null;
    }
  }

  return replay;
}

/**
 * Safely prunes up to `maxPruneFraction` of bystander pieces using fast batch-then-chunk Stockfish verification.
 */
async function safePruneBoard(baseFen, solutionUci, protectedUci, maxPruneFraction = 1.0, depth = 10, requireTurningPoint = true) {
  const candidates = computeCoreAndBystanders(baseFen, protectedUci);
  if (candidates.length === 0) {
    const replay = replayAndValidate(baseFen, solutionUci);
    return replay ? { fen: baseFen, prunedCount: 0, ...replay } : null;
  }

  const maxToRemove = Math.max(0, Math.round(candidates.length * maxPruneFraction));
  const pool = candidates.slice(0, maxToRemove);

  // Fast path: try removing ALL pool bystanders in 1 Stockfish call!
  if (pool.length > 0) {
    const allSet = new Set(pool);
    const fullPrunedFen = buildPrunedFen(baseFen, allSet);
    const fullCheck = await passesStockfishCheck(fullPrunedFen, solutionUci, depth, requireTurningPoint);
    if (fullCheck) {
      return { fen: fullPrunedFen, prunedCount: pool.length, ...fullCheck };
    }
  }

  // Smart chunked pruning (chunks of 3, bisecting failing chunks 1-by-1)
  const removed = new Set();
  const CHUNK = 3;
  for (let i = 0; i < pool.length; i += CHUNK) {
    const slice = pool.slice(i, i + CHUNK);
    const trial = new Set([...removed, ...slice]);
    const trialFen = buildPrunedFen(baseFen, trial);
    const ok = await passesStockfishCheck(trialFen, solutionUci, depth, requireTurningPoint);
    if (ok) {
      for (const sq of slice) removed.add(sq);
    } else if (slice.length > 1) {
      for (const sq of slice) {
        const single = new Set([...removed, sq]);
        const sFen = buildPrunedFen(baseFen, single);
        const sOk = await passesStockfishCheck(sFen, solutionUci, depth, requireTurningPoint);
        if (sOk) removed.add(sq);
      }
    }
  }

  const finalFen = buildPrunedFen(baseFen, removed);
  const finalReplay = replayAndValidate(finalFen, solutionUci);
  if (!finalReplay) {
    const orig = replayAndValidate(baseFen, solutionUci);
    return orig ? { fen: baseFen, prunedCount: 0, ...orig } : null;
  }
  return { fen: finalFen, prunedCount: removed.size, ...finalReplay };
}

/**
 * Decides whether the penultimate solver move (e.g. B2) delivered the motif and the final move (B3)
 * merely harvested the won piece — so Level 1 always tests the actual motif move!
 */
function shouldIsolateOnPenultimateMove(fens, solSan, solUci) {
  if (solUci.length < 3) return false;
  const lastIdx = solUci.length - 1;
  const prevIdx = lastIdx - 2;
  const prevSan = solSan[prevIdx] || "";
  const lastSan = solSan[lastIdx] || "";

  // If final move is a quiet capture (no check, no promotion) AND previous solver move gave check or was non-capture motif strike
  if (lastSan.includes("x") && !lastSan.includes("+") && !lastSan.includes("=")) {
    if (prevSan.includes("+")) return true;
    // Check if prev move attacked 2+ opponent pieces (fork/double attack)
    try {
      const c = new Chess(fens[prevIdx]);
      const u = solUci[prevIdx];
      const moved = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
      if (moved) {
        const opp = moved.color === "w" ? "b" : "w";
        const moverColor = moved.color;
        let attackedTargets = 0;
        for (const row of c.board()) {
          for (const p of row) {
            if (p && p.color === opp && p.type !== "p" && c.isAttacked(p.square, moverColor)) {
              attackedTargets++;
            }
          }
        }
        if (attackedTargets >= 2) return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

const TIER_NAMES = {
  1: "Novice Observer",
  2: "Tactical Apprentice",
  3: "Pattern Scout",
  4: "Combinant",
  5: "Board Visionary",
  6: "Calculation Specialist",
  7: "Tactical Strategist",
  8: "Master Tactician",
  9: "Grandmaster Virtuoso",
};

async function processBasePuzzle(item) {
  const {
    id,
    fen: rawFen,
    moves,
    rating,
    popularity,
    nbPlays,
    primaryMotif,
    secondaryMotifs,
    gameUrl,
    openingTags,
    band,
    openingSystemId,
    openingDisplayName,
  } = item;

  // Replay blunder Moves[0] to reach actual puzzle start
  const startChess = new Chess(rawFen);
  const blunderUci = moves[0];
  try {
    const bm = startChess.move({
      from: blunderUci.slice(0, 2),
      to: blunderUci.slice(2, 4),
      promotion: blunderUci.length > 4 ? blunderUci[4] : undefined,
    });
    if (!bm) return null;
  } catch {
    return null;
  }

  const startFen = startChess.fen();
  const initialTurn = startChess.turn() === "b" ? "black" : "white";
  const solUci = moves.slice(1);
  if (solUci.length < 3 || solUci.length % 2 === 0) return null; // Must end on solver's move

  // Build fens[] and solSan[] for every ply of the original solution
  const fens = [startFen];
  const solSan = [];
  const sim = new Chess(startFen);
  for (const u of solUci) {
    try {
      const m = sim.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
      if (!m || sim.isCheckmate() || m.san.includes("#")) return null;
      solSan.push(m.san);
      fens.push(sim.fen());
    } catch {
      return null;
    }
  }

  const lastIdx = solUci.length - 1;
  const isolatePenultimate = shouldIsolateOnPenultimateMove(fens, solSan, solUci);

  // Verify full game start position is a genuine turning point AND ply 0 + ply 2 are strictly unique
  const fullStartCheck = await passesStockfishCheck(startFen, solUci.slice(0, 3), 10, true);
  if (!fullStartCheck) return null;

  // Smartly pick the Stage 1 (1-move isolated strike) turning point!
  // Prefer penultimate if it delivered the motif; otherwise test final -> penultimate -> start
  // requiring that missing the move actually throws away the win (score2 <= 190 cp).
  const candidateOrder =
    solUci.length >= 5
      ? isolatePenultimate
        ? [lastIdx - 2, lastIdx, 0]
        : [lastIdx, lastIdx - 2, 0]
      : isolatePenultimate
        ? [0, 2]
        : [2, 0];

  let chosenIdx = -1;
  for (const idx of candidateOrder) {
    if (idx < 0 || idx >= solUci.length) continue;
    const chk = await passesStockfishCheck(fens[idx], [solUci[idx]], 10, true);
    if (chk) {
      chosenIdx = idx;
      break;
    }
  }
  if (chosenIdx < 0) return null;

  const s1Fen = fens[chosenIdx];
  const s1Uci = [solUci[chosenIdx]];
  const s1Protected = solUci.slice(chosenIdx); // Lock targets attacked by the motif strike!

  // Stage 2 starts 1 full move (2 plies) earlier than Stage 1 when possible, setting up the tactic
  const setupStart = Math.max(0, chosenIdx - 2);
  const s2EndExclusive =
    chosenIdx === 0
      ? Math.min(solUci.length, 3)
      : Math.min(solUci.length, chosenIdx + 1);
  const s2Fen = fens[setupStart];
  const s2Uci = solUci.slice(setupStart, s2EndExclusive);
  const s2Protected = solUci.slice(setupStart);

  // If Stage 2 starts mid-combination, verify its starting position is also a clean unique turning point
  if (setupStart > 0) {
    const s2BaseCheck = await passesStockfishCheck(s2Fen, s2Uci, 10, true);
    if (!s2BaseCheck) return null;
  }

  const s3Fen = startFen;
  const s3Uci = solUci;

  // Prune Stage 1 (maximal safe simplification) and Stage 2 (moderate ~45% simplification)
  const pruned1 = await safePruneBoard(s1Fen, s1Uci, s1Protected, 1.0, 10, true);
  if (!pruned1) return null;

  const pruned2 = await safePruneBoard(s2Fen, s2Uci, s2Protected, 0.45, 10, true);
  if (!pruned2) return null;

  const fullReplay = replayAndValidate(s3Fen, s3Uci);
  if (!fullReplay) return null;

  const baseLvl = band === 1 ? 1 : band === 2 ? 4 : 7;
  const l1 = baseLvl;
  const l2 = baseLvl + 1;
  const l3 = baseLvl + 2;

  const primaryTag = (openingTags && openingTags[0]) || openingDisplayName;
  const cleanTagLabel = primaryTag.replace(/_/g, " ");

  const makeEntry = (lvl, stage, res, ratingOffset, desc) => ({
    id: `cur-${openingSystemId}-${id}-L${lvl}`,
    basePuzzleId: id,
    scaffoldStage: stage,
    band,
    prunedPieceCount: res.prunedCount,
    popularity,
    nbPlays,
    gameUrl,
    openingTags,
    fen: res.fen,
    initialTurn,
    solutionPv: res.sanPv,
    solutionLanPv: res.lanPv,
    primaryMotif,
    secondaryMotifs,
    tierLevel: lvl,
    tierName: TIER_NAMES[lvl],
    rating: Math.max(600, rating + ratingOffset),
    moveLength: Math.ceil(res.sanPv.length / 2),
    sourceGameId: id,
    players: `${cleanTagLabel} · Lichess #${id}`,
    openingName: openingDisplayName,
    repertoireSystemId: openingSystemId,
    explanation: `${desc} (${cleanTagLabel} · Rating ${rating} · ${popularity}% popularity).`,
    isCheckmate: false,
  });

  return [
    makeEntry(
      l1,
      "isolated",
      pruned1,
      -200,
      `Level ${l1} Isolated Pattern (${pruned1.prunedCount} bystander pieces pruned): Spot the ${primaryMotif} strike in 1 move`,
    ),
    makeEntry(
      l2,
      "setup",
      pruned2,
      -80,
      `Level ${l2} Tactical Setup (${pruned2.prunedCount} bystanders pruned): Set up and execute the ${primaryMotif}`,
    ),
    makeEntry(
      l3,
      "full_game",
      { fen: s3Fen, prunedCount: 0, ...fullReplay },
      0,
      `Level ${l3} Full Real Game: Find the complete ${Math.ceil(fullReplay.sanPv.length / 2)}-move ${primaryMotif} combination on the original board`,
    ),
  ];
}

(async () => {
  await initSf();
  parentPort.on("message", async (msg) => {
    if (msg.type === "quit") {
      sf.processCommand("quit");
      process.exit(0);
    }
    if (msg.type === "job") {
      try {
        const result = await processBasePuzzle(msg.item);
        parentPort.postMessage({ type: "done", id: msg.item.id, result });
      } catch (err) {
        parentPort.postMessage({ type: "done", id: msg.item.id, result: null, error: String(err) });
      }
    }
  });
  parentPort.postMessage({ type: "ready" });
})();
