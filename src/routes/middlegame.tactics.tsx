import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chess } from "chess.js";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  Flame,
  Layers,
  Lightbulb,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Target,
  Trash2,
  Trophy,
  Volume2,
  VolumeX,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import {
  isSoundEnabled,
  toggleSound,
  playMoveSound,
  playCaptureSound,
  playCheckSound,
  playSuccessSound,
  playErrorSound,
  playCelebrationSound,
} from "@/utils/chessAudio";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ChessBoard } from "@/components/chess/ChessBoard";
import { PageHeader, Panel, TrainingLayout } from "@/components/chess/ui";
import { cn } from "@/lib/utils";
import { useChessTraining } from "@/context/useChessTraining";
import {
  TACTICAL_MOTIFS,
  TACTICAL_TIERS,
  normalizeTacticalMotif,
  type TacticalMotif,
  type TacticalTierLevel,
  type TacticsGlobalProgress,
  type TacticsPuzzleItem,
  getDefaultTacticsProgress,
  getTacticsProgress,
  saveTacticsProgress,
  getTacticsPuzzles,
  saveTacticsPuzzles,
  clearAllTacticsPuzzles,
  recordTacticsAttempt,
  clearRemedialItem,
  hideTacticsPuzzle,
} from "@/services/repertoireStorage";
import {
  evaluateGlobalTierProgress,
  unlockNextGlobalTier,
  type GlobalTierProgressSummary,
} from "@/utils/tacticsProgression";
import { getMotifDisplayBadge } from "@/utils/tacticsTierMatrix";
import {
  loadCuratedOpeningPack,
  resolveCuratedPackSlug,
  syncMotifTacticsBatch,
  type MotifSyncProgress,
} from "@/utils/tacticsScraper";
import {
  buildTacticsSession,
  getBandForLevel,
  type BuiltTacticsSession,
} from "@/utils/tacticsSessionEngine";

export const Route = createFileRoute("/middlegame/tactics")({
  head: () => ({
    meta: [
      { title: "Tactics Training — Chess Buddy" },
      {
        name: "description",
        content:
          "Progressive Stockfish-verified opening tactics with 3-stage pattern scaffolding and 80/20 easy-to-hard training sessions.",
      },
      { property: "og:title", content: "Tactics Training — Chess Buddy" },
      {
        property: "og:description",
        content:
          "Progressive Stockfish-verified opening tactics with 3-stage pattern scaffolding and 80/20 easy-to-hard training sessions.",
      },
    ],
  }),
  component: Tactics,
});

const BAND_GROUPS: {
  band: 1 | 2 | 3;
  title: string;
  subtitle: string;
  levels: TacticalTierLevel[];
}[] = [
  { band: 1, title: "Band 1 · Foundation", subtitle: "L1 Isolated → L2 Setup → L3 Full Board", levels: [1, 2, 3] },
  { band: 2, title: "Band 2 · Club", subtitle: "L4 Isolated → L5 Setup → L6 Full Board", levels: [4, 5, 6] },
  { band: 3, title: "Band 3 · Master", subtitle: "L7 Isolated → L8 Setup → L9 Full Board", levels: [7, 8, 9] },
];

const STAGE_BADGES: Record<string, { label: string; tone: string }> = {
  isolated: {
    label: "Stage 1 · Isolated 1-Move",
    tone: "bg-emerald-500/15 text-emerald-500 border-emerald-500/30",
  },
  setup: {
    label: "Stage 2 · Setup Combination",
    tone: "bg-sky-500/15 text-sky-500 border-sky-500/30",
  },
  full_game: {
    label: "Stage 3 · Full Real Game",
    tone: "bg-violet-500/15 text-violet-400 border-violet-500/30",
  },
};

const ALL_CURATED_OPENING_SLUGS = [
  "pirc-defense",
  "kings-indian-attack",
  "kings-indian-defense",
  "london-system",
] as const;

function Tactics() {
  const { activeVariation, repertoireSystems, activeSystem } = useChessTraining();

  // Default to active repertoire system or first available opening
  const [selectedSystemId, setSelectedSystemId] = useState<string>(() => {
    if (activeSystem?.id) return activeSystem.id;
    const pirc = repertoireSystems.find((s) => s.id === "pirc-defense");
    if (pirc) return pirc.id;
    return repertoireSystems.length > 0 ? repertoireSystems[0].id : "pirc-defense";
  });

  const selectedSystem = useMemo(() => {
    if (selectedSystemId === "all") return null;
    return repertoireSystems.find((s) => s.id === selectedSystemId) || null;
  }, [repertoireSystems, selectedSystemId]);

  const [selectedVariationId, setSelectedVariationId] = useState<string>("all");

  const availableVariations = useMemo(() => {
    if (!selectedSystem) return [];
    return selectedSystem.variations;
  }, [selectedSystem]);

  const selectedVariation = useMemo(() => {
    if (!selectedSystem || selectedVariationId === "all") return null;
    return selectedSystem.variations.find((v) => v.id === selectedVariationId) || null;
  }, [selectedSystem, selectedVariationId]);

  // Auto-lock perspective to system color (Black for Pirc/KID, White for KIA/London)
  const [perspective, setPerspective] = useState<"white" | "black">(() => {
    if (selectedSystem) return selectedSystem.color;
    if (activeVariation?.color) return activeVariation.color;
    return "black";
  });

  const [selectedMotif, setSelectedMotif] = useState<TacticalMotif>("Fork / Double Attack");
  const [selectedLevel, setSelectedLevel] = useState<TacticalTierLevel>(1);

  // Training Mode: 80/20 Guided Session vs Free Browse
  const [trainingMode, setTrainingMode] = useState<"session" | "browse">("session");
  const [sessionSize, setSessionSize] = useState<10 | 20 | 25>(20);
  const [activeSession, setActiveSession] = useState<BuiltTacticsSession | null>(null);
  const [sessionIdx, setSessionIdx] = useState(0);
  const [sessionResults, setSessionResults] = useState<Record<number, "solved" | "failed">>({});
  const [sessionComplete, setSessionComplete] = useState(false);

  const [isSyncing, setIsSyncing] = useState(false);
  const [isLoadingPack, setIsLoadingPack] = useState(false);
  const [isSyncModalOpen, setIsSyncModalOpen] = useState(false);
  const [syncProgress, setSyncProgress] = useState<MotifSyncProgress | null>(null);
  const [curatedPackLoadedSlug, setCuratedPackLoadedSlug] = useState<string | null>(null);

  const [progress, setProgress] = useState<TacticsGlobalProgress>(getDefaultTacticsProgress());
  const [isProgressHydrated, setIsProgressHydrated] = useState(false);
  const [allPuzzles, setAllPuzzles] = useState<TacticsPuzzleItem[]>([]);
  const [activePuzzleIndex, setActivePuzzleIndex] = useState(0);

  const [autoAdvance, setAutoAdvance] = useState(true);
  const [isPlayingSolution, setIsPlayingSolution] = useState(false);
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isRemedialFilterActive, setIsRemedialFilterActive] = useState(false);
  const [soundEnabled, setSoundEnabledState] = useState(() => isSoundEnabled());

  // Hydrate progress, stored user puzzles, and auto-load verified curated opening pack
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [p, saved] = await Promise.all([getTacticsProgress(), getTacticsPuzzles()]);
      if (cancelled) return;
      setProgress(p);
      setAllPuzzles(saved);
      setIsProgressHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Automatically load curated Stockfish-19-verified pack(s) when opening system changes
  useEffect(() => {
    let cancelled = false;
    const slugsToLoad: string[] =
      selectedSystemId === "all"
        ? [...ALL_CURATED_OPENING_SLUGS]
        : (() => {
            const s = resolveCuratedPackSlug(
              selectedSystem?.id || selectedSystem?.name || selectedSystemId,
            );
            return s ? [s] : [];
          })();

    if (slugsToLoad.length === 0) {
      setCuratedPackLoadedSlug(null);
      return;
    }

    setIsLoadingPack(true);
    Promise.all(slugsToLoad.map((slug) => loadCuratedOpeningPack(slug)))
      .then((packs) => {
        if (cancelled) return;
        const validPacks = packs.filter(
          (pack): pack is NonNullable<typeof pack> => Boolean(pack && pack.puzzles.length > 0),
        );
        if (validPacks.length > 0) {
          setCuratedPackLoadedSlug(selectedSystemId === "all" ? "all" : validPacks[0].openingId);
          setAllPuzzles((prev) => {
            const map = new Map<string, TacticsPuzzleItem>();
            for (const item of prev) map.set(item.id, item);
            for (const pack of validPacks) {
              for (const item of pack.puzzles) {
                map.set(item.id, {
                  ...item,
                  primaryMotif: normalizeTacticalMotif(item.primaryMotif),
                });
              }
            }
            return Array.from(map.values());
          });
        } else {
          setCuratedPackLoadedSlug(null);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPack(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedSystem, selectedSystemId]);

  const handleSelectSystem = (sysId: string) => {
    setSelectedSystemId(sysId);
    setSelectedVariationId("all");
    if (sysId !== "all") {
      const sys = repertoireSystems.find((s) => s.id === sysId);
      if (sys) setPerspective(sys.color);
    }
    setActivePuzzleIndex(0);
    setIsRemedialFilterActive(false);
  };

  const handleSelectVariation = (varId: string) => {
    setSelectedVariationId(varId);
    setActivePuzzleIndex(0);
    setIsRemedialFilterActive(false);
  };

  const handlePerspectiveToggle = (newPersp: "white" | "black") => {
    setPerspective(newPersp);
    setActivePuzzleIndex(0);
    setIsRemedialFilterActive(false);
  };

  const handleClearDatabase = async () => {
    if (
      !window.confirm(
        "Are you sure you want to reset your tactics progress & custom synced database? Curated opening packs remain available.",
      )
    ) {
      return;
    }
    await clearAllTacticsPuzzles();
    const resetProg = getDefaultTacticsProgress();
    await saveTacticsProgress(resetProg);
    setProgress(resetProg);
    setAllPuzzles([]);
    setActivePuzzleIndex(0);
    setIsRemedialFilterActive(false);

    // Reload curated pack(s) immediately for the selected opening
    const slugs =
      selectedSystemId === "all"
        ? [...ALL_CURATED_OPENING_SLUGS]
        : (() => {
            const s = resolveCuratedPackSlug(
              selectedSystem?.id || selectedSystem?.name || selectedSystemId,
            );
            return s ? [s] : [];
          })();
    if (slugs.length > 0) {
      const packs = await Promise.all(slugs.map((s) => loadCuratedOpeningPack(s)));
      const merged = packs.flatMap((pack) => pack?.puzzles || []);
      if (merged.length > 0) {
        setAllPuzzles(merged);
      }
    }
    toast.success("Progress & Database Reset", {
      description: "Solved puzzle history cleared. Ready for fresh sessions.",
    });
  };

  // Filter puzzles by perspective, repertoire system, and variation
  const perspectivePuzzles = useMemo(() => {
    return allPuzzles.filter((p) => {
      if (p.initialTurn !== perspective) return false;
      if (p.isCheckmate) return false;

      if (selectedSystem) {
        const sysNameLower = selectedSystem.name.toLowerCase();
        const pOpName = (p.openingName || "").toLowerCase();
        const isSystemMatch =
          p.repertoireSystemId === selectedSystem.id ||
          (p.repertoireSystemId == null || p.repertoireSystemId === "general"
            ? !p.openingName ||
              pOpName.includes(sysNameLower) ||
              (sysNameLower.includes("pirc") && (pOpName.includes("pirc") || p.id.includes("pirc"))) ||
              (sysNameLower.includes("attack") &&
                (pOpName.includes("attack") || pOpName.includes("kia") || p.id.includes("kia"))) ||
              (sysNameLower.includes("defense") &&
                sysNameLower.includes("king") &&
                (pOpName.includes("indian") || p.id.includes("kid"))) ||
              (sysNameLower.includes("london") && (pOpName.includes("london") || p.id.includes("london")))
            : false);

        if (!isSystemMatch) return false;

        if (selectedVariation) {
          const varNameLower = selectedVariation.name.toLowerCase();
          const varKeyword = varNameLower.split(" ")[0];
          const isVarMatch =
            p.repertoireVariationId === selectedVariation.id ||
            p.openingVariationId === selectedVariation.id ||
            (p.variationName && p.variationName.toLowerCase().includes(varNameLower)) ||
            (p.openingTags || []).some((t) => t.toLowerCase().includes(varKeyword)) ||
            pOpName.includes(varNameLower);
          if (!isVarMatch) return false;
        }
      }

      return true;
    });
  }, [allPuzzles, perspective, selectedSystem, selectedVariation]);

  const hiddenPuzzleSet = useMemo(
    () => new Set(progress.hiddenPuzzleIds || []),
    [progress.hiddenPuzzleIds],
  );

  // Exclude any puzzle the user explicitly hid
  const visiblePuzzles = useMemo(() => {
    if (hiddenPuzzleSet.size === 0) return perspectivePuzzles;
    return perspectivePuzzles.filter((p) => !hiddenPuzzleSet.has(p.id));
  }, [perspectivePuzzles, hiddenPuzzleSet]);

  // Counts per motif
  const puzzleCountsByMotif = useMemo(() => {
    const counts: Record<TacticalMotif, number> = {} as any;
    for (const m of TACTICAL_MOTIFS) counts[m] = 0;
    for (const p of visiblePuzzles) {
      counts[p.primaryMotif] = (counts[p.primaryMotif] || 0) + 1;
    }
    return counts;
  }, [visiblePuzzles]);

  // Level counts & solved counts for active motif
  const levelStatsForMotif = useMemo(() => {
    const stats: Record<TacticalTierLevel, { total: number; solved: number }> = {
      1: { total: 0, solved: 0 },
      2: { total: 0, solved: 0 },
      3: { total: 0, solved: 0 },
      4: { total: 0, solved: 0 },
      5: { total: 0, solved: 0 },
      6: { total: 0, solved: 0 },
      7: { total: 0, solved: 0 },
      8: { total: 0, solved: 0 },
      9: { total: 0, solved: 0 },
    };
    for (const p of visiblePuzzles) {
      if (p.primaryMotif !== selectedMotif) continue;
      const lvl = p.tierLevel;
      if (stats[lvl]) {
        stats[lvl].total++;
        if (progress.puzzleHistory?.[p.id]?.lastResult === "solved") {
          stats[lvl].solved++;
        }
      }
    }
    return stats;
  }, [visiblePuzzles, selectedMotif, progress.puzzleHistory]);

  const availableMotifPills = useMemo(() => {
    return TACTICAL_MOTIFS.filter((m) => (puzzleCountsByMotif[m] || 0) > 0).map((m) => ({
      motif: m,
      count: puzzleCountsByMotif[m],
    }));
  }, [puzzleCountsByMotif]);

  const nextIncompleteMotif = useMemo(() => {
    const currentIndex = TACTICAL_MOTIFS.indexOf(selectedMotif);
    for (let i = 1; i <= TACTICAL_MOTIFS.length; i++) {
      const nextIdx = (currentIndex + i) % TACTICAL_MOTIFS.length;
      const m = TACTICAL_MOTIFS[nextIdx];
      if ((puzzleCountsByMotif[m] || 0) < 450) return m;
    }
    return null;
  }, [selectedMotif, puzzleCountsByMotif]);

  const currentMotifRemedialIds = useMemo(() => {
    return progress.motifProgress[selectedMotif]?.remedialQueue || [];
  }, [progress, selectedMotif]);

  // All puzzles for active motif & active level (for Free Browse or Remedial Drill)
  const baseMotifPuzzles = useMemo(() => {
    return visiblePuzzles
      .filter((p) => p.primaryMotif === selectedMotif && p.tierLevel === selectedLevel)
      .sort((a, b) => a.rating - b.rating);
  }, [visiblePuzzles, selectedMotif, selectedLevel]);

  const missedPuzzlesInMotif = useMemo(() => {
    return visiblePuzzles.filter(
      (p) => p.primaryMotif === selectedMotif && currentMotifRemedialIds.includes(p.id),
    );
  }, [visiblePuzzles, selectedMotif, currentMotifRemedialIds]);

  // Build / refresh an 80% Easy + 20% Hard (Band Above) session whenever filters/level/size change
  const startFreshSession = useCallback(
    (overrideHistory?: TacticsGlobalProgress["puzzleHistory"], overrideHiddenIds?: string[]) => {
      const built = buildTacticsSession({
        puzzles: perspectivePuzzles,
        motif: selectedMotif,
        activeLevel: selectedLevel,
        perspective,
        puzzleHistory: overrideHistory ?? progress.puzzleHistory ?? {},
        hiddenPuzzleIds: overrideHiddenIds ?? progress.hiddenPuzzleIds ?? [],
        sessionSize,
        easyRatio: 0.8,
      });
      setActiveSession(built);
      setSessionIdx(0);
      setSessionResults({});
      setSessionComplete(false);
    },
    [
      perspectivePuzzles,
      selectedMotif,
      selectedLevel,
      perspective,
      progress.puzzleHistory,
      progress.hiddenPuzzleIds,
      sessionSize,
    ],
  );

  // Automatically initialize a fresh 80/20 session whenever motif, level, opening, or puzzle pool loads
  useEffect(() => {
    if (isProgressHydrated && trainingMode === "session" && !isRemedialFilterActive) {
      startFreshSession();
    }
    // Intentionally excludes progress.puzzleHistory & progress.hiddenPuzzleIds so solving/hiding mid-session doesn't wipe progress!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isProgressHydrated,
    perspectivePuzzles,
    selectedMotif,
    selectedLevel,
    perspective,
    sessionSize,
    trainingMode,
    isRemedialFilterActive,
  ]);

  // Determine the currently active puzzle item + session phase
  const currentSessionItem =
    trainingMode === "session" && !isRemedialFilterActive && activeSession
      ? activeSession.items[sessionIdx] ?? null
      : null;

  const browseList = useMemo(() => {
    if (isRemedialFilterActive && missedPuzzlesInMotif.length > 0) {
      return missedPuzzlesInMotif;
    }
    return baseMotifPuzzles;
  }, [baseMotifPuzzles, isRemedialFilterActive, missedPuzzlesInMotif]);

  const currentPuzzle = useMemo<TacticsPuzzleItem | null>(() => {
    if (trainingMode === "session" && !isRemedialFilterActive) {
      if (sessionComplete) return null;
      return currentSessionItem?.puzzle ?? null;
    }
    if (browseList.length > 0) {
      return browseList[activePuzzleIndex % browseList.length];
    }
    return null;
  }, [trainingMode, isRemedialFilterActive, sessionComplete, currentSessionItem, browseList, activePuzzleIndex]);

  // Sibling stages (L1/L2/L3 or L4/L5/L6) for comparing the exact same base tactic across simplification levels!
  const siblingStages = useMemo(() => {
    if (!currentPuzzle?.basePuzzleId) return [];
    return visiblePuzzles
      .filter((p) => p.basePuzzleId === currentPuzzle.basePuzzleId)
      .sort((a, b) => a.tierLevel - b.tierLevel);
  }, [visiblePuzzles, currentPuzzle]);

  const tierSummary: GlobalTierProgressSummary = useMemo(() => {
    return evaluateGlobalTierProgress(progress, visiblePuzzles);
  }, [progress, visiblePuzzles]);

  // Board execution state
  const chessRef = useRef(new Chess());
  const [currentFen, setCurrentFen] = useState(
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  );
  const [stepIndex, setStepIndex] = useState(0);
  const [status, setStatus] = useState<"idle" | "correct" | "completed" | "wrong">("idle");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [showHint, setShowHint] = useState(false);
  const [lastMoveHighlight, setLastMoveHighlight] = useState<{ from: string; to: string } | null>(
    null,
  );

  const currentMotifData = progress.motifProgress[selectedMotif];
  const isInRemedialQueue =
    currentPuzzle && currentMotifData?.remedialQueue?.includes(currentPuzzle.id) ? true : false;

  useEffect(() => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    setIsPlayingSolution(false);

    if (currentPuzzle) {
      try {
        chessRef.current = new Chess(currentPuzzle.fen);
      } catch {
        chessRef.current = new Chess();
      }
      setCurrentFen(currentPuzzle.fen);
    }
    setStepIndex(0);
    setStatus("idle");
    setFeedback(null);
    setShowHint(false);
    setLastMoveHighlight(null);
  }, [currentPuzzle]);

  const handleResetPuzzle = useCallback(() => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    setIsPlayingSolution(false);

    if (currentPuzzle) {
      try {
        chessRef.current = new Chess(currentPuzzle.fen);
      } catch {
        chessRef.current = new Chess();
      }
      setCurrentFen(currentPuzzle.fen);
    }
    setStepIndex(0);
    setStatus("idle");
    setFeedback(null);
    setShowHint(false);
    setLastMoveHighlight(null);
  }, [currentPuzzle]);

  const handleNextPuzzle = useCallback(() => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    setIsPlayingSolution(false);

    if (trainingMode === "session" && !isRemedialFilterActive && activeSession) {
      if (sessionIdx + 1 >= activeSession.items.length) {
        setSessionComplete(true);
        playCelebrationSound();
      } else {
        setSessionIdx((prev) => prev + 1);
      }
    } else {
      setActivePuzzleIndex((prev) => prev + 1);
    }
  }, [trainingMode, isRemedialFilterActive, activeSession, sessionIdx]);

  const handlePrevPuzzle = useCallback(() => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    setIsPlayingSolution(false);

    if (trainingMode === "session" && !isRemedialFilterActive) {
      setSessionIdx((prev) => Math.max(0, prev - 1));
    } else {
      setActivePuzzleIndex((prev) => Math.max(0, prev - 1));
    }
  }, [trainingMode, isRemedialFilterActive]);

  const handleHideCurrentPuzzle = useCallback(async () => {
    if (!currentPuzzle) return;
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    setIsPlayingSolution(false);

    const hiddenId = currentPuzzle.id;
    const updated = await hideTacticsPuzzle(hiddenId);
    setProgress(updated);

    if (trainingMode === "session" && !isRemedialFilterActive && activeSession) {
      const removedIdx = activeSession.items.findIndex((it) => it.puzzle.id === hiddenId);
      const remainingItems = activeSession.items
        .filter((it) => it.puzzle.id !== hiddenId)
        .map((it, idx, arr) => ({
          ...it,
          indexInSession: idx,
          totalInSession: arr.length,
        }));

      setActiveSession({
        ...activeSession,
        items: remainingItems,
        easyCount: remainingItems.filter((it) => it.phase === "easy").length,
        hardCount: remainingItems.filter((it) => it.phase === "hard").length,
      });

      if (removedIdx >= 0) {
        setSessionResults((prev) => {
          const next: Record<number, "solved" | "failed"> = {};
          for (const [k, v] of Object.entries(prev)) {
            const idx = Number(k);
            if (idx < removedIdx) next[idx] = v;
            else if (idx > removedIdx) next[idx - 1] = v;
          }
          return next;
        });
      }

      if (remainingItems.length === 0 || sessionIdx >= remainingItems.length) {
        setSessionComplete(true);
      }
    }

    toast.info("Puzzle Hidden Permanently", {
      description: "Removed from your training pool so it will never appear again.",
    });
  }, [currentPuzzle, trainingMode, isRemedialFilterActive, activeSession, sessionIdx]);

  const handleShowSolution = useCallback(() => {
    if (!currentPuzzle || isPlayingSolution) return;
    setIsPlayingSolution(true);

    const playChess = new Chess(currentPuzzle.fen);
    setCurrentFen(playChess.fen());

    let i = 0;
    const interval = setInterval(() => {
      if (i >= currentPuzzle.solutionPv.length) {
        clearInterval(interval);
        setIsPlayingSolution(false);
        return;
      }
      const moveSan = currentPuzzle.solutionPv[i];
      try {
        const res = playChess.move(moveSan);
        if (res) {
          setCurrentFen(playChess.fen());
          setLastMoveHighlight({ from: res.from, to: res.to });
        }
      } catch {
        // ignore
      }
      i++;
    }, 700);
  }, [currentPuzzle, isPlayingSolution]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === " " || e.key === "Enter") {
        if (status === "completed" || status === "wrong") {
          e.preventDefault();
          handleNextPuzzle();
        }
      } else if (e.key === "r" || e.key === "R") {
        handleResetPuzzle();
      } else if (e.key === "h" || e.key === "H") {
        setShowHint((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [status, handleNextPuzzle, handleResetPuzzle]);

  const handleSyncSingleMotif = async (targetMotif: TacticalMotif = selectedMotif) => {
    setIsSyncing(true);
    setIsSyncModalOpen(true);
    setSelectedMotif(targetMotif);

    try {
      const { newPuzzles, progress: finalProgress } = await syncMotifTacticsBatch(
        targetMotif,
        selectedVariation ? ({ id: selectedVariation.id, name: selectedVariation.name, color: perspective } as any) : null,
        perspective,
        allPuzzles,
        (prog) => setSyncProgress({ ...prog }),
        50,
        selectedSystem?.name,
        selectedVariation?.name,
      );

      if (newPuzzles.length > 0) {
        await saveTacticsPuzzles(newPuzzles);
        setAllPuzzles((prev) => {
          const map = new Map<string, TacticsPuzzleItem>();
          for (const item of prev) map.set(item.id, item);
          for (const item of newPuzzles) map.set(item.id, item);
          return Array.from(map.values());
        });
        toast.success(`${targetMotif} Verified Library Updated!`, {
          description: `Loaded ${newPuzzles.length} authentic Stockfish-verified puzzles.`,
        });
      } else {
        toast.info("Verified Library Up to Date", {
          description: finalProgress.statusMessage,
        });
      }

      setSyncProgress(finalProgress);
      const updatedProg = { ...progress, lastSyncTimestamp: new Date().toISOString() };
      await saveTacticsProgress(updatedProg);
      setProgress(updatedProg);
    } catch {
      toast.error("Sync Encountered an Issue");
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSyncAllMotifs = async () => {
    setIsSyncing(true);
    setIsSyncModalOpen(true);

    try {
      let currentPool = [...allPuzzles];
      let totalNew = 0;

      for (const motif of TACTICAL_MOTIFS) {
        setSelectedMotif(motif);
        const { newPuzzles, progress: finalProgress } = await syncMotifTacticsBatch(
          motif,
          selectedVariation ? ({ id: selectedVariation.id, name: selectedVariation.name, color: perspective } as any) : null,
          perspective,
          currentPool,
          (prog) => setSyncProgress({ ...prog }),
          50,
          selectedSystem?.name,
          selectedVariation?.name,
        );

        if (newPuzzles.length > 0) {
          await saveTacticsPuzzles(newPuzzles);
          const map = new Map<string, TacticsPuzzleItem>();
          for (const item of currentPool) map.set(item.id, item);
          for (const item of newPuzzles) map.set(item.id, item);
          currentPool = Array.from(map.values());
          setAllPuzzles(currentPool);
          totalNew += newPuzzles.length;
        }
        setSyncProgress(finalProgress);
      }

      toast.success(`All ${TACTICAL_MOTIFS.length} Motifs Synced!`, {
        description: `Synchronized ${totalNew} Stockfish-verified opening puzzles.`,
      });
    } catch {
      toast.error("Batch Sync Encountered an Issue");
    } finally {
      setIsSyncing(false);
    }
  };

  const handleUnlockNextTier = async () => {
    if (!tierSummary.canUnlockNextTier) return;
    const updated = unlockNextGlobalTier(progress, tierSummary);
    await saveTacticsProgress(updated);
    setProgress(updated);
    setSelectedLevel(updated.activeGlobalTier);
    playCelebrationSound();
    toast.success(`🎉 Level ${updated.activeGlobalTier} Unlocked!`, {
      description: `Welcome to ${TACTICAL_TIERS[updated.activeGlobalTier].name}.`,
    });
  };

  const onMove = (from: string, to: string) => {
    if (!currentPuzzle || status === "completed" || isPlayingSolution) return false;

    const chess = chessRef.current;
    const expectedMoveSan = currentPuzzle.solutionPv[stepIndex];
    const expectedMoveLan = currentPuzzle.solutionLanPv[stepIndex];

    try {
      const legalMoves = chess.moves({ verbose: true });
      // Support promotions matching expected UCI/SAN promotion piece if present
      const expectedPromo = expectedMoveLan && expectedMoveLan.length > 4 ? expectedMoveLan[4] : "q";
      const moveCandidate =
        legalMoves.find((m) => m.from === from && m.to === to && (!m.promotion || m.promotion === expectedPromo)) ||
        legalMoves.find((m) => m.from === from && m.to === to);
      if (!moveCandidate) return false;

      const isMatch =
        moveCandidate.san === expectedMoveSan ||
        `${moveCandidate.from}${moveCandidate.to}${moveCandidate.promotion || ""}` === expectedMoveLan ||
        `${moveCandidate.from}${moveCandidate.to}` === expectedMoveLan ||
        moveCandidate.san.replace("+", "").replace("#", "") ===
          expectedMoveSan?.replace("+", "").replace("#", "");

      if (isMatch) {
        const moveRes = chess.move({ from, to, promotion: moveCandidate.promotion || "q" });
        if (!moveRes) return false;

        if (moveCandidate.captured) playCaptureSound();
        else playMoveSound();

        setCurrentFen(chess.fen());
        setLastMoveHighlight({ from, to });
        const nextStep = stepIndex + 1;

        if (nextStep < currentPuzzle.solutionPv.length) {
          setStatus("correct");
          setFeedback("Sharp move! Opponent is replying...");

          setTimeout(() => {
            try {
              const oppSan = currentPuzzle.solutionPv[nextStep];
              const oppMove = chess.move(oppSan);
              if (oppMove) {
                if (oppMove.captured) playCaptureSound();
                else if (oppMove.san.includes("+")) playCheckSound();
                else playMoveSound();

                setCurrentFen(chess.fen());
                setLastMoveHighlight({ from: oppMove.from, to: oppMove.to });
                setStepIndex(nextStep + 1);

                if (nextStep + 1 >= currentPuzzle.solutionPv.length) {
                  handlePuzzleSuccess();
                } else {
                  setFeedback("Find the tactical follow-up!");
                }
              } else {
                handlePuzzleSuccess();
              }
            } catch {
              handlePuzzleSuccess();
            }
          }, 400);
        } else {
          handlePuzzleSuccess();
        }

        return true;
      } else {
        playErrorSound();
        setStatus("wrong");
        setFeedback("Incorrect move. The tactical sequence was broken.");
        if (trainingMode === "session" && !isRemedialFilterActive) {
          setSessionResults((prev) => ({ ...prev, [sessionIdx]: prev[sessionIdx] ?? "failed" }));
        }
        recordTacticsAttempt(
          currentPuzzle.primaryMotif,
          currentPuzzle.id,
          false,
          currentPuzzle.tierLevel,
          currentPuzzle.basePuzzleId,
        ).then((updated) => {
          setProgress(updated);
        });
        toast.error("Streak Reset to 0", {
          description: "Puzzle logged as missed and queued for remedial review.",
        });
        return false;
      }
    } catch {
      return false;
    }
  };

  const handlePuzzleSuccess = () => {
    if (!currentPuzzle) return;
    setStatus("completed");
    setFeedback("Tactical combination solved flawlessly!");
    playSuccessSound();

    if (trainingMode === "session" && !isRemedialFilterActive) {
      setSessionResults((prev) => ({ ...prev, [sessionIdx]: prev[sessionIdx] ?? "solved" }));
    }

    if (isInRemedialQueue) {
      clearRemedialItem(currentPuzzle.primaryMotif, currentPuzzle.id).then((updated) => {
        setProgress(updated);
        const remainingMissed = updated.motifProgress[selectedMotif]?.remedialQueue?.length || 0;
        if (remainingMissed === 0) {
          playCelebrationSound();
          toast.success("🎉 All Missed Tactics Cleared!");
          setIsRemedialFilterActive(false);
        }
      });
    } else {
      recordTacticsAttempt(
        currentPuzzle.primaryMotif,
        currentPuzzle.id,
        true,
        currentPuzzle.tierLevel,
        currentPuzzle.basePuzzleId,
      ).then((updated) => {
        setProgress(updated);
        const m = updated.motifProgress[currentPuzzle.primaryMotif];
        if (m && m.currentStreak === 20) {
          playCelebrationSound();
          toast.success("🏆 20-in-a-Row Streak Completed!");
        }
      });
    }

    if (autoAdvance) {
      if (autoAdvanceTimerRef.current) clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = setTimeout(() => {
        handleNextPuzzle();
      }, 1500);
    }
  };

  // Session accuracy telemetry for summary card
  const sessionSummary = useMemo(() => {
    if (!activeSession) return null;
    let easySolved = 0, easyTotal = 0, hardSolved = 0, hardTotal = 0;
    activeSession.items.forEach((item, idx) => {
      const r = sessionResults[idx];
      if (item.phase === "easy") {
        easyTotal++;
        if (r === "solved") easySolved++;
      } else {
        hardTotal++;
        if (r === "solved") hardSolved++;
      }
    });
    return { easySolved, easyTotal, hardSolved, hardTotal };
  }, [activeSession, sessionResults]);

  const totalSolvedAcrossAll = useMemo(() => {
    return Object.values(progress.puzzleHistory || {}).filter((r) => r.lastResult === "solved").length;
  }, [progress.puzzleHistory]);

  return (
    <div className="mx-auto max-w-6xl pb-12 space-y-6">
      <PageHeader
        eyebrow="Middlegame Component #1 · Stockfish-Verified Pattern Engine"
        title="Progressive Tactics Laboratory"
        description="100% authentic opening puzzles across 9 core motifs with 3-stage progressive simplification (L1 Isolated → L2 Setup → L3 Full Game) and 80/20 Easy-to-Hard sessions."
        right={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="default"
              size="sm"
              onClick={() => handleSyncSingleMotif(selectedMotif)}
              disabled={isSyncing}
              className="shadow-sm font-semibold bg-primary text-primary-foreground hover:bg-primary/90"
            >
              <Zap className={cn("h-4 w-4 mr-1.5", isSyncing && "animate-spin")} />
              {isSyncing
                ? "Syncing..."
                : `Sync "${selectedMotif}" (${puzzleCountsByMotif[selectedMotif] || 0})`}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleSyncAllMotifs}
              disabled={isSyncing}
              className="shadow-sm font-semibold border-primary/40 hover:bg-primary/10"
            >
              <RefreshCw className={cn("h-4 w-4 mr-1.5", isSyncing && "animate-spin")} />
              Sync All {TACTICAL_MOTIFS.length} Motifs
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleClearDatabase}
              disabled={isSyncing}
              className="shadow-sm font-semibold border-destructive/40 text-destructive hover:bg-destructive/10"
              title="Reset solved puzzle history and stored tactics"
            >
              <Trash2 className="h-4 w-4 mr-1.5" />
              Reset History
            </Button>
          </div>
        }
      />

      {/* Opening Repertoire & Perspective Control Bar */}
      <div className="rounded-2xl border border-border bg-card p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-primary shrink-0" />
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Opening:
            </span>
            <select
              value={selectedSystemId}
              onChange={(e) => handleSelectSystem(e.target.value)}
              className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium focus:ring-1 focus:ring-primary shadow-sm"
            >
              <option value="all">All Repertoires</option>
              {repertoireSystems.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.color === "black" ? "🛡️" : "👑"} {s.name} ({s.color.toUpperCase()})
                </option>
              ))}
            </select>
          </div>

          {selectedSystem && (
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Variation:
              </span>
              <select
                value={selectedVariationId}
                onChange={(e) => handleSelectVariation(e.target.value)}
                className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium focus:ring-1 focus:ring-primary shadow-sm"
              >
                <option value="all">All {selectedSystem.name} Variations</option>
                {availableVariations.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex items-center gap-1 rounded-xl border border-border bg-muted/40 p-1">
            <button
              type="button"
              onClick={() => handlePerspectiveToggle("white")}
              className={cn(
                "rounded-lg px-3 py-1 text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer",
                perspective === "white"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>♙</span> White
            </button>
            <button
              type="button"
              onClick={() => handlePerspectiveToggle("black")}
              className={cn(
                "rounded-lg px-3 py-1 text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer",
                perspective === "black"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>♟</span> Black
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-muted-foreground">
          {curatedPackLoadedSlug && (
            <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-500 px-2.5 py-0.5 font-semibold flex items-center gap-1">
              <Sparkles className="h-3 w-3" /> Stockfish-19 Verified Pack
            </span>
          )}
          <span className="rounded-full bg-primary/10 text-primary px-2.5 py-0.5 font-bold">
            {isLoadingPack ? "Loading pack..." : `${visiblePuzzles.length} Verified Puzzles`}
          </span>
          <span className="rounded-full bg-secondary px-2.5 py-0.5 text-foreground font-semibold">
            {totalSolvedAcrossAll} Mastered
          </span>
        </div>
      </div>

      {/* 3-Band × 9-Level Selector + 80/20 Session Configuration */}
      <div className="rounded-2xl border border-border bg-card p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <span className="font-mono text-xs uppercase tracking-wider text-primary font-semibold block">
              3-Band Progressive Pattern Scaffolding · {selectedMotif}
            </span>
            <h2 className="font-display text-xl font-bold text-foreground flex items-center gap-2 mt-0.5">
              <Trophy className="h-5 w-5 text-primary" />
              Level {selectedLevel}: {TACTICAL_TIERS[selectedLevel].name}
              <span className="text-xs font-mono font-normal text-muted-foreground">
                ({TACTICAL_TIERS[selectedLevel].description})
              </span>
            </h2>
          </div>

          {/* Mode Toggle (80/20 Session vs Free Browse) + Session Size */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-xl border border-border bg-muted/40 p-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setTrainingMode("session");
                  setIsRemedialFilterActive(false);
                }}
                className={cn(
                  "rounded-lg px-3 py-1 font-semibold transition-all cursor-pointer",
                  trainingMode === "session"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                80/20 Guided Session
              </button>
              <button
                type="button"
                onClick={() => {
                  setTrainingMode("browse");
                  setActivePuzzleIndex(0);
                }}
                className={cn(
                  "rounded-lg px-3 py-1 font-semibold transition-all cursor-pointer",
                  trainingMode === "browse"
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Free Browse
              </button>
            </div>

            {trainingMode === "session" && (
              <div className="flex items-center gap-1 rounded-xl border border-border bg-muted/40 p-1 text-xs font-mono">
                {([10, 20, 25] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => setSessionSize(sz)}
                    className={cn(
                      "rounded-lg px-2 py-1 font-semibold transition-all cursor-pointer",
                      sessionSize === sz
                        ? "bg-card text-primary shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    title={`${Math.round(sz * 0.8)} Easy + ${sz - Math.round(sz * 0.8)} Hard`}
                  >
                    {sz}
                  </button>
                ))}
              </div>
            )}

            {tierSummary.canUnlockNextTier && (
              <Button
                variant="default"
                size="sm"
                onClick={handleUnlockNextTier}
                className="bg-emerald-600 hover:bg-emerald-700 shadow-md font-semibold text-white"
              >
                Unlock Level {progress.activeGlobalTier + 1}
              </Button>
            )}
          </div>
        </div>

        {/* 3 Band Cards with Levels 1-3, 4-6, 7-9 */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {BAND_GROUPS.map((group) => {
            const isActiveBand = getBandForLevel(selectedLevel) === group.band;
            return (
              <div
                key={group.band}
                className={cn(
                  "rounded-xl border p-3 space-y-2 transition-all",
                  isActiveBand
                    ? "border-primary/50 bg-primary/5"
                    : "border-border bg-secondary/20",
                )}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-foreground">{group.title}</span>
                    {trainingMode === "session" &&
                      getBandForLevel(selectedLevel) + 1 === group.band && (
                        <span className="rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-mono font-bold text-amber-500">
                          ⚡ 20% Hard Source
                        </span>
                      )}
                  </div>
                  <span className="text-[10px] font-mono text-muted-foreground">{group.subtitle}</span>
                </div>

                <div className="grid grid-cols-3 gap-1.5">
                  {group.levels.map((lvl) => {
                    const st = levelStatsForMotif[lvl];
                    const isSelected = selectedLevel === lvl;
                    const stageShort = lvl % 3 === 1 ? "Isolated" : lvl % 3 === 2 ? "Setup" : "Full";
                    return (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => {
                          setSelectedLevel(lvl);
                          setActivePuzzleIndex(0);
                          setIsRemedialFilterActive(false);
                        }}
                        className={cn(
                          "rounded-lg border px-2 py-1.5 text-center transition-all cursor-pointer",
                          isSelected
                            ? "border-primary bg-primary text-primary-foreground shadow-sm"
                            : st.total > 0
                              ? "border-border bg-card hover:border-primary/40 text-foreground"
                              : "border-border/50 bg-muted/20 text-muted-foreground opacity-60",
                        )}
                      >
                        <div className="text-xs font-bold font-mono">L{lvl}</div>
                        <div className="text-[9px] opacity-85 truncate">{stageShort}</div>
                        <div className="text-[10px] font-mono mt-0.5 font-semibold">
                          {st.solved}/{st.total}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <TrainingLayout
        board={
          <div className="space-y-3">
            {/* 80/20 Session Split Progress Bar */}
            {trainingMode === "session" && !isRemedialFilterActive && activeSession && activeSession.items.length > 0 && (
              <div className="rounded-xl border border-border bg-card p-3 shadow-sm space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">
                      80/20 Session · Puzzle {Math.min(sessionIdx + 1, activeSession.items.length)} of{" "}
                      {activeSession.items.length}
                    </span>
                    {currentSessionItem && (
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                          currentSessionItem.phase === "easy"
                            ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-500"
                            : "bg-amber-500/15 border-amber-500/40 text-amber-500",
                        )}
                      >
                        {currentSessionItem.phase === "easy"
                          ? `Pattern Flow · L${selectedLevel} (${activeSession.easyCount} Easy)`
                          : `⚡ Hard Stretch · ${activeSession.hardBandLabel} (${activeSession.hardCount} Hard)`}
                      </span>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px] font-mono text-muted-foreground hover:text-foreground"
                    onClick={() => startFreshSession()}
                  >
                    <RefreshCw className="h-3 w-3 mr-1" /> New Session
                  </Button>
                </div>

                {/* Per-Puzzle Visual Step Pills (First 80% Easy, Last 20% Hard) */}
                <div className="flex items-center gap-1">
                  {activeSession.items.map((item, idx) => {
                    const res = sessionResults[idx];
                    const isCurrent = idx === sessionIdx && !sessionComplete;
                    return (
                      <button
                        key={item.puzzle.id}
                        type="button"
                        onClick={() => {
                          setSessionComplete(false);
                          setSessionIdx(idx);
                        }}
                        title={`#${idx + 1} (${item.phase === "easy" ? `Easy L${item.puzzle.tierLevel}` : `Hard Stretch L${item.puzzle.tierLevel}`})`}
                        className={cn(
                          "h-2.5 flex-1 rounded-full transition-all cursor-pointer",
                          res === "solved"
                            ? "bg-emerald-500"
                            : res === "failed"
                              ? "bg-destructive"
                              : isCurrent
                                ? item.phase === "hard"
                                  ? "bg-amber-500 ring-2 ring-amber-400/50"
                                  : "bg-primary ring-2 ring-primary/40"
                                : item.phase === "hard"
                                  ? "bg-amber-500/30"
                                  : "bg-muted",
                        )}
                      />
                    );
                  })}
                </div>
              </div>
            )}

            {/* Session Complete Summary Card */}
            {trainingMode === "session" && sessionComplete && sessionSummary ? (
              <div className="rounded-2xl border border-emerald-500/40 bg-card p-8 text-center space-y-5 shadow-md animate-in fade-in">
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-500">
                  <Trophy className="h-7 w-7" />
                </div>
                <div className="space-y-1">
                  <h3 className="font-display text-2xl font-bold text-foreground">
                    80/20 Training Session Complete!
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Every solved puzzle has been recorded in your permanent ledger and won&apos;t be repeated.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3 max-w-md mx-auto">
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3">
                    <span className="text-[10px] font-mono uppercase text-emerald-500 font-bold block">
                      80% Pattern Flow (L{selectedLevel})
                    </span>
                    <span className="font-mono text-2xl font-bold text-foreground">
                      {sessionSummary.easySolved} / {sessionSummary.easyTotal}
                    </span>
                  </div>
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
                    <span className="text-[10px] font-mono uppercase text-amber-500 font-bold block">
                      20% Hard Stretch ({activeSession?.hardBandLabel})
                    </span>
                    <span className="font-mono text-2xl font-bold text-foreground">
                      {sessionSummary.hardSolved} / {sessionSummary.hardTotal}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                  <Button
                    variant="default"
                    onClick={() => startFreshSession()}
                    className="font-semibold shadow-md"
                  >
                    <Play className="h-4 w-4 mr-1.5" /> Start Next Fresh 80/20 Session
                  </Button>
                  {selectedLevel < 9 && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        setSelectedLevel((selectedLevel + 1) as TacticalTierLevel);
                        setSessionComplete(false);
                      }}
                    >
                      Advance to Level {selectedLevel + 1} <ChevronRight className="h-4 w-4 ml-1" />
                    </Button>
                  )}
                </div>
              </div>
            ) : currentPuzzle ? (
              <>
                {/* Navigation & Sound Controls */}
                <div className="flex items-center justify-between gap-2 px-1 text-xs">
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handlePrevPuzzle}
                      disabled={trainingMode === "session" && !isRemedialFilterActive ? sessionIdx === 0 : activePuzzleIndex === 0}
                      className="h-7 px-2 text-xs"
                    >
                      <ChevronLeft className="h-3.5 w-3.5 mr-0.5" /> Prev
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleNextPuzzle}
                      className="h-7 px-2 text-xs"
                    >
                      Next <ChevronRight className="h-3.5 w-3.5 ml-0.5" />
                    </Button>
                    {trainingMode === "browse" && (
                      <span className="font-mono text-muted-foreground ml-1">
                        Puzzle {(activePuzzleIndex % Math.max(1, browseList.length)) + 1} of {browseList.length}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {missedPuzzlesInMotif.length > 0 && (
                      <Button
                        variant={isRemedialFilterActive ? "destructive" : "outline"}
                        size="sm"
                        onClick={() => {
                          setIsRemedialFilterActive((prev) => !prev);
                          setActivePuzzleIndex(0);
                        }}
                        className="h-7 text-xs font-semibold"
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />
                        {isRemedialFilterActive
                          ? `Exit Drill (${missedPuzzlesInMotif.length})`
                          : `Retry Missed (${missedPuzzlesInMotif.length})`}
                      </Button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        const next = toggleSound();
                        setSoundEnabledState(next);
                        if (next) playSuccessSound();
                      }}
                      className={cn(
                        "rounded-md border p-1 text-[11px] font-mono transition-colors cursor-pointer",
                        soundEnabled
                          ? "border-primary/40 bg-primary/10 text-primary"
                          : "border-border text-muted-foreground",
                      )}
                      title="Toggle sound effects"
                    >
                      {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5 opacity-60" />}
                    </button>

                    <button
                      type="button"
                      onClick={() => setAutoAdvance((v) => !v)}
                      className={cn(
                        "rounded-md border px-2 py-1 text-[11px] font-mono transition-colors flex items-center gap-1 cursor-pointer",
                        autoAdvance
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-semibold"
                          : "border-border text-muted-foreground",
                      )}
                    >
                      <span>Auto</span>
                      <span className="font-bold">{autoAdvance ? "ON" : "OFF"}</span>
                    </button>
                  </div>
                </div>

                {/* Authenticity, Scaffolding Stage & Opening Origin Banner */}
                <div className="rounded-xl border border-border bg-card p-3 shadow-sm space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-primary/15 border border-primary/30 px-2.5 py-0.5 text-xs font-bold text-primary">
                        {currentPuzzle.primaryMotif}
                      </span>

                      {currentPuzzle.scaffoldStage && STAGE_BADGES[currentPuzzle.scaffoldStage] && (
                        <span
                          className={cn(
                            "rounded-full border px-2.5 py-0.5 text-[11px] font-mono font-semibold",
                            STAGE_BADGES[currentPuzzle.scaffoldStage].tone,
                          )}
                        >
                          {STAGE_BADGES[currentPuzzle.scaffoldStage].label}
                          {currentPuzzle.prunedPieceCount ? ` (−${currentPuzzle.prunedPieceCount} pcs)` : ""}
                        </span>
                      )}

                      <span className="text-xs font-mono font-semibold text-foreground">
                        {currentPuzzle.initialTurn === "black" ? "♟ Black to Move" : "♙ White to Move"} ·{" "}
                        {Math.ceil(currentPuzzle.solutionPv.length / 2)}-move tactic
                      </span>
                    </div>

                    <div className="flex items-center gap-2 font-mono text-xs">
                      <Flame className="h-4 w-4 text-amber-500 shrink-0" />
                      <span className="font-semibold text-foreground">
                        Streak: {currentMotifData?.currentStreak || 0} / 20
                      </span>
                    </div>
                  </div>

                  {/* Verified Source & Stage Comparison Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-border/60 text-[11px] font-mono text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>
                        Origin:{" "}
                        <strong className="text-foreground">
                          {(currentPuzzle.openingTags?.[0] || currentPuzzle.openingName || "Verified Game").replace(/_/g, " ")}
                        </strong>
                      </span>
                      <span>·</span>
                      <span>Elo {currentPuzzle.rating}</span>
                      {currentPuzzle.popularity != null && (
                        <>
                          <span>·</span>
                          <span className="text-emerald-500 font-semibold">
                            ★ {currentPuzzle.popularity}% Popularity
                          </span>
                        </>
                      )}
                      {currentPuzzle.gameUrl && (
                        <a
                          href={currentPuzzle.gameUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-0.5 text-primary hover:underline"
                        >
                          Game <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>

                    {/* Progressive Stage Inspector: jump between L1 / L2 / L3 of the exact same puzzle */}
                    {siblingStages.length > 1 && (trainingMode === "browse" || status === "completed") && (
                      <div className="flex items-center gap-1">
                        <Layers className="h-3 w-3 text-primary" />
                        <span>Same Pattern:</span>
                        {siblingStages.map((sib) => (
                          <button
                            key={sib.id}
                            type="button"
                            onClick={() => {
                              setTrainingMode("browse");
                              setSelectedLevel(sib.tierLevel);
                              const list = visiblePuzzles
                                .filter((p) => p.primaryMotif === selectedMotif && p.tierLevel === sib.tierLevel)
                                .sort((a, b) => a.rating - b.rating);
                              const idx = list.findIndex((p) => p.id === sib.id);
                              setActivePuzzleIndex(idx >= 0 ? idx : 0);
                            }}
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[10px] font-bold border transition-colors cursor-pointer",
                              sib.id === currentPuzzle.id
                                ? "bg-primary text-primary-foreground border-primary"
                                : "bg-secondary text-foreground border-border hover:border-primary/50",
                            )}
                          >
                            L{sib.tierLevel}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Chessboard */}
                <div className="relative">
                  <ChessBoard
                    fen={currentFen}
                    orientation={perspective}
                    onMove={onMove}
                    lastMoveHighlight={lastMoveHighlight}
                  />

                  <div className="absolute right-3 top-3 flex items-center gap-1.5 z-10">
                    <Button variant="secondary" size="sm" onClick={handleResetPuzzle} title="Retry position">
                      <RotateCcw className="h-3.5 w-3.5 mr-1" /> Retry
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setShowHint((h) => !h)}
                      title="Show tactical hint"
                    >
                      <Lightbulb className="h-3.5 w-3.5 mr-1" /> {showHint ? "Hide Hint" : "Hint"}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleHideCurrentPuzzle}
                      title="Permanently hide this puzzle from future sessions"
                      className="text-muted-foreground hover:text-destructive hover:border-destructive/50"
                    >
                      <EyeOff className="h-3.5 w-3.5 mr-1" /> Hide
                    </Button>
                    <Button variant="default" size="sm" onClick={handleNextPuzzle} title="Next tactic">
                      Next <ChevronRight className="h-3.5 w-3.5 ml-1" />
                    </Button>
                  </div>
                </div>

                {/* Feedback Banner */}
                {status !== "idle" && (
                  <div
                    className={cn(
                      "rounded-xl border p-4 animate-in fade-in space-y-3",
                      status === "completed" || status === "correct"
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : "border-destructive/40 bg-destructive/10 text-destructive",
                    )}
                  >
                    <div className="flex items-start gap-2.5">
                      {status === "completed" || status === "correct" ? (
                        <CheckCircle2 className="h-5 w-5 shrink-0 mt-0.5" />
                      ) : (
                        <XCircle className="h-5 w-5 shrink-0 mt-0.5" />
                      )}
                      <div className="flex-1">
                        <p className="font-semibold text-sm">{feedback}</p>
                        {status === "completed" && (
                          <p className="mt-1 text-xs text-foreground/80 leading-relaxed font-mono">
                            {currentPuzzle.explanation}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-current/15">
                      {status === "completed" ? (
                        <div className="flex items-center justify-between w-full">
                          <Button
                            variant="default"
                            size="sm"
                            onClick={handleNextPuzzle}
                            className="shadow font-semibold bg-emerald-600 hover:bg-emerald-700 text-white"
                          >
                            Next Tactic <ChevronRight className="h-4 w-4 ml-1.5" />
                          </Button>
                          {autoAdvance && (
                            <span className="text-[11px] text-muted-foreground animate-pulse font-mono">
                              Advancing in 1.5s... (Space to skip)
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2 w-full">
                          <Button variant="secondary" size="sm" onClick={handleResetPuzzle} className="text-xs">
                            <RotateCcw className="h-3.5 w-3.5 mr-1" /> Retry Tactic
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={handleShowSolution}
                            disabled={isPlayingSolution}
                            className="text-xs"
                          >
                            <Eye className="h-3.5 w-3.5 mr-1" />
                            {isPlayingSolution ? "Playing..." : "Show Solution"}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={handleHideCurrentPuzzle}
                            className="text-xs text-muted-foreground hover:text-destructive hover:border-destructive/50"
                            title="Permanently hide this puzzle"
                          >
                            <EyeOff className="h-3.5 w-3.5 mr-1" /> Hide Puzzle
                          </Button>
                          <Button variant="default" size="sm" onClick={handleNextPuzzle} className="text-xs ml-auto">
                            Next Tactic <ChevronRight className="h-3.5 w-3.5 ml-1" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {showHint && (
                  <div className="rounded-xl border border-primary/30 bg-primary/5 p-3.5 text-xs leading-relaxed text-muted-foreground animate-in fade-in space-y-1.5">
                    <div className="flex items-center gap-1.5 font-bold text-foreground">
                      <Lightbulb className="h-3.5 w-3.5 text-amber-500" /> Tactical Coach Hint:
                    </div>
                    <p>
                      Look for the <strong>{currentPuzzle.primaryMotif}</strong>. Check forcing captures,
                      checks, and vulnerable targets.
                    </p>
                    <p className="font-mono text-[11px] text-primary">
                      Clue: Move the piece on{" "}
                      <strong>{currentPuzzle.solutionLanPv[stepIndex]?.slice(0, 2) || currentPuzzle.solutionPv[stepIndex]?.slice(0, 2)}</strong>.
                    </p>
                  </div>
                )}
              </>
            ) : (
              /* Empty / All Mastered State */
              <div className="rounded-2xl border border-border bg-card p-8 text-center space-y-4 shadow-sm">
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 border border-primary/20 text-primary">
                  <Target className="h-7 w-7" />
                </div>
                <div className="max-w-md mx-auto space-y-1.5">
                  <h3 className="font-display text-lg font-bold text-foreground">
                    {levelStatsForMotif[selectedLevel].total > 0 &&
                    levelStatsForMotif[selectedLevel].solved >= levelStatsForMotif[selectedLevel].total
                      ? `🏆 All Level ${selectedLevel} ${selectedMotif} Puzzles Mastered!`
                      : `No Verified ${selectedMotif} Puzzles at Level ${selectedLevel} Yet`}
                  </h3>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {levelStatsForMotif[selectedLevel].total > 0
                      ? `You've solved all ${levelStatsForMotif[selectedLevel].total} puzzles at Level ${selectedLevel}. Move up to Level ${Math.min(9, selectedLevel + 1)} or switch to Free Browse to review them.`
                      : `Fake random puzzle generation has been removed. Select one of your verified opening packs (Pirc Defense, King's Indian Attack, King's Indian Defense, or London System) or upload games in PGN Studio to add authentic puzzles.`}
                  </p>
                </div>

                {availableMotifPills.length > 0 && (
                  <div className="flex flex-wrap justify-center gap-2 max-w-lg mx-auto pt-1">
                    {availableMotifPills.map(({ motif, count }) => (
                      <Button
                        key={motif}
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setSelectedMotif(motif);
                          setActivePuzzleIndex(0);
                        }}
                        className="text-xs h-7 px-2.5"
                      >
                        {motif} <span className="ml-1 font-mono text-[10px] text-primary font-bold">({count})</span>
                      </Button>
                    ))}
                  </div>
                )}

                <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
                  {selectedLevel < 9 && levelStatsForMotif[selectedLevel].total > 0 && (
                    <Button onClick={() => setSelectedLevel((selectedLevel + 1) as TacticalTierLevel)}>
                      Move to Level {selectedLevel + 1} <ChevronRight className="h-4 w-4 ml-1" />
                    </Button>
                  )}
                  <Button variant="outline" onClick={() => setTrainingMode("browse")}>
                    Review in Free Browse
                  </Button>
                </div>
              </div>
            )}
          </div>
        }
      >
        {/* 9 Consolidated Core Motifs Panel */}
        <Panel
          title={`The ${TACTICAL_MOTIFS.length} Core Motifs (${perspective.toUpperCase()})`}
          icon={<Target className="h-4 w-4 text-primary" />}
        >
          <div className="max-h-[560px] overflow-y-auto space-y-1.5 pr-1">
            {TACTICAL_MOTIFS.map((motif) => {
              const mData = progress.motifProgress[motif];
              const summary = tierSummary.motifs[motif];
              const isSelected = selectedMotif === motif;
              const count = puzzleCountsByMotif[motif] || 0;
              const badgeInfo = getMotifDisplayBadge(
                mData?.attempts || 0,
                mData?.rating || 1200,
                count === 0,
              );

              return (
                <div
                  key={motif}
                  onClick={() => {
                    setSelectedMotif(motif);
                    setActivePuzzleIndex(0);
                    setIsRemedialFilterActive(false);
                  }}
                  className={cn(
                    "w-full flex items-center justify-between rounded-xl p-3 text-left transition-all border cursor-pointer group",
                    isSelected
                      ? "border-primary bg-primary/10 shadow-sm"
                      : "border-border hover:bg-muted/30",
                  )}
                >
                  <div className="min-w-0 flex-1 mr-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-semibold text-sm text-foreground truncate block">
                        {motif}
                      </span>
                      {summary?.isPassed && (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-muted-foreground mt-0.5">
                      <span className="font-mono font-semibold text-primary">
                        {count} verified
                      </span>
                      <span>·</span>
                      <span className="font-mono">{summary?.statusLabel}</span>
                      {(mData?.remedialQueue?.length || 0) > 0 && (
                        <>
                          <span>·</span>
                          <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400 bg-amber-500/15 px-1.5 py-0.5 rounded-md">
                            {mData.remedialQueue.length} missed
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={cn(
                        "rounded-md border px-2 py-0.5 text-[11px] font-semibold",
                        badgeInfo.tone,
                      )}
                    >
                      {badgeInfo.badge}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      </TrainingLayout>

      {/* Sync Progress Modal */}
      {isSyncModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="relative w-full max-w-xl rounded-2xl border border-border bg-card p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3">
              <div>
                <span className="rounded-full bg-primary/15 text-primary text-[10px] font-mono uppercase font-bold px-2.5 py-0.5">
                  Stockfish-19 Verified Pack Sync
                </span>
                <h3 className="font-display text-xl font-bold text-foreground mt-1.5 flex items-center gap-2">
                  <Zap className={cn("h-5 w-5 text-primary", isSyncing && "animate-spin")} />
                  {syncProgress?.motif || selectedMotif}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsSyncModalOpen(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-xs">
              {([1, 2, 3, 4, 5, 6, 7, 8, 9] as TacticalTierLevel[]).map((lvl) => {
                const count = syncProgress?.levelCounts[lvl] ?? levelStatsForMotif[lvl].total;
                const target = syncProgress?.levelTargets[lvl] ?? 50;
                return (
                  <div key={lvl} className="rounded-xl border border-border bg-secondary/20 p-2.5 flex justify-between items-center">
                    <span className="font-bold font-mono">L{lvl}</span>
                    <span className="font-mono text-primary font-bold">
                      {count}/{target}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="rounded-xl border border-border bg-muted/30 p-3 text-xs font-mono text-muted-foreground flex items-center gap-2">
              {isSyncing ? (
                <RefreshCw className="h-4 w-4 text-primary animate-spin shrink-0" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
              )}
              <span>{syncProgress?.statusMessage || "Ready"}</span>
            </div>

            <div className="flex justify-between gap-2 pt-2 border-t border-border">
              <Button variant="secondary" size="sm" onClick={() => setIsSyncModalOpen(false)}>
                Close
              </Button>
              {!isSyncing && nextIncompleteMotif && (
                <Button variant="outline" size="sm" onClick={() => handleSyncSingleMotif(nextIncompleteMotif)}>
                  Next: {nextIncompleteMotif} <ChevronRight className="h-4 w-4 ml-1" />
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
export default Tactics;
