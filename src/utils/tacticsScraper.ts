import { Chess } from "chess.js";
import {
  type TacticsPuzzleItem,
  type TacticalMotif,
  type TacticalTierLevel,
  type SavedVariation,
  getStoredLichessToken,
  normalizeTacticalMotif,
} from "../services/repertoireStorage";
import { analyzeTacticalMotifs } from "./tacticsMotifEngine";
import { classifyTacticalTier } from "./tacticsTierMatrix";

/**
 * Resolves a repertoire variation name to a standard Lichess opening angle tag.
 * e.g., "Sicilian Defense: Najdorf Variation" -> "Sicilian_Defense_Najdorf_Variation"
 */
export function resolveLichessOpeningTag(name?: string): string {
  if (!name || !name.trim()) return "";
  let clean = name
    .replace(/['`’]/g, "")
    .replace(/:\s*/g, "_")
    .replace(/[\s/]+/g, "_")
    .replace(/[^a-zA-Z0-9_-]/g, "");
  clean = clean.replace(/^_+|_+$/g, "").replace(/_+/g, "_");
  return clean;
}

/**
 * Mapping of the 9 consolidated core tactical motifs to Lichess API theme angles.
 */
export const MOTIF_TO_LICHESS_THEME: Record<TacticalMotif, string> = {
  "Fork / Double Attack": "fork",
  "Pin": "pin",
  "Skewer & X-Ray": "skewer",
  "Discovered Attack": "discoveredAttack",
  "Deflection & Decoy": "deflection",
  "Removal of the Defender": "capturingDefender",
  "Intermezzo (In-Between Move)": "intermezzo",
  "Trapped Piece": "trappedPiece",
  "Advanced Pawn / Breakthrough": "advancedPawn",
};

/**
 * All Lichess theme tags mapped cleanly to the 9 consolidated core motifs.
 */
export const LICHESS_THEME_TO_MOTIF: Record<string, TacticalMotif> = {
  fork: "Fork / Double Attack",
  doubleCheck: "Fork / Double Attack",
  pin: "Pin",
  skewer: "Skewer & X-Ray",
  xRayAttack: "Skewer & X-Ray",
  discoveredAttack: "Discovered Attack",
  discoveredCheck: "Discovered Attack",
  windmill: "Discovered Attack",
  deflection: "Deflection & Decoy",
  attraction: "Deflection & Decoy",
  overload: "Deflection & Decoy",
  capturingDefender: "Removal of the Defender",
  clearance: "Removal of the Defender",
  interference: "Removal of the Defender",
  intermezzo: "Intermezzo (In-Between Move)",
  desperado: "Intermezzo (In-Between Move)",
  trappedPiece: "Trapped Piece",
  advancedPawn: "Advanced Pawn / Breakthrough",
  promotion: "Advanced Pawn / Breakthrough",
};

/**
 * Maps an opening system name/id to its curated static puzzle pack filename in public/puzzles/.
 */
export function resolveCuratedPackSlug(systemNameOrId?: string): string | null {
  const s = (systemNameOrId || "").toLowerCase();
  if (s.includes("pirc")) return "pirc-defense";
  if (s.includes("attack") || s.includes("kia")) return "kings-indian-attack";
  if (s.includes("king") && s.includes("defense")) return "kings-indian-defense";
  if (s.includes("london")) return "london-system";
  return null;
}

export interface CuratedPuzzlePack {
  version: number;
  openingId: string;
  openingName: string;
  perspective: "white" | "black";
  generatedAt: string;
  source: string;
  totalPuzzles: number;
  motifCounts: Record<string, number>;
  puzzles: TacticsPuzzleItem[];
}

const curatedPackCache = new Map<string, CuratedPuzzlePack | null>();

/**
 * Loads a curated, Stockfish-19-verified progressive puzzle pack from /puzzles/{slug}.json.
 * Returns null cleanly if no curated pack exists for that opening yet.
 */
export async function loadCuratedOpeningPack(slug: string): Promise<CuratedPuzzlePack | null> {
  if (curatedPackCache.has(slug)) {
    return curatedPackCache.get(slug) ?? null;
  }

  try {
    // In browser / Vite dev / Cloudflare production, fetch static JSON from public/puzzles/
    if (typeof fetch === "function" && typeof window !== "undefined") {
      const res = await fetch(`/puzzles/${slug}.json`, { cache: "no-cache" });
      if (!res.ok) {
        curatedPackCache.set(slug, null);
        return null;
      }
      const pack = (await res.json()) as CuratedPuzzlePack;
      if (pack && Array.isArray(pack.puzzles)) {
        curatedPackCache.set(slug, pack);
        return pack;
      }
    }
  } catch {
    // Pack unavailable
  }

  return null;
}

export function clearCuratedPackCache(): void {
  curatedPackCache.clear();
}

/**
 * Fetches verified tactical puzzles from Lichess's curated master database
 * for a specific motif and specific player perspective (White vs Black).
 * Never synthesizes fake moves.
 */
export async function fetchLichessThematicPuzzles(
  motif: TacticalMotif,
  count = 3,
  targetColor?: "white" | "black",
  openingVariationId?: string,
  openingName?: string,
): Promise<TacticsPuzzleItem[]> {
  const canonicalMotif = normalizeTacticalMotif(motif);
  const theme = MOTIF_TO_LICHESS_THEME[canonicalMotif] || "fork";
  const token = getStoredLichessToken();
  const results: TacticsPuzzleItem[] = [];

  try {
    const batchRes = await fetch(`https://lichess.org/api/puzzle/batch/${theme}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (batchRes.ok) {
      const data = await batchRes.json();
      const items = data.puzzles || [];

      for (const item of items) {
        if (results.length >= count) break;
        try {
          const fullGame = new Chess();
          fullGame.loadPgn(item.game.pgn);
          const history = fullGame.history();
          const targetPly = item.puzzle.initialPly + 1;
          if (targetPly > history.length) continue;

          const posChess = new Chess();
          for (let i = 0; i < targetPly; i++) posChess.move(history[i]);

          const fen = posChess.fen();
          const turn = fen.includes(" w ") ? "white" : "black";
          if (targetColor && turn !== targetColor) continue;
          if ((item.puzzle.themes || []).some((t: string) => t.toLowerCase().includes("mate"))) {
            continue;
          }

          const solChess = new Chess(fen);
          const sanMoves: string[] = [];
          const lanMoves: string[] = [];
          let endsInMate = false;

          for (const uci of item.puzzle.solution) {
            const from = uci.slice(0, 2);
            const to = uci.slice(2, 4);
            const promotion = uci.length > 4 ? uci[4] : undefined;
            const m = solChess.move({ from, to, promotion });
            if (!m) break;
            sanMoves.push(m.san);
            lanMoves.push(`${from}${to}`);
            if (solChess.isCheckmate() || m.san.includes("#")) {
              endsInMate = true;
              break;
            }
          }

          if (endsInMate || sanMoves.length !== item.puzzle.solution.length) continue;

          const rating = item.puzzle.rating || 1500;
          const { tierLevel, tierName } = classifyTacticalTier(rating, sanMoves.length);
          const whitePlayer = item.game?.players?.[0]?.name || "White";
          const blackPlayer = item.game?.players?.[1]?.name || "Black";

          results.push({
            id: `lichess-${item.puzzle.id}`,
            basePuzzleId: item.puzzle.id,
            scaffoldStage: "full_game",
            fen,
            initialTurn: turn,
            solutionPv: sanMoves,
            solutionLanPv: lanMoves,
            primaryMotif: canonicalMotif,
            secondaryMotifs: [],
            tierLevel,
            tierName,
            rating,
            moveLength: Math.ceil(sanMoves.length / 2),
            sourceGameId: item.game?.id || item.puzzle.id,
            players: `${whitePlayer} vs ${blackPlayer}`,
            openingVariationId,
            openingName,
            explanation: `Verified ${turn.toUpperCase()} ${canonicalMotif} strike from ${whitePlayer} vs ${blackPlayer} (Rating ${rating}).`,
            isCheckmate: false,
          });
        } catch {
          // continue
        }
      }
    }
  } catch {
    // ignore network error
  }

  return results;
}

/**
 * Calculates raw material score for a given side.
 */
function getMaterialScore(fen: string, color: "white" | "black"): number {
  const chess = new Chess(fen);
  const board = chess.board();
  const c = color === "white" ? "w" : "b";
  const opp = color === "white" ? "b" : "w";
  const values: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

  let myScore = 0;
  let oppScore = 0;

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const piece = board[r][f];
      if (piece) {
        if (piece.color === c) myScore += values[piece.type] || 0;
        else if (piece.color === opp) oppScore += values[piece.type] || 0;
      }
    }
  }

  return myScore - oppScore;
}

/**
 * Extracts tactics from a played master game with strict perspective filtering.
 * Only accepts positions that yield a material gain (>= 2 pawns) for the target side.
 */
export function extractTacticsFromGame(
  gameId: string,
  players: string,
  movesSan: string[],
  openingVariationId?: string,
  openingName?: string,
  targetColor?: "white" | "black",
): TacticsPuzzleItem[] {
  const puzzles: TacticsPuzzleItem[] = [];
  if (!movesSan || movesSan.length < 10) return puzzles;

  const chess = new Chess();

  for (let i = 0; i < movesSan.length - 1; i++) {
    const isWhiteTurn = i % 2 === 0;
    const currentTurn: "white" | "black" = isWhiteTurn ? "white" : "black";
    const fenBefore = chess.fen();
    const moveSan = movesSan[i];

    if (targetColor && currentTurn !== targetColor) {
      try {
        chess.move(moveSan);
      } catch {
        break;
      }
      continue;
    }

    try {
      const moveObj = chess.move(moveSan);
      if (!moveObj) break;

      const moveNum = Math.floor(i / 2) + 1;
      const isInflectionPoint =
        moveNum >= 6 && (moveSan.includes("+") || moveSan.includes("x") || moveObj.piece === "n");

      if (isInflectionPoint) {
        const solutionSlice = movesSan.slice(i, Math.min(movesSan.length, i + 4));
        if (solutionSlice.length < 2) continue;

        const simChess = new Chess(fenBefore);
        const validSan: string[] = [];
        const validLan: string[] = [];
        let hasMate = false;

        for (const m of solutionSlice) {
          try {
            const res = simChess.move(m);
            if (!res) break;
            validSan.push(res.san);
            validLan.push(`${res.from}${res.to}`);
            if (simChess.isCheckmate() || res.san.includes("#")) {
              hasMate = true;
              break;
            }
          } catch {
            break;
          }
        }

        if (hasMate || validSan.length !== solutionSlice.length) continue;

        const matBefore = getMaterialScore(fenBefore, currentTurn);
        const matAfter = getMaterialScore(simChess.fen(), currentTurn);
        const netGain = matAfter - matBefore;

        if (netGain >= 2) {
          const motifAnalysis = analyzeTacticalMotifs(fenBefore, validSan);
          if (motifAnalysis && motifAnalysis.isValidTactics && !motifAnalysis.isCheckmate) {
            const estimatedRating = 1100 + Math.min(1300, moveNum * 30 + validSan.length * 100);
            const { tierLevel, tierName } = classifyTacticalTier(estimatedRating, validSan.length);

            puzzles.push({
              id: `tac-${gameId}-${i}`,
              basePuzzleId: `${gameId}-${i}`,
              scaffoldStage: "full_game",
              fen: fenBefore,
              initialTurn: currentTurn,
              solutionPv: validSan,
              solutionLanPv: validLan,
              primaryMotif: motifAnalysis.primaryMotif,
              secondaryMotifs: motifAnalysis.secondaryMotifs,
              tierLevel,
              tierName,
              rating: estimatedRating,
              moveLength: Math.ceil(validSan.length / 2),
              sourceGameId: gameId,
              players,
              openingVariationId,
              openingName,
              explanation: motifAnalysis.explanation,
              isCheckmate: false,
            });

            i += 2;
          }
        }
      }
    } catch {
      break;
    }
  }

  return puzzles;
}

/**
 * Progress telemetry for single-motif batch ingestion.
 */
export interface MotifSyncProgress {
  motif: TacticalMotif;
  currentLevel: TacticalTierLevel;
  levelCounts: Record<TacticalTierLevel, number>;
  levelTargets: Record<TacticalTierLevel, number>;
  exemptLevels: TacticalTierLevel[];
  startsAtLevel: TacticalTierLevel;
  totalPuzzlesCollected: number;
  totalTarget: number;
  statusMessage: string;
  isComplete: boolean;
  rateLimitEncountered?: boolean;
}

/**
 * Synchronizes authentic, verified puzzles for a single motif across Levels 1–9.
 *
 * STRICT QUALITY GUARANTEE:
 * - ZERO fake / randomly generated puzzles (generateOpeningTacticsPool has been permanently removed).
 * - Loads curated, Stockfish-19-verified progressive puzzle packs first (L1 simplified -> L2 setup -> L3 full game, etc.).
 * - Supplements from the user's real saved variation games when present.
 * - Strict deduplication and strict perspective isolation (no checkmates).
 */
export async function syncMotifTacticsBatch(
  motif: TacticalMotif,
  variation: SavedVariation | null,
  perspective: "white" | "black",
  existingPuzzles: TacticsPuzzleItem[],
  onProgress?: (p: MotifSyncProgress) => void,
  perLevelTarget = 50,
  systemName?: string,
  variationName?: string,
  curatedPackOverride?: CuratedPuzzlePack | null,
): Promise<{ newPuzzles: TacticsPuzzleItem[]; progress: MotifSyncProgress }> {
  const canonicalMotif = normalizeTacticalMotif(motif);

  const levelCounts: Record<TacticalTierLevel, number> = {
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
    6: 0,
    7: 0,
    8: 0,
    9: 0,
  };

  const seenIds = new Set<string>();
  for (const p of existingPuzzles) {
    seenIds.add(p.id);
    if (
      normalizeTacticalMotif(p.primaryMotif) === canonicalMotif &&
      p.initialTurn === perspective &&
      (!variation || !p.openingVariationId || p.openingVariationId === variation.id)
    ) {
      if (p.tierLevel >= 1 && p.tierLevel <= 9) {
        levelCounts[p.tierLevel]++;
      }
    }
  }

  const levelTargets: Record<TacticalTierLevel, number> = {
    1: perLevelTarget,
    2: perLevelTarget,
    3: perLevelTarget,
    4: perLevelTarget,
    5: perLevelTarget,
    6: perLevelTarget,
    7: perLevelTarget,
    8: perLevelTarget,
    9: perLevelTarget,
  };

  const totalTarget = perLevelTarget * 9;
  const newPuzzles: TacticsPuzzleItem[] = [];

  const getProgressSnapshot = (
    currentLevel: TacticalTierLevel,
    statusMessage: string,
    isComplete = false,
  ): MotifSyncProgress => {
    const totalPuzzlesCollected = (
      Object.entries(levelCounts) as [string, number][]
    ).reduce((sum, [, count]) => sum + count, 0);

    const exemptLevels: TacticalTierLevel[] = [];
    if (isComplete) {
      for (let l = 1; l <= 9; l++) {
        if (levelCounts[l as TacticalTierLevel] === 0) {
          exemptLevels.push(l as TacticalTierLevel);
        }
      }
    }

    return {
      motif: canonicalMotif,
      currentLevel,
      levelCounts: { ...levelCounts },
      levelTargets: { ...levelTargets },
      exemptLevels,
      startsAtLevel: 1,
      totalPuzzlesCollected,
      totalTarget,
      statusMessage,
      isComplete,
      rateLimitEncountered: false,
    };
  };

  // 1. Primary Source: Curated Stockfish-19-verified progressive puzzle pack (/puzzles/{slug}.json)
  const slug = resolveCuratedPackSlug(systemName || variation?.openingName || variation?.name);
  const curatedPack =
    curatedPackOverride !== undefined
      ? curatedPackOverride
      : slug
        ? await loadCuratedOpeningPack(slug)
        : null;

  if (curatedPack && curatedPack.puzzles.length > 0) {
    onProgress?.(
      getProgressSnapshot(
        1,
        `Loading Stockfish-verified ${curatedPack.openingName} pack for ${canonicalMotif}...`,
      ),
    );

    const targetVarLower = (variationName || "").toLowerCase();

    // Sort so puzzles matching the selected variation appear first, then opening-wide puzzles
    const candidates = curatedPack.puzzles
      .filter(
        (p) =>
          normalizeTacticalMotif(p.primaryMotif) === canonicalMotif &&
          p.initialTurn === perspective &&
          !p.isCheckmate &&
          !seenIds.has(p.id),
      )
      .sort((a, b) => {
        if (targetVarLower) {
          const aMatch = (a.openingTags || []).some((t) =>
            t.toLowerCase().includes(targetVarLower.split(" ")[0]),
          );
          const bMatch = (b.openingTags || []).some((t) =>
            t.toLowerCase().includes(targetVarLower.split(" ")[0]),
          );
          if (aMatch !== bMatch) return aMatch ? -1 : 1;
        }
        return a.tierLevel - b.tierLevel || (b.popularity ?? 0) - (a.popularity ?? 0);
      });

    for (const p of candidates) {
      const lvl = p.tierLevel;
      if (lvl >= 1 && lvl <= 9 && levelCounts[lvl] < levelTargets[lvl]) {
        seenIds.add(p.id);
        newPuzzles.push({
          ...p,
          primaryMotif: canonicalMotif,
          repertoireSystemId: p.repertoireSystemId || slug || undefined,
        });
        levelCounts[lvl]++;
      }
    }
  }

  // 2. Secondary Source: Extract verified tactics from the user's own saved variation games
  if (variation?.games && variation.games.length > 0) {
    onProgress?.(
      getProgressSnapshot(
        1,
        `Scanning ${variation.games.length} saved ${variation.name} games for ${canonicalMotif}...`,
      ),
    );

    for (const g of variation.games) {
      const gameTactics = extractTacticsFromGame(
        g.id,
        `${g.white.name} vs ${g.black.name}`,
        g.movesSan,
        variation.id,
        variation.name,
        perspective,
      );

      for (const t of gameTactics) {
        if (
          t.primaryMotif === canonicalMotif &&
          !seenIds.has(t.id) &&
          !t.isCheckmate &&
          t.initialTurn === perspective
        ) {
          const lvl = t.tierLevel;
          if (levelCounts[lvl] < levelTargets[lvl]) {
            seenIds.add(t.id);
            newPuzzles.push(t);
            levelCounts[lvl]++;
          }
        }
      }
    }
  }

  const totalCollected = (Object.values(levelCounts) as number[]).reduce((a, b) => a + b, 0);
  const finalMsg =
    totalCollected > 0
      ? `Loaded ${totalCollected} verified ${perspective.toUpperCase()} ${canonicalMotif} puzzles (100% authentic, zero synthetic moves).`
      : `No curated pack loaded for ${systemName || "this opening"} (${canonicalMotif}). Verified packs are installed for Pirc Defense, King's Indian Attack, King's Indian Defense, and London System.`;

  const finalSnapshot = getProgressSnapshot(9, finalMsg, true);
  onProgress?.(finalSnapshot);
  return { newPuzzles, progress: finalSnapshot };
}

/**
 * Seed database placeholder array (intentionally empty — all tactics come from verified packs or real games).
 */
export const SEED_TACTICS_PUZZLES: TacticsPuzzleItem[] = [];
