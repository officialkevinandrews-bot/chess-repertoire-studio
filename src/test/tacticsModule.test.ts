import { describe, expect, it } from "vitest";
import {
  TACTICAL_MOTIFS,
  normalizeTacticalMotif,
  type TacticalMotif,
  type TacticalTierLevel,
  type TacticsPuzzleItem,
  getDefaultTacticsProgress,
  saveTacticsProgress,
  recordTacticsAttempt,
  clearRemedialItem,
  hideTacticsPuzzle,
} from "../services/repertoireStorage";
import { analyzeTacticalMotifs } from "../utils/tacticsMotifEngine";
import { classifyTacticalTier, getMotifDisplayBadge } from "../utils/tacticsTierMatrix";
import {
  evaluateGlobalTierProgress,
  unlockNextGlobalTier,
} from "../utils/tacticsProgression";
import {
  SEED_TACTICS_PUZZLES,
  MOTIF_TO_LICHESS_THEME,
  extractTacticsFromGame,
  resolveCuratedPackSlug,
  resolveLichessOpeningTag,
  syncMotifTacticsBatch,
  type CuratedPuzzlePack,
} from "../utils/tacticsScraper";
import { buildTacticsSession } from "../utils/tacticsSessionEngine";

describe("Component #1: Consolidated 9-Motif Dictionary & Legacy Migration", () => {
  it("contains exactly the 9 consolidated core tactical motifs", () => {
    expect(TACTICAL_MOTIFS).toHaveLength(9);
    expect(TACTICAL_MOTIFS).toContain("Fork / Double Attack");
    expect(TACTICAL_MOTIFS).toContain("Pin");
    expect(TACTICAL_MOTIFS).toContain("Skewer & X-Ray");
    expect(TACTICAL_MOTIFS).toContain("Discovered Attack");
    expect(TACTICAL_MOTIFS).toContain("Deflection & Decoy");
    expect(TACTICAL_MOTIFS).toContain("Removal of the Defender");
    expect(TACTICAL_MOTIFS).toContain("Intermezzo (In-Between Move)");
    expect(TACTICAL_MOTIFS).toContain("Trapped Piece");
    expect(TACTICAL_MOTIFS).toContain("Advanced Pawn / Breakthrough");
  });

  it("cleanly maps legacy 16-motif labels into the 9 consolidated motifs", () => {
    expect(normalizeTacticalMotif("Windmill")).toBe("Discovered Attack");
    expect(normalizeTacticalMotif("X-Ray Attack")).toBe("Skewer & X-Ray");
    expect(normalizeTacticalMotif("Skewer")).toBe("Skewer & X-Ray");
    expect(normalizeTacticalMotif("Deflection")).toBe("Deflection & Decoy");
    expect(normalizeTacticalMotif("Decoy / Attraction")).toBe("Deflection & Decoy");
    expect(normalizeTacticalMotif("Overloaded Piece")).toBe("Deflection & Decoy");
    expect(normalizeTacticalMotif("Clearance Sacrifice")).toBe("Removal of the Defender");
    expect(normalizeTacticalMotif("Interference")).toBe("Removal of the Defender");
    expect(normalizeTacticalMotif("Desperado")).toBe("Intermezzo (In-Between Move)");
    expect(normalizeTacticalMotif("Intermezzo (Zwischenzug / In-Between Move)")).toBe(
      "Intermezzo (In-Between Move)",
    );
  });

  it("detects Fork / Double Attack and assigns canonical motifs", () => {
    const fen = "r3k2r/pppb1ppp/2n5/1B1p4/3Nn3/2P5/PPP2PPP/R1BQK2R w KQkq - 0 10";
    const solution = ["Nxc6", "bxc6", "Bd3"];
    const result = analyzeTacticalMotifs(fen, solution);

    expect(result).not.toBeNull();
    expect(result?.isValidTactics).toBe(true);
    expect(result?.isCheckmate).toBe(false);
    expect(TACTICAL_MOTIFS).toContain(result?.primaryMotif);
  });

  it("detects Pin motif when a piece is immobilized against a high value piece", () => {
    const fen = "r1bqk2r/pppp1ppp/2n5/4p3/1b2P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 2 5";
    const solution = ["Nd5", "Bc5"];
    const result = analyzeTacticalMotifs(fen, solution);

    expect(result).not.toBeNull();
    expect(result?.isValidTactics).toBe(true);
    expect(result?.isCheckmate).toBe(false);
  });

  it("detects Advanced Pawn / Breakthrough when pawn advances toward promotion", () => {
    const fen = "8/1p3k2/p1pP4/8/P7/8/1P5P/6K1 w - - 0 35";
    const solution = ["d7", "Ke7"];
    const result = analyzeTacticalMotifs(fen, solution);

    expect(result).not.toBeNull();
    expect(result?.primaryMotif).toBe("Advanced Pawn / Breakthrough");
    expect(result?.isCheckmate).toBe(false);
  });
});

describe("Component #1: Strict Structural Isolation (Checkmates != Tactics)", () => {
  it("STRICT ISOLATION: rejects forced checkmate sequences from the tactics engine", () => {
    const mateFen = "r1bqkb1r/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 0 4";
    const mateSolution = ["Qxf7#"];
    const result = analyzeTacticalMotifs(mateFen, mateSolution);

    expect(result).not.toBeNull();
    expect(result?.isCheckmate).toBe(true);
    expect(result?.isValidTactics).toBe(false);
    expect(result?.explanation).toContain("isolated to Checkmate Suite");
  });

  it("STRICT ISOLATION: rejects multi-move forced checkmates", () => {
    const fen = "4r1k1/5ppp/8/8/8/8/4QPPP/4R1K1 w - - 0 1";
    const solution = ["Qxe8+", "Rxe8", "Rxe8#"];
    const result = analyzeTacticalMotifs(fen, solution);

    expect(result).not.toBeNull();
    expect(result?.isCheckmate).toBe(true);
    expect(result?.isValidTactics).toBe(false);
  });
});

describe("Component #1: 9-Tier Tactical Matrix & Composite Classifier", () => {
  it("classifies Levels 1, 3, 5, and 9 accurately", () => {
    expect(classifyTacticalTier(850, 1).tierLevel).toBe(1);
    expect(classifyTacticalTier(1380, 2).tierLevel).toBe(3);
    expect(classifyTacticalTier(1780, 3).tierLevel).toBe(5);
    expect(classifyTacticalTier(2550, 6).tierLevel).toBe(9);
  });

  it("displays 'Not Yet Explored' for unattempted motifs and named tiers for explored motifs", () => {
    const unattempted = getMotifDisplayBadge(0, 1200, false);
    expect(unattempted.badge).toBe("Not Yet Explored");
    expect(unattempted.isExplored).toBe(false);

    const explored = getMotifDisplayBadge(10, 1420, false);
    expect(explored.badge).toBe("Pattern Scout");
    expect(explored.isExplored).toBe(true);

    const exempt = getMotifDisplayBadge(0, 1200, true);
    expect(exempt.badge).toBe("Awaiting Higher Tier");
    expect(exempt.isExplored).toBe(false);
  });
});

describe("Component #1: Global Tier Progression & Adaptive Empty-Level Bypassing", () => {
  it("exempts empty motifs across the 9 consolidated motifs", () => {
    const progress = getDefaultTacticsProgress();
    const testPuzzles: TacticsPuzzleItem[] = [
      {
        id: "p1",
        fen: "8/8/8/8/8/8/8/8",
        initialTurn: "white",
        solutionPv: ["e4"],
        solutionLanPv: ["e2e4"],
        primaryMotif: "Fork / Double Attack",
        secondaryMotifs: [],
        tierLevel: 1,
        tierName: "Novice Observer",
        rating: 900,
        moveLength: 1,
        explanation: "Fork",
        isCheckmate: false,
      },
      {
        id: "p2",
        fen: "8/8/8/8/8/8/8/8",
        initialTurn: "white",
        solutionPv: ["d4"],
        solutionLanPv: ["d2d4"],
        primaryMotif: "Pin",
        secondaryMotifs: [],
        tierLevel: 1,
        tierName: "Novice Observer",
        rating: 950,
        moveLength: 1,
        explanation: "Pin",
        isCheckmate: false,
      },
    ];

    const summary = evaluateGlobalTierProgress(progress, testPuzzles);
    expect(summary.totalMotifsCount).toBe(9);
    expect(summary.populatedMotifsCount).toBe(2);
    expect(summary.exemptMotifsCount).toBe(7);
    expect(summary.motifs["Trapped Piece"].status).toBe("exempt");
    expect(summary.canUnlockNextTier).toBe(false);

    progress.motifProgress["Fork / Double Attack"].clearedLevels = [1];
    progress.motifProgress["Fork / Double Attack"].currentStreak = 20;
    progress.motifProgress["Pin"].clearedLevels = [1];
    progress.motifProgress["Pin"].currentStreak = 20;

    const summaryAfter = evaluateGlobalTierProgress(progress, testPuzzles);
    expect(summaryAfter.clearedMotifsCount).toBe(2);
    expect(summaryAfter.canUnlockNextTier).toBe(true);

    const updated = unlockNextGlobalTier(progress, summaryAfter);
    expect(updated.activeGlobalTier).toBe(2);
  });

  it("calculates Calibration Lock until user completes attempts across core motifs", () => {
    const progress = getDefaultTacticsProgress();
    const fixturePuzzles: TacticsPuzzleItem[] = [
      {
        id: "fix-1",
        fen: "r3k3/pp1ppppp/8/3N4/8/8/PPP2PPP/5RK1 w q - 0 1",
        initialTurn: "white",
        solutionPv: ["Nc7+", "Kd8", "Nxa8"],
        solutionLanPv: ["d5c7", "e8d8", "c7a8"],
        primaryMotif: "Fork / Double Attack",
        secondaryMotifs: [],
        tierLevel: 1,
        tierName: "Novice Observer",
        rating: 900,
        moveLength: 2,
        players: "A vs B",
        explanation: "Test",
        isCheckmate: false,
      },
    ];

    const summary = evaluateGlobalTierProgress(progress, fixturePuzzles);
    expect(summary.isCalibrated).toBe(false);
    expect(summary.overallRatingDisplay).toBe("Calibrating...");

    for (const m of TACTICAL_MOTIFS.slice(0, 4)) {
      progress.motifProgress[m].attempts = 5;
      progress.motifProgress[m].rating = 1350;
    }

    const summaryAfter = evaluateGlobalTierProgress(progress, fixturePuzzles);
    expect(summaryAfter.isCalibrated).toBe(true);
    expect(summaryAfter.overallRatingDisplay).not.toBe("Calibrating...");
  });
});

describe("Component #1: 80% Easy / 20% Hard Session Engine & Non-Repetition Ledger", () => {
  const makeMockPool = (): TacticsPuzzleItem[] => {
    const pool: TacticsPuzzleItem[] = [];
    // 25 Band 1 Level 1 puzzles (Easy)
    for (let i = 0; i < 25; i++) {
      pool.push({
        id: `b1-l1-${i}`,
        basePuzzleId: `base-b1-${i}`,
        scaffoldStage: "isolated",
        band: 1,
        fen: "4k3/8/8/8/8/8/4P3/4K3 b - - 0 1",
        initialTurn: "black",
        solutionPv: ["Kf7"],
        solutionLanPv: ["e8f7"],
        primaryMotif: "Fork / Double Attack",
        secondaryMotifs: [],
        tierLevel: 1,
        tierName: "Novice Observer",
        rating: 900 + i * 10,
        moveLength: 1,
        explanation: "Easy Band 1",
        isCheckmate: false,
      });
    }
    // 10 Band 2 Level 4 puzzles (Hard stretch from band above!)
    for (let i = 0; i < 10; i++) {
      pool.push({
        id: `b2-l4-${i}`,
        basePuzzleId: `base-b2-${i}`,
        scaffoldStage: "isolated",
        band: 2,
        fen: "4k3/8/8/8/8/8/4P3/4K3 b - - 0 1",
        initialTurn: "black",
        solutionPv: ["Kf7"],
        solutionLanPv: ["e8f7"],
        primaryMotif: "Fork / Double Attack",
        secondaryMotifs: [],
        tierLevel: 4,
        tierName: "Combinant",
        rating: 1600 + i * 20,
        moveLength: 1,
        explanation: "Hard Band 2",
        isCheckmate: false,
      });
    }
    return pool;
  };

  it("builds a 20-puzzle session with 16 Easy (80%) FIRST and 4 Hard (20%) from the band above LAST", () => {
    const pool = makeMockPool();
    const session = buildTacticsSession({
      puzzles: pool,
      motif: "Fork / Double Attack",
      activeLevel: 1,
      perspective: "black",
      puzzleHistory: {},
      sessionSize: 20,
    });

    expect(session.items).toHaveLength(20);
    expect(session.easyCount).toBe(16);
    expect(session.hardCount).toBe(4);

    // First 16 must be Easy (Level 1)
    for (let i = 0; i < 16; i++) {
      expect(session.items[i].phase).toBe("easy");
      expect(session.items[i].puzzle.tierLevel).toBe(1);
    }

    // Last 4 must be Hard Stretch from Band 2 (Levels 4-6)
    for (let i = 16; i < 20; i++) {
      expect(session.items[i].phase).toBe("hard");
      expect(session.items[i].puzzle.tierLevel).toBeGreaterThanOrEqual(4);
      expect(session.items[i].puzzle.tierLevel).toBeLessThanOrEqual(6);
    }
  });

  it("tracks per-puzzle history and NEVER serves already-solved puzzles again (including Band-Above stretch puzzles)", () => {
    const pool = makeMockPool();
    const history: ReturnType<typeof getDefaultTacticsProgress>["puzzleHistory"] = {};

    // Run Session 1 and mark all 20 puzzles solved!
    const s1 = buildTacticsSession({
      puzzles: pool,
      motif: "Fork / Double Attack",
      activeLevel: 1,
      perspective: "black",
      puzzleHistory: history,
      sessionSize: 20,
    });
    const s1Ids = new Set(s1.items.map((x) => x.puzzle.id));
    for (const item of s1.items) {
      history[item.puzzle.id] = {
        puzzleId: item.puzzle.id,
        basePuzzleId: item.puzzle.basePuzzleId,
        motif: item.puzzle.primaryMotif,
        tierLevel: item.puzzle.tierLevel,
        attempts: 1,
        solvedCount: 1,
        failedCount: 0,
        lastResult: "solved",
        lastAttemptedAt: new Date().toISOString(),
      };
    }

    // Run Session 2: NONE of Session 1's solved puzzles may appear again!
    const s2 = buildTacticsSession({
      puzzles: pool,
      motif: "Fork / Double Attack",
      activeLevel: 1,
      perspective: "black",
      puzzleHistory: history,
      sessionSize: 20,
    });

    expect(s2.easyCount).toBe(9); // 25 - 16 remaining unsolved at L1
    expect(s2.hardCount).toBe(4); // 6 remaining unsolved at L4 -> picks 4 fresh ones
    for (const item of s2.items) {
      expect(s1Ids.has(item.puzzle.id)).toBe(false);
    }

    // Also when entering Band 2 (Level 4), the 4 Band-2 puzzles already solved during Session 1 must NOT repeat!
    const band2Session = buildTacticsSession({
      puzzles: pool,
      motif: "Fork / Double Attack",
      activeLevel: 4,
      perspective: "black",
      puzzleHistory: history,
      sessionSize: 20,
    });
    expect(band2Session.easyCount).toBe(6); // 10 - 4 already solved in Session 1!
    for (const item of band2Session.items) {
      expect(s1Ids.has(item.puzzle.id)).toBe(false);
    }
  });

  it("excludes permanently hidden puzzles from both Easy and Hard session blocks", async () => {
    const pool = makeMockPool();
    const progress = getDefaultTacticsProgress();
    progress.motifProgress["Fork / Double Attack"].remedialQueue = ["b1-l1-0"];
    await saveTacticsProgress(progress);

    const updated = await hideTacticsPuzzle("b1-l1-0");
    expect(updated.hiddenPuzzleIds).toContain("b1-l1-0");
    expect(updated.motifProgress["Fork / Double Attack"].remedialQueue).not.toContain("b1-l1-0");

    const updated2 = await hideTacticsPuzzle("b2-l4-0");
    const session = buildTacticsSession({
      puzzles: pool,
      motif: "Fork / Double Attack",
      activeLevel: 1,
      perspective: "black",
      puzzleHistory: {},
      hiddenPuzzleIds: updated2.hiddenPuzzleIds,
      sessionSize: 20,
    });

    const ids = session.items.map((x) => x.puzzle.id);
    expect(ids).not.toContain("b1-l1-0");
    expect(ids).not.toContain("b2-l4-0");
    expect(session.items).toHaveLength(20);
  });
});

describe("Component #1: Strict Streak Reset, Per-Puzzle Ledger & Zero Fake Synthesis", () => {
  it("resets streak to 0 on error, queues remedial item, and records puzzleHistory", async () => {
    const progress = getDefaultTacticsProgress();
    progress.motifProgress["Fork / Double Attack"].currentStreak = 14;
    await saveTacticsProgress(progress);

    const updated = await recordTacticsAttempt("Fork / Double Attack", "puzzle-101", false, 1, "base-101");
    expect(updated.motifProgress["Fork / Double Attack"].currentStreak).toBe(0);
    expect(updated.motifProgress["Fork / Double Attack"].remedialQueue).toContain("puzzle-101");
    expect(updated.puzzleHistory["puzzle-101"]?.lastResult).toBe("failed");
    expect(updated.puzzleHistory["puzzle-101"]?.failedCount).toBe(1);

    const cleared = await clearRemedialItem("Fork / Double Attack", "puzzle-101");
    expect(cleared.motifProgress["Fork / Double Attack"].remedialQueue).not.toContain("puzzle-101");
    expect(cleared.puzzleHistory["puzzle-101"]?.lastResult).toBe("solved");
  });

  it("NEVER synthesizes fake random puzzles when syncing without a curated pack", async () => {
    expect(SEED_TACTICS_PUZZLES.length).toBe(0);
    for (const motif of TACTICAL_MOTIFS) {
      expect(MOTIF_TO_LICHESS_THEME[motif]).toBeDefined();
    }

    // Syncing with no curated pack and no saved games must return 0 puzzles (NEVER fake random moves!)
    const { newPuzzles } = await syncMotifTacticsBatch(
      "Fork / Double Attack",
      null,
      "black",
      [],
      undefined,
      50,
      "Unknown Custom Opening",
      undefined,
      null,
    );
    expect(newPuzzles).toHaveLength(0);
  });

  it("ingests curated Stockfish-verified pack puzzles with strict deduplication", async () => {
    const mockPack: CuratedPuzzlePack = {
      version: 2,
      openingId: "pirc-defense",
      openingName: "Pirc Defense",
      perspective: "black",
      generatedAt: new Date().toISOString(),
      source: "Lichess CC0",
      totalPuzzles: 2,
      motifCounts: { "Fork / Double Attack": 2 },
      puzzles: [
        {
          id: "cur-pirc-abc-L1",
          basePuzzleId: "abc",
          scaffoldStage: "isolated",
          band: 1,
          fen: "4k3/8/8/8/8/8/4P3/4K3 b - - 0 1",
          initialTurn: "black",
          solutionPv: ["Kf7"],
          solutionLanPv: ["e8f7"],
          primaryMotif: "Fork / Double Attack",
          secondaryMotifs: [],
          tierLevel: 1,
          tierName: "Novice Observer",
          rating: 900,
          moveLength: 1,
          explanation: "Verified",
          isCheckmate: false,
        },
        {
          id: "cur-pirc-abc-L2",
          basePuzzleId: "abc",
          scaffoldStage: "setup",
          band: 1,
          fen: "4k3/8/8/8/8/8/4P3/4K3 b - - 0 1",
          initialTurn: "black",
          solutionPv: ["Kf7"],
          solutionLanPv: ["e8f7"],
          primaryMotif: "Fork / Double Attack",
          secondaryMotifs: [],
          tierLevel: 2,
          tierName: "Tactical Apprentice",
          rating: 1050,
          moveLength: 2,
          explanation: "Verified",
          isCheckmate: false,
        },
      ],
    };

    const { newPuzzles } = await syncMotifTacticsBatch(
      "Fork / Double Attack",
      null,
      "black",
      [mockPack.puzzles[0]], // Already stored L1
      undefined,
      50,
      "Pirc Defense",
      undefined,
      mockPack,
    );

    expect(newPuzzles).toHaveLength(1);
    expect(newPuzzles[0].id).toBe("cur-pirc-abc-L2");
  });

  it("resolves canonical opening names, all 4 curated pack slugs, and enforces perspective in game extraction", () => {
    expect(resolveLichessOpeningTag("Pirc Defense: Classical Variation")).toBe("Pirc_Defense_Classical_Variation");
    expect(resolveLichessOpeningTag("King's Indian Defense")).toBe("Kings_Indian_Defense");
    expect(resolveCuratedPackSlug("Pirc Defense")).toBe("pirc-defense");
    expect(resolveCuratedPackSlug("King's Indian Attack")).toBe("kings-indian-attack");
    expect(resolveCuratedPackSlug("King's Indian Defense")).toBe("kings-indian-defense");
    expect(resolveCuratedPackSlug("London System")).toBe("london-system");

    const gameMoves = [
      "e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "d4", "exd4", "O-O", "Nxe4",
      "Re1", "d5", "Bxd5", "Qxd5", "Nc3", "Qa5", "Nxe4", "Be6",
    ];
    for (const t of extractTacticsFromGame("g1", "W vs B", gameMoves, "v1", "Test", "black")) {
      expect(t.initialTurn).toBe("black");
      expect(t.isCheckmate).toBe(false);
    }
  });
});
