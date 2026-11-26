/**
 * Tactics Session Engine (80% Easy / 20% Hard Band-Above Training Queue)
 *
 * Implements cognitive-science-backed tactical training sessions:
 * - 80% Easy (Pattern Automation at active level) played FIRST
 * - 20% Hard (Calculation Stretch drawn from the Difficulty Band ABOVE) played LAST
 * - Strict Per-Puzzle History tracking: never repeats already-solved puzzles
 * - Clean separation across the 3 Bands:
 *   Band 1 (Levels 1-3) -> Hard stretch draws from Band 2 (Levels 4-6)
 *   Band 2 (Levels 4-6) -> Hard stretch draws from Band 3 (Levels 7-9)
 *   Band 3 (Levels 7-9) -> Hard stretch draws from highest-rated Level 9 puzzles
 */

import {
  type PuzzleAttemptRecord,
  type TacticalDifficultyBand,
  type TacticalMotif,
  type TacticalTierLevel,
  type TacticsPuzzleItem,
} from "../services/repertoireStorage";

export interface SessionQueueItem {
  puzzle: TacticsPuzzleItem;
  phase: "easy" | "hard";
  indexInSession: number;
  totalInSession: number;
}

export interface BuiltTacticsSession {
  items: SessionQueueItem[];
  easyCount: number;
  hardCount: number;
  activeLevel: TacticalTierLevel;
  activeBand: TacticalDifficultyBand;
  hardBandLabel: string;
  totalAtLevel: number;
  solvedAtLevel: number;
  remainingUnsolvedAtLevel: number;
  remainingUnsolvedHard: number;
}

export function getBandForLevel(level: TacticalTierLevel): TacticalDifficultyBand {
  if (level <= 3) return 1;
  if (level <= 6) return 2;
  return 3;
}

/**
 * Returns the ordered priority of levels in the band ABOVE the active level
 * for the 20% Hard Stretch block.
 * Matches stage first (e.g. L1 -> L4 -> L5 -> L6, L2 -> L5 -> L4 -> L6, L3 -> L6 -> L5 -> L4).
 */
export function getHardStretchLevels(activeLevel: TacticalTierLevel): {
  levels: TacticalTierLevel[];
  label: string;
} {
  if (activeLevel === 1) return { levels: [4, 5, 6], label: "Band 2 (Levels 4–6)" };
  if (activeLevel === 2) return { levels: [5, 4, 6], label: "Band 2 (Levels 4–6)" };
  if (activeLevel === 3) return { levels: [6, 5, 4], label: "Band 2 (Levels 4–6)" };
  if (activeLevel === 4) return { levels: [7, 8, 9], label: "Band 3 (Levels 7–9)" };
  if (activeLevel === 5) return { levels: [8, 7, 9], label: "Band 3 (Levels 7–9)" };
  if (activeLevel === 6) return { levels: [9, 8, 7], label: "Band 3 (Levels 7–9)" };
  if (activeLevel === 7) return { levels: [9, 8], label: "Master Stretch (Levels 8–9)" };
  if (activeLevel === 8) return { levels: [9], label: "Grandmaster Stretch (Level 9)" };
  return { levels: [9], label: "Grandmaster Stretch (Peak Rated)" };
}

export interface BuildSessionOptions {
  puzzles: TacticsPuzzleItem[];
  motif: TacticalMotif;
  activeLevel: TacticalTierLevel;
  perspective: "white" | "black";
  puzzleHistory: Record<string, PuzzleAttemptRecord>;
  hiddenPuzzleIds?: string[];
  sessionSize?: number; // Default 20 (16 easy + 4 hard)
  easyRatio?: number;   // Default 0.8 (80% easy, 20% hard)
}

export function buildTacticsSession(options: BuildSessionOptions): BuiltTacticsSession {
  const {
    puzzles,
    motif,
    activeLevel,
    perspective,
    puzzleHistory,
    hiddenPuzzleIds = [],
    sessionSize = 20,
    easyRatio = 0.8,
  } = options;

  const activeBand = getBandForLevel(activeLevel);
  const { levels: hardLevels, label: hardBandLabel } = getHardStretchLevels(activeLevel);
  const hiddenSet = new Set(hiddenPuzzleIds);

  // Scope strictly to motif, perspective, non-checkmates, and non-hidden puzzles
  const scoped = puzzles.filter(
    (p) =>
      p.primaryMotif === motif &&
      p.initialTurn === perspective &&
      !p.isCheckmate &&
      !hiddenSet.has(p.id),
  );

  const isSolved = (p: TacticsPuzzleItem) => puzzleHistory[p.id]?.lastResult === "solved";
  const isUnseen = (p: TacticsPuzzleItem) => !puzzleHistory[p.id];

  // All puzzles at active level
  const allAtLevel = scoped.filter((p) => p.tierLevel === activeLevel);
  const solvedAtLevel = allAtLevel.filter(isSolved).length;

  // Unsolved Easy candidates: unseen first, then previously missed (sorted by rating ascending)
  const easyCandidates = allAtLevel
    .filter((p) => !isSolved(p))
    .sort((a, b) => {
      const aUnseen = isUnseen(a) ? 0 : 1;
      const bUnseen = isUnseen(b) ? 0 : 1;
      if (aUnseen !== bUnseen) return aUnseen - bUnseen;
      return a.rating - b.rating;
    });

  const targetEasy = Math.max(1, Math.round(sessionSize * easyRatio));
  const targetHard = Math.max(0, sessionSize - targetEasy);

  const selectedEasy = easyCandidates.slice(0, targetEasy);
  const pickedIds = new Set(selectedEasy.map((p) => p.id));
  const pickedBaseIds = new Set(
    selectedEasy.map((p) => p.basePuzzleId).filter((b): b is string => Boolean(b)),
  );

  // Hard Stretch candidates strictly from the band above (never repeating solved puzzles or same base tactic)
  const hardRank = new Map<TacticalTierLevel, number>();
  hardLevels.forEach((lvl, idx) => hardRank.set(lvl, idx));

  const hardCandidates = scoped
    .filter((p) => {
      if (!hardRank.has(p.tierLevel)) return false;
      if (isSolved(p)) return false;
      if (pickedIds.has(p.id)) return false;
      if (p.basePuzzleId && pickedBaseIds.has(p.basePuzzleId)) return false;
      return true;
    })
    .sort((a, b) => {
      // For Level 9 peak stretch, pick the highest-rated unseen puzzles
      if (activeLevel === 9) {
        return b.rating - a.rating;
      }
      const rA = hardRank.get(a.tierLevel) ?? 99;
      const rB = hardRank.get(b.tierLevel) ?? 99;
      if (rA !== rB) return rA - rB;
      const aUnseen = isUnseen(a) ? 0 : 1;
      const bUnseen = isUnseen(b) ? 0 : 1;
      if (aUnseen !== bUnseen) return aUnseen - bUnseen;
      return a.rating - b.rating;
    });

  // Deduplicate basePuzzleId within the hard block too
  const selectedHard: TacticsPuzzleItem[] = [];
  for (const cand of hardCandidates) {
    if (selectedHard.length >= targetHard) break;
    if (cand.basePuzzleId && pickedBaseIds.has(cand.basePuzzleId)) continue;
    selectedHard.push(cand);
    pickedIds.add(cand.id);
    if (cand.basePuzzleId) pickedBaseIds.add(cand.basePuzzleId);
  }

  const combined: { puzzle: TacticsPuzzleItem; phase: "easy" | "hard" }[] = [
    ...selectedEasy.map((puzzle) => ({ puzzle, phase: "easy" as const })),
    ...selectedHard.map((puzzle) => ({ puzzle, phase: "hard" as const })),
  ];

  const totalInSession = combined.length;
  const items: SessionQueueItem[] = combined.map((entry, idx) => ({
    puzzle: entry.puzzle,
    phase: entry.phase,
    indexInSession: idx,
    totalInSession,
  }));

  return {
    items,
    easyCount: selectedEasy.length,
    hardCount: selectedHard.length,
    activeLevel,
    activeBand,
    hardBandLabel,
    totalAtLevel: allAtLevel.length,
    solvedAtLevel,
    remainingUnsolvedAtLevel: easyCandidates.length,
    remainingUnsolvedHard: hardCandidates.length,
  };
}
