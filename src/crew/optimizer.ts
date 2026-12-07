import type { OfficerDatabase } from "./database.ts";
import { validateRosterOfficerIds } from "./roster.ts";
import type { Officer, Roster, TaskDefinition, TagId } from "./schemas.ts";

export interface SlotConstraints {
  captain: number;
  bridge: number;
  below_deck: number;
}

export interface OptimizerTaskInput {
  id: string;
  name: string;
  tag_weights: Partial<Record<TagId, number>>;
  synergy_bonus: number;
  faction_bonus?: Partial<Record<Officer["faction"], number>>;
  constraints?: { exclude_officers?: string[] };
  slot_constraints?: Partial<SlotConstraints>;
}

export interface OptimizedCrew {
  rank: number;
  score: number;
  crew: {
    captain: string | null;
    bridge: string[];
    below_deck: string[];
  };
  completeness: {
    requiredSlots: SlotConstraints;
    filledSlots: SlotConstraints;
    missingSlots: SlotConstraints;
  };
  rationale: {
    matched_tags: Array<{ tag: TagId; weight: number; contributor: string }>;
    synergy_matches: Array<{ group: string; members: string[]; bonus: number }>;
    faction_bonus: number;
    captain_maneuver: string | null;
    officer_abilities: string[];
  };
}

export interface OptimizeCrewResult {
  task_id: string;
  ranked_crews: OptimizedCrew[];
}

const DEFAULT_SLOT_CONSTRAINTS: SlotConstraints = {
  captain: 1,
  bridge: 2,
  below_deck: 0,
};

interface ScoredCrew {
  captain: Officer | null;
  bridge: Officer[];
  belowDeck: Officer[];
  score: number;
  matchedTags: Array<{ tag: TagId; weight: number; contributor: string }>;
  synergyMatches: Array<{ group: string; members: string[]; bonus: number }>;
  factionBonus: number;
  tieBreakerKey: string;
}

function resolveSlotConstraints(task: OptimizerTaskInput | TaskDefinition): SlotConstraints {
  if ("slot_constraints" in task && task.slot_constraints) {
    return {
      captain: task.slot_constraints.captain ?? 1,
      bridge: task.slot_constraints.bridge ?? 2,
      below_deck: task.slot_constraints.below_deck ?? 0,
    };
  }
  return DEFAULT_SLOT_CONSTRAINTS;
}

interface OwnedNode {
  index: number;
  officer: Officer;
  level: number;
  capScore: number;
  bridgeScore: number;
  belowScore: number;
  scoringGroupIds: number[];
  inAchievableSynergy: boolean;
}

interface AchievableScoringGroup {
  group: string;
  memberIndices: number[];
  size: number;
}

interface CandidateEntry {
  captainIdx: number; // -1 if null
  bridgeIndices: number[];
  belowIndices: number[];
  score: number;
  tieBreakerKey: string;
  totalLevel: number;
  slotKey: string;
}

function sumTagWeights(tags: TagId[], tagWeights: Partial<Record<TagId, number>>): number {
  let total = 0;
  for (const tag of tags) {
    total += tagWeights[tag] ?? 0;
  }
  return total;
}

function belowDeckAbilityOf(officer: Officer): { text: string; tags: TagId[]; sourceKind: "below_deck_ability" | "officer_ability" } {
  if (officer.below_deck_ability) {
    return {
      text: officer.below_deck_ability.text,
      tags: officer.below_deck_ability.tags,
      sourceKind: "below_deck_ability",
    };
  }
  return {
    text: officer.officer_ability.text,
    tags: officer.officer_ability.tags,
    sourceKind: "officer_ability",
  };
}

function memberIds(captain: Officer | null, bridge: Officer[], belowDeck: Officer[]): string[] {
  return [captain?.id, ...bridge.map((officer) => officer.id), ...belowDeck.map((officer) => officer.id)].filter(
    (value): value is string => Boolean(value),
  );
}

function buildAllMembersByGroup(database: OfficerDatabase): Map<string, string[]> {
  const byGroup = new Map<string, string[]>();
  for (const officer of database.officers) {
    for (const group of new Set(officer.synergy_groups)) {
      let members = byGroup.get(group);
      if (!members) {
        members = [];
        byGroup.set(group, members);
      }
      members.push(officer.id);
    }
  }
  for (const members of byGroup.values()) {
    members.sort();
  }
  return byGroup;
}

function scoreCrew(
  allMembersByGroup: ReadonlyMap<string, string[]>,
  task: OptimizerTaskInput | TaskDefinition,
  captain: Officer | null,
  bridge: Officer[],
  belowDeck: Officer[],
): ScoredCrew {
  const tagWeights = task.tag_weights;
  let score = 0;
  const matchedTags: Array<{ tag: TagId; weight: number; contributor: string }> = [];

  const addWeightedTags = (tags: TagId[], contributor: string): void => {
    for (const tag of tags) {
      const weight = tagWeights[tag] ?? 0;
      if (weight === 0) continue;
      score += weight;
      matchedTags.push({ tag, weight, contributor });
    }
  };

  if (captain) {
    addWeightedTags(captain.captain_maneuver.tags, `${captain.id}:captain_maneuver`);
    addWeightedTags(captain.officer_ability.tags, `${captain.id}:officer_ability`);
  }

  for (const officer of bridge) {
    addWeightedTags(officer.officer_ability.tags, `${officer.id}:officer_ability`);
  }

  for (const officer of belowDeck) {
    const ability = belowDeckAbilityOf(officer);
    addWeightedTags(ability.tags, `${officer.id}:${ability.sourceKind}`);
  }

  const allMembers = [captain, ...bridge, ...belowDeck].filter((officer): officer is Officer => Boolean(officer));
  const memberSet = new Set(allMembers.map((officer) => officer.id));
  const synergyMatches: Array<{ group: string; members: string[]; bonus: number }> = [];

  const candidateGroups = new Set(allMembers.flatMap((officer) => officer.synergy_groups));
  for (const group of [...candidateGroups].sort()) {
    const groupMembers = allMembersByGroup.get(group) ?? [];
    if (groupMembers.length < 2) continue;
    if (groupMembers.every((id) => memberSet.has(id))) {
      score += task.synergy_bonus;
      synergyMatches.push({ group, members: groupMembers, bonus: task.synergy_bonus });
    }
  }

  let factionBonus = 0;
  if (task.faction_bonus && allMembers.length > 0) {
    const sameFaction = allMembers.every((officer) => officer.faction === allMembers[0]?.faction);
    if (sameFaction) {
      factionBonus = task.faction_bonus[allMembers[0]!.faction] ?? 0;
      score += factionBonus;
    }
  }

  const ids = memberIds(captain, bridge, belowDeck).sort();
  return {
    captain,
    bridge,
    belowDeck,
    score,
    matchedTags,
    synergyMatches,
    factionBonus,
    tieBreakerKey: ids.join("+"),
  };
}

function buildRecommendation(
  scored: ScoredCrew,
  rank: number,
  required: SlotConstraints,
  filled: SlotConstraints,
): OptimizedCrew {
  return {
    rank,
    score: scored.score,
    crew: {
      captain: scored.captain?.id ?? null,
      bridge: scored.bridge.map((officer) => officer.id).sort(),
      below_deck: scored.belowDeck.map((officer) => officer.id).sort(),
    },
    completeness: {
      requiredSlots: required,
      filledSlots: filled,
      missingSlots: {
        captain: Math.max(0, required.captain - filled.captain),
        bridge: Math.max(0, required.bridge - filled.bridge),
        below_deck: Math.max(0, required.below_deck - filled.below_deck),
      },
    },
    rationale: {
      matched_tags: [...scored.matchedTags].sort((a, b) =>
        `${a.tag}:${a.contributor}`.localeCompare(`${b.tag}:${b.contributor}`),
      ),
      synergy_matches: [...scored.synergyMatches].sort((a, b) => a.group.localeCompare(b.group)),
      faction_bonus: scored.factionBonus,
      captain_maneuver: scored.captain?.captain_maneuver.text ?? null,
      officer_abilities: [
        ...(scored.captain ? [scored.captain.officer_ability.text] : []),
        ...scored.bridge.map((officer) => officer.officer_ability.text),
        ...scored.belowDeck.map((officer) => belowDeckAbilityOf(officer).text),
      ],
    },
  };
}

function toTaskInput(task: TaskDefinition | OptimizerTaskInput): OptimizerTaskInput {
  if ("slot_constraints" in task) return task;
  return {
    id: task.id,
    name: task.name,
    tag_weights: task.tag_weights,
    synergy_bonus: task.synergy_bonus,
    faction_bonus: task.faction_bonus,
    constraints: task.constraints,
    slot_constraints: DEFAULT_SLOT_CONSTRAINTS,
  };
}

function compareIdPlus(a: string, b: string): number {
  return `${a}+`.localeCompare(`${b}+`);
}

function reducePoolByDominance(
  pool: OwnedNode[],
  scoreOf: (node: OwnedNode) => number,
  perBucketLimit: number,
  hasFactionBonus: boolean,
): OwnedNode[] {
  const kept: OwnedNode[] = [];
  const buckets = new Map<string, OwnedNode[]>();

  for (const node of pool) {
    if (node.inAchievableSynergy) {
      kept.push(node);
      continue;
    }
    const key = hasFactionBonus ? node.officer.faction : "*";
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(node);
  }

  for (const list of buckets.values()) {
    list.sort((a, b) => {
      const diff = scoreOf(b) - scoreOf(a);
      if (diff !== 0) return diff;
      const byPlus = compareIdPlus(a.officer.id, b.officer.id);
      if (byPlus !== 0) return byPlus;
      return b.level - a.level;
    });
    if (list.length <= perBucketLimit) {
      for (const node of list) kept.push(node);
      continue;
    }
    // Only prune candidates strictly below the boundary score; equal-score ties
    // must be preserved because tieBreakerKey orders joined crew keys (`a+z` vs
    // `a-a+z`), which can invert individual ID order.
    const boundaryScore = scoreOf(list[perBucketLimit - 1]!);
    for (const node of list) {
      if (scoreOf(node) < boundaryScore) break;
      kept.push(node);
    }
  }

  kept.sort((a, b) => {
    const diff = scoreOf(b) - scoreOf(a);
    if (diff !== 0) return diff;
    return compareIdPlus(a.officer.id, b.officer.id);
  });
  return kept;
}

function compareCandidates(a: CandidateEntry, b: CandidateEntry): number {
  if (b.score !== a.score) return b.score - a.score;
  const tieByIds = a.tieBreakerKey.localeCompare(b.tieBreakerKey);
  if (tieByIds !== 0) return tieByIds;
  if (b.totalLevel !== a.totalLevel) return b.totalLevel - a.totalLevel;
  return a.slotKey.localeCompare(b.slotKey);
}

export function optimizeCrew(input: {
  database: OfficerDatabase;
  roster: Roster;
  task: TaskDefinition | OptimizerTaskInput;
  top?: number;
}): OptimizeCrewResult {
  const { database, roster } = input;
  validateRosterOfficerIds(roster, database);
  const task = toTaskInput(input.task);
  const top = Math.max(1, input.top ?? 3);
  const required = resolveSlotConstraints(task);
  const totalSlots = required.captain + required.bridge + required.below_deck;
  const allMembersByGroup = buildAllMembersByGroup(database);

  const excluded = new Set(task.constraints?.exclude_officers ?? []);
  const ownedRaw = [...roster.officers]
    .filter((entry): entry is Extract<(typeof roster.officers)[number], { owned: true }> => entry.owned)
    .map((entry) => ({ entry, officer: database.getOfficerById(entry.id) }))
    .filter(({ officer }) => !excluded.has(officer.id))
    .sort((a, b) => a.officer.id.localeCompare(b.officer.id));

  const nodes: OwnedNode[] = ownedRaw.map(({ entry, officer }, index) => ({
    index,
    officer,
    level: entry.level,
    capScore:
      sumTagWeights(officer.captain_maneuver.tags, task.tag_weights) +
      sumTagWeights(officer.officer_ability.tags, task.tag_weights),
    bridgeScore: sumTagWeights(officer.officer_ability.tags, task.tag_weights),
    belowScore: sumTagWeights(belowDeckAbilityOf(officer).tags, task.tag_weights),
    scoringGroupIds: [],
    inAchievableSynergy: false,
  }));

  const nodeIndexById = new Map(nodes.map((node) => [node.officer.id, node.index]));

  const achievableGroups: AchievableScoringGroup[] = [];
  if (task.synergy_bonus > 0 && totalSlots >= 2) {
    for (const [group, memberIdsList] of allMembersByGroup.entries()) {
      if (memberIdsList.length < 2 || memberIdsList.length > totalSlots) continue;
      const indices: number[] = [];
      let allOwned = true;
      for (const id of memberIdsList) {
        const idx = nodeIndexById.get(id);
        if (idx === undefined) {
          allOwned = false;
          break;
        }
        indices.push(idx);
      }
      if (!allOwned) continue;
      const groupIdx = achievableGroups.length;
      achievableGroups.push({ group, memberIndices: indices, size: indices.length });
      for (const idx of indices) {
        const node = nodes[idx]!;
        node.scoringGroupIds.push(groupIdx);
        node.inAchievableSynergy = true;
      }
    }
  }

  const sortedDegrees = nodes.map((node) => node.scoringGroupIds.length).sort((a, b) => b - a);
  const topDegreeSum: number[] = new Array(totalSlots + 1).fill(0);
  for (let r = 1; r <= totalSlots; r++) {
    topDegreeSum[r] = topDegreeSum[r - 1]! + (sortedDegrees[r - 1] ?? 0);
  }

  const factionBonusMap = task.faction_bonus;
  const hasFactionBonus = Boolean(
    factionBonusMap && Object.values(factionBonusMap).some((value) => (value ?? 0) !== 0),
  );
  const maxPosFactionBonus = factionBonusMap
    ? Math.max(0, ...Object.values(factionBonusMap).map((value) => value ?? 0))
    : 0;

  const captainsAll = nodes.filter(
    (node) => node.officer.bda_role === "captain" || node.officer.bda_role === "either",
  );
  const bridgeAll = nodes.filter(
    (node) => node.officer.bda_role === "officer" || node.officer.bda_role === "either",
  );
  const belowAll = nodes;

  const perBucketLimit = totalSlots + top + 2;
  const captainsReduced = reducePoolByDominance(
    captainsAll,
    (node) => node.capScore,
    perBucketLimit,
    hasFactionBonus,
  );
  const bridgeReduced = reducePoolByDominance(
    bridgeAll,
    (node) => node.bridgeScore,
    perBucketLimit,
    hasFactionBonus,
  );
  const belowReduced = reducePoolByDominance(
    belowAll,
    (node) => node.belowScore,
    perBucketLimit,
    hasFactionBonus,
  );

  // Order captains by optimistic score (capScore + own synergy upper bound), then
  // joined-key-compatible `(id + "+")` order so the first visited leaves tighten
  // both score and tie-break cutoffs immediately.
  captainsReduced.sort((a, b) => {
    const aOpt = a.capScore + a.scoringGroupIds.length * task.synergy_bonus;
    const bOpt = b.capScore + b.scoringGroupIds.length * task.synergy_bonus;
    if (bOpt !== aOpt) return bOpt - aOpt;
    return compareIdPlus(a.officer.id, b.officer.id);
  });

  // Precomputed position maps and sorted indices for O(totalSlots) exact
  // optimistic tie-break lower bounds when upperScore === cutoffScore.
  const bridgePosByNode = new Int32Array(nodes.length).fill(-1);
  for (let i = 0; i < bridgeReduced.length; i++) {
    bridgePosByNode[bridgeReduced[i]!.index] = i;
  }
  const belowPosByNode = new Int32Array(nodes.length).fill(-1);
  for (let i = 0; i < belowReduced.length; i++) {
    belowPosByNode[belowReduced[i]!.index] = i;
  }

  const bridgeByPlus = bridgeReduced
    .map((node, poolPos) => ({ nodeIdx: node.index, poolPos, id: node.officer.id }))
    .sort((a, b) => compareIdPlus(a.id, b.id));
  const belowByPlus = belowReduced
    .map((node, poolPos) => ({ nodeIdx: node.index, poolPos, id: node.officer.id }))
    .sort((a, b) => compareIdPlus(a.id, b.id));
  const bridgeByPlain = bridgeReduced
    .map((node, poolPos) => ({ nodeIdx: node.index, poolPos, id: node.officer.id }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const belowByPlain = belowReduced
    .map((node, poolPos) => ({ nodeIdx: node.index, poolPos, id: node.officer.id }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const topResults: CandidateEntry[] = [];
  const topSlotKeys = new Set<string>();
  let cutoffScore = Number.NEGATIVE_INFINITY;
  let cutoffTieBreakerKey = "";
  // Smallest UTF-16 officer ID `x` with `(x + "+").localeCompare(cutoffTieBreakerKey) <= 0`.
  // Any crew containing an officer with `id < minAllowedUtf16` (UTF-16) forces
  // `s_0 <= id < minAllowedUtf16`, so `(s_0 + "+") > cutoffTieBreakerKey` and
  // `K(crew) > cutoffTieBreakerKey` strictly whenever `totalSlots >= 2`.
  let minAllowedUtf16 = "";

  const refreshMinAllowedUtf16 = (): void => {
    if (totalSlots < 2 || !cutoffTieBreakerKey) {
      minAllowedUtf16 = "";
      return;
    }
    let minId = "";
    for (let i = 0; i < nodes.length; i++) {
      const id = nodes[i]!.officer.id;
      if (`${id}+`.localeCompare(cutoffTieBreakerKey) <= 0) {
        if (!minId || id < minId) minId = id;
      }
    }
    minAllowedUtf16 = minId;
  };

  const considerCrew = (
    captainIdx: number,
    bridgeIndices: number[],
    belowIndices: number[],
    totalScore: number,
  ): void => {
    if (topResults.length === top && totalScore < cutoffScore) return;

    const sortedBridge = [...bridgeIndices].sort((a, b) => a - b);
    const sortedBelow = [...belowIndices].sort((a, b) => a - b);
    const capId = captainIdx >= 0 ? nodes[captainIdx]!.officer.id : "";
    const bridgeIds = sortedBridge.map((idx) => nodes[idx]!.officer.id);
    const belowIds = sortedBelow.map((idx) => nodes[idx]!.officer.id);
    const slotKey = `${capId}|${bridgeIds.join(",")}|${belowIds.join(",")}`;
    if (topSlotKeys.has(slotKey)) return;

    const ids: string[] = [];
    let totalLevel = 0;
    if (captainIdx >= 0) {
      const cap = nodes[captainIdx]!;
      ids.push(cap.officer.id);
      totalLevel += cap.level;
    }
    for (const idx of sortedBridge) {
      const n = nodes[idx]!;
      ids.push(n.officer.id);
      totalLevel += n.level;
    }
    for (const idx of sortedBelow) {
      const n = nodes[idx]!;
      ids.push(n.officer.id);
      totalLevel += n.level;
    }
    ids.sort();

    const candidate: CandidateEntry = {
      captainIdx,
      bridgeIndices: sortedBridge,
      belowIndices: sortedBelow,
      score: totalScore,
      tieBreakerKey: ids.join("+"),
      totalLevel,
      slotKey,
    };

    if (topResults.length === top && compareCandidates(candidate, topResults[top - 1]!) >= 0) {
      return;
    }

    topResults.push(candidate);
    topSlotKeys.add(slotKey);
    topResults.sort(compareCandidates);
    if (topResults.length > top) {
      const evicted = topResults.pop()!;
      topSlotKeys.delete(evicted.slotKey);
    }
    if (topResults.length === top) {
      cutoffScore = topResults[top - 1]!.score;
      cutoffTieBreakerKey = topResults[top - 1]!.tieBreakerKey;
      refreshMinAllowedUtf16();
    }
  };

  // Helper to evaluate a complete assignment directly (used for synergy seeding).
  const evaluateExact = (captainIdx: number, bridgeIndices: number[], belowIndices: number[]): void => {
    let score = 0;
    const picked: number[] = [];
    if (captainIdx >= 0) {
      score += nodes[captainIdx]!.capScore;
      picked.push(captainIdx);
    }
    for (const idx of bridgeIndices) {
      score += nodes[idx]!.bridgeScore;
      picked.push(idx);
    }
    for (const idx of belowIndices) {
      score += nodes[idx]!.belowScore;
      picked.push(idx);
    }

    if (achievableGroups.length > 0 && picked.length > 0) {
      const counts = new Map<number, number>();
      for (const idx of picked) {
        for (const gId of nodes[idx]!.scoringGroupIds) {
          const next = (counts.get(gId) ?? 0) + 1;
          counts.set(gId, next);
          if (next === achievableGroups[gId]!.size) {
            score += task.synergy_bonus;
          }
        }
      }
    }

    if (hasFactionBonus && picked.length > 0) {
      const firstFaction = nodes[picked[0]!]!.officer.faction;
      let same = true;
      for (let i = 1; i < picked.length; i++) {
        if (nodes[picked[i]!]!.officer.faction !== firstFaction) {
          same = false;
          break;
        }
      }
      if (same) {
        score += factionBonusMap?.[firstFaction] ?? 0;
      }
    }

    considerCrew(captainIdx, bridgeIndices, belowIndices, score);
  };

  // Seed topResults with legal crews built around achievable synergy groups to quickly establish
  // a tight lower bound before general branch-and-bound.
  const canCompleteSlots =
    (required.captain === 0 || captainsReduced.length >= required.captain) &&
    bridgeReduced.length >= required.bridge &&
    belowReduced.length >= required.below_deck &&
    nodes.length >= totalSlots;

  if (canCompleteSlots && achievableGroups.length > 0) {
    const captainSet = new Set(captainsReduced.map((n) => n.index));
    const bridgeSet = new Set(bridgeReduced.map((n) => n.index));
    const seedCapPool = captainsReduced.slice(0, Math.min(captainsReduced.length, totalSlots + 2));
    const seedBridgePool = bridgeReduced.slice(0, Math.min(bridgeReduced.length, totalSlots + 2));
    const seedBelowPool = belowReduced.slice(0, Math.min(belowReduced.length, totalSlots + 2));

    for (const group of achievableGroups) {
      const groupMembers = group.memberIndices;
      const capChoices =
        required.captain === 0
          ? [-1]
          : [
              ...groupMembers.filter((idx) => captainSet.has(idx)),
              ...seedCapPool
                .map((n) => n.index)
                .filter((idx) => !groupMembers.includes(idx))
                .slice(0, 1),
            ];
      for (const capIdx of capChoices) {
        const restGroup = groupMembers.filter((idx) => idx !== capIdx);
        const bridgeFromGroup = restGroup.filter((idx) => bridgeSet.has(idx));
        const bridgePick: number[] = bridgeFromGroup.slice(0, required.bridge);
        for (const n of seedBridgePool) {
          if (bridgePick.length >= required.bridge) break;
          if (n.index === capIdx || bridgePick.includes(n.index)) continue;
          bridgePick.push(n.index);
        }
        if (bridgePick.length !== required.bridge) continue;

        const usedSeed = new Set<number>(bridgePick);
        if (capIdx >= 0) usedSeed.add(capIdx);
        const belowPick: number[] = restGroup.filter((idx) => !usedSeed.has(idx)).slice(0, required.below_deck);
        for (const idx of belowPick) usedSeed.add(idx);
        for (const n of seedBelowPool) {
          if (belowPick.length >= required.below_deck) break;
          if (usedSeed.has(n.index)) continue;
          belowPick.push(n.index);
          usedSeed.add(n.index);
        }
        if (belowPick.length !== required.below_deck) continue;
        evaluateExact(capIdx, bridgePick, belowPick);
      }
    }
  }

  // Also seed with a few greedy UTF-16-monotonic top-scoring crews so tie-heavy
  // rosters (including hyphenated-prefix IDs like `a-a-...-a` + `officer-000`)
  // immediately tighten cutoffTieBreakerKey before branch-and-bound starts.
  if (canCompleteSlots) {
    const seedCapChoices = required.captain === 0 ? [-1] : captainsReduced.slice(0, Math.min(captainsReduced.length, 3)).map((n) => n.index);
    for (const capIdx of seedCapChoices) {
      const capId = capIdx >= 0 ? nodes[capIdx]!.officer.id : "";
      const seedUsed = new Set<number>();
      if (capIdx >= 0) seedUsed.add(capIdx);

      // Prefer candidates whose ID is >= capId in UTF-16 so capId stays the first
      // joined token when it already minimizes `(id + "+")`.
      const bridgePick: number[] = [];
      for (const pass of [0, 1]) {
        for (const n of bridgeReduced) {
          if (bridgePick.length >= required.bridge) break;
          if (seedUsed.has(n.index)) continue;
          if (pass === 0 && capId && n.officer.id < capId) continue;
          bridgePick.push(n.index);
          seedUsed.add(n.index);
        }
      }
      if (bridgePick.length !== required.bridge) continue;

      let minPickedId = capId;
      for (const idx of bridgePick) {
        const id = nodes[idx]!.officer.id;
        if (!minPickedId || id < minPickedId) minPickedId = id;
      }

      const belowPick: number[] = [];
      for (const pass of [0, 1]) {
        for (const n of belowReduced) {
          if (belowPick.length >= required.below_deck) break;
          if (seedUsed.has(n.index)) continue;
          if (pass === 0 && minPickedId && n.officer.id < minPickedId) continue;
          belowPick.push(n.index);
          seedUsed.add(n.index);
        }
      }
      if (belowPick.length !== required.below_deck) continue;
      evaluateExact(capIdx, bridgePick, belowPick);
    }
  }
  // Restore comment before branch-and-bound state.
  // Branch-and-bound state
  const used = new Uint8Array(nodes.length);
  const groupCounts = new Uint16Array(achievableGroups.length);
  const startedGroups: number[] = [];
  const pickedBridge: number[] = [];
  const pickedBelow: number[] = [];
  let currentSynergyScore = 0;

  const pickNodeGroups = (node: OwnedNode): void => {
    for (const gId of node.scoringGroupIds) {
      const prev = groupCounts[gId]!;
      if (prev === 0) startedGroups.push(gId);
      const next = prev + 1;
      groupCounts[gId] = next;
      if (next === achievableGroups[gId]!.size) {
        currentSynergyScore += task.synergy_bonus;
      }
    }
  };

  const unpickNodeGroups = (node: OwnedNode): void => {
    for (let i = node.scoringGroupIds.length - 1; i >= 0; i--) {
      const gId = node.scoringGroupIds[i]!;
      const prev = groupCounts[gId]!;
      if (prev === achievableGroups[gId]!.size) {
        currentSynergyScore -= task.synergy_bonus;
      }
      const next = prev - 1;
      groupCounts[gId] = next;
      if (next === 0) {
        startedGroups.pop();
      }
    }
  };

  const upperBoundRemainingSynergy = (remSlots: number): number => {
    if (remSlots === 0 || achievableGroups.length === 0) return 0;
    const budget = topDegreeSum[remSlots] ?? 0;
    if (budget === 0) return 0;
    let need1Count = 0;
    for (let i = 0; i < startedGroups.length; i++) {
      const gId = startedGroups[i]!;
      if (achievableGroups[gId]!.size - groupCounts[gId]! === 1) {
        need1Count++;
      }
    }
    // Every group needing 1 more member consumes >= 1 from the remaining officer-group
    // degree budget, and every other completable group (started with need >= 2 or
    // unstarted with size >= 2) consumes >= 2. Taking as many need-1 groups as fit
    // maximizes k1 + floor((budget - k1) / 2).
    const take1 = Math.min(need1Count, budget);
    const take2Plus = Math.floor((budget - take1) / 2);
    const maxCompleted = Math.min(achievableGroups.length, take1 + take2Plus);
    return maxCompleted * task.synergy_bonus;
  };

  const maxTopAvailableScore = (
    pool: OwnedNode[],
    startIdx: number,
    count: number,
    isBridge: boolean,
  ): number | null => {
    if (count === 0) return 0;
    let sum = 0;
    let taken = 0;
    for (let i = startIdx; i < pool.length && taken < count; i++) {
      const node = pool[i]!;
      if (used[node.index]) continue;
      sum += isBridge ? node.bridgeScore : node.belowScore;
      taken++;
    }
    return taken === count ? sum : null;
  };

  const factionUpperBound = (commonFaction: Officer["faction"] | null | "mixed"): number => {
    if (!hasFactionBonus) return 0;
    if (commonFaction === "mixed") return 0;
    if (commonFaction === null) return maxPosFactionBonus;
    return Math.max(0, factionBonusMap?.[commonFaction] ?? 0);
  };

  const finalFactionBonus = (commonFaction: Officer["faction"] | null | "mixed"): number => {
    if (!hasFactionBonus || commonFaction === null || commonFaction === "mixed") return 0;
    return factionBonusMap?.[commonFaction] ?? 0;
  };

  const combineFaction = (
    current: Officer["faction"] | null | "mixed",
    next: Officer["faction"],
  ): Officer["faction"] | "mixed" => {
    if (current === null) return next;
    if (current === next) return next;
    return "mixed";
  };

  const optSelected = new Uint8Array(nodes.length);

  // Computes an exact localeCompare lower bound on tieBreakerKey for any legal
  // completion drawing `remBridge` unused officers from bridgeReduced[startBridge..]
  // and `remBelow` unused officers from belowReduced[startBelow..].
  //
  // Proof sketch:
  // 1. For any crew S of n >= 2 kebab-case IDs, sorting S by `(id + "+").localeCompare`
  //    gives U(S) <= K(S) = sortUTF16(S).join("+") because at the first differing token
  //    (always < n - 1, hence followed by "+"), `(u_k + "+") < (s_k + "+")`.
  // 2. Valid disjoint picks (Q_B subset B, Q_D subset D) form a rank-(remBridge + remBelow)
  //    transversal matroid; greedily scanning B U D in ascending `(id + "+")` order while
  //    enforcing Hall's bounds (`onlyB <= remBridge`, `onlyD <= remBelow`) yields the
  //    component-wise minimum tuple for positions 0 .. n - 2.
  // 3. For the final token (no trailing "+"), taking the minimum plain `id.localeCompare`
  //    among all remaining candidates outside the prefix guarantees LB <= U(S) <= K(S).
  const optimisticTieBreakerKey = (
    captainIdx: number,
    bridgePicked: number[],
    belowPicked: number[],
    startBridge: number,
    remBridge: number,
    startBelow: number,
    remBelow: number,
  ): string | null => {
    const remTotal = remBridge + remBelow;
    const picked: number[] = [];
    if (captainIdx >= 0) picked.push(captainIdx);
    for (let i = 0; i < bridgePicked.length; i++) picked.push(bridgePicked[i]!);
    for (let i = 0; i < belowPicked.length; i++) picked.push(belowPicked[i]!);

    if (minAllowedUtf16) {
      for (let i = 0; i < picked.length; i++) {
        if (nodes[picked[i]!]!.officer.id < minAllowedUtf16) return null;
      }
    }

    const optPicked: number[] = [];
    let onlyB = 0;
    let onlyD = 0;
    let pb = 0;
    let pd = 0;

    while (optPicked.length < remTotal) {
      const canUseB = remBridge > 0 && onlyB < remBridge;
      const canUseD = remBelow > 0 && onlyD < remBelow;
      // Note: once onlyD === remBelow, every remaining pick must belong to B (which
      // includes B ∩ D); symmetrically once onlyB === remBridge, every remaining pick
      // must belong to D.
      const scanB = remBridge > 0 && (canUseB || !canUseD);
      const scanD = remBelow > 0 && (canUseD || !canUseB);

      while (
        scanB &&
        pb < bridgeByPlus.length &&
        (bridgeByPlus[pb]!.poolPos < startBridge ||
          used[bridgeByPlus[pb]!.nodeIdx] ||
          optSelected[bridgeByPlus[pb]!.nodeIdx] ||
          (minAllowedUtf16 !== "" && bridgeByPlus[pb]!.id < minAllowedUtf16))
      ) {
        pb++;
      }
      while (
        scanD &&
        pd < belowByPlus.length &&
        (belowByPlus[pd]!.poolPos < startBelow ||
          used[belowByPlus[pd]!.nodeIdx] ||
          optSelected[belowByPlus[pd]!.nodeIdx] ||
          (minAllowedUtf16 !== "" && belowByPlus[pd]!.id < minAllowedUtf16))
      ) {
        pd++;
      }

      const bCand = scanB && pb < bridgeByPlus.length ? bridgeByPlus[pb]! : null;
      const dCand = scanD && pd < belowByPlus.length ? belowByPlus[pd]! : null;

      if (!bCand && !dCand) {
        for (let i = 0; i < optPicked.length; i++) optSelected[optPicked[i]!] = 0;
        return null;
      }

      let chooseB: boolean;
      if (bCand && dCand) {
        if (bCand.nodeIdx === dCand.nodeIdx) {
          optSelected[bCand.nodeIdx] = 1;
          optPicked.push(bCand.nodeIdx);
          pb++;
          pd++;
          continue;
        }
        chooseB = compareIdPlus(bCand.id, dCand.id) <= 0;
      } else {
        chooseB = Boolean(bCand);
      }

      if (chooseB) {
        const idx = bCand!.nodeIdx;
        const inD = remBelow > 0 && belowPosByNode[idx]! >= startBelow;
        if (!inD) {
          if (onlyB >= remBridge) {
            pb++;
            continue;
          }
          onlyB++;
        }
        optSelected[idx] = 1;
        optPicked.push(idx);
        pb++;
      } else {
        const idx = dCand!.nodeIdx;
        const inB = remBridge > 0 && bridgePosByNode[idx]! >= startBridge;
        if (!inB) {
          if (onlyD >= remBelow) {
            pd++;
            continue;
          }
          onlyD++;
        }
        optSelected[idx] = 1;
        optPicked.push(idx);
        pd++;
      }
    }

    const allIndices = [...picked, ...optPicked];
    for (let i = 0; i < optPicked.length; i++) optSelected[optPicked[i]!] = 0;

    if (allIndices.length === 1) {
      let bestPlain = nodes[allIndices[0]!]!.officer.id;
      if (remBridge > 0) {
        for (let i = 0; i < bridgeByPlain.length; i++) {
          const entry = bridgeByPlain[i]!;
          if (entry.poolPos < startBridge || used[entry.nodeIdx]) continue;
          if (entry.id.localeCompare(bestPlain) < 0) bestPlain = entry.id;
          break;
        }
      }
      if (remBelow > 0) {
        for (let i = 0; i < belowByPlain.length; i++) {
          const entry = belowByPlain[i]!;
          if (entry.poolPos < startBelow || used[entry.nodeIdx]) continue;
          if (entry.id.localeCompare(bestPlain) < 0) bestPlain = entry.id;
          break;
        }
      }
      return bestPlain;
    }

    allIndices.sort((a, b) => compareIdPlus(nodes[a]!.officer.id, nodes[b]!.officer.id));
    const prefixCount = allIndices.length - 1;
    const prefixTokens: string[] = new Array(prefixCount);
    for (let i = 0; i < prefixCount; i++) {
      const idx = allIndices[i]!;
      optSelected[idx] = 1;
      prefixTokens[i] = nodes[idx]!.officer.id;
    }

    let minLast: string | null = null;
    const considerPlain = (id: string): void => {
      if (minLast === null || id.localeCompare(minLast) < 0) {
        minLast = id;
      }
    };

    for (let i = 0; i < picked.length; i++) {
      const idx = picked[i]!;
      if (!optSelected[idx]) considerPlain(nodes[idx]!.officer.id);
    }
    if (remBridge > 0) {
      for (let i = 0; i < bridgeByPlain.length; i++) {
        const entry = bridgeByPlain[i]!;
        if (
          entry.poolPos < startBridge ||
          used[entry.nodeIdx] ||
          optSelected[entry.nodeIdx] ||
          (minAllowedUtf16 !== "" && entry.id < minAllowedUtf16)
        ) {
          continue;
        }
        considerPlain(entry.id);
        break;
      }
    }
    if (remBelow > 0) {
      for (let i = 0; i < belowByPlain.length; i++) {
        const entry = belowByPlain[i]!;
        if (
          entry.poolPos < startBelow ||
          used[entry.nodeIdx] ||
          optSelected[entry.nodeIdx] ||
          (minAllowedUtf16 !== "" && entry.id < minAllowedUtf16)
        ) {
          continue;
        }
        considerPlain(entry.id);
        break;
      }
    }

    for (let i = 0; i < prefixCount; i++) {
      optSelected[allIndices[i]!] = 0;
    }

    return `${prefixTokens.join("+")}+${minLast ?? nodes[allIndices[prefixCount]!]!.officer.id}`;
  };

  const searchBelow = (
    captainIdx: number,
    startIdx: number,
    remBelow: number,
    baseScore: number,
    commonFaction: Officer["faction"] | null | "mixed",
  ): void => {
    if (remBelow === 0) {
      const totalScore = baseScore + currentSynergyScore + finalFactionBonus(commonFaction);
      considerCrew(captainIdx, pickedBridge, pickedBelow, totalScore);
      return;
    }

    const synBound = upperBoundRemainingSynergy(remBelow);
    const facBound = factionUpperBound(commonFaction);

    for (let i = startIdx; i <= belowReduced.length - remBelow; i++) {
      const node = belowReduced[i]!;
      if (used[node.index]) continue;

      if (topResults.length === top) {
        const remMax = maxTopAvailableScore(belowReduced, i, remBelow, false);
        if (remMax === null) break;
        const upper = baseScore + currentSynergyScore + remMax + synBound + facBound;
        if (upper < cutoffScore) {
          break;
        }
        if (upper === cutoffScore) {
          const optKey = optimisticTieBreakerKey(captainIdx, pickedBridge, pickedBelow, 0, 0, i, remBelow);
          if (optKey === null || optKey.localeCompare(cutoffTieBreakerKey) > 0) {
            break;
          }
          if (minAllowedUtf16 !== "" && node.officer.id < minAllowedUtf16) {
            continue;
          }
        }
      }

      used[node.index] = 1;
      pickedBelow.push(node.index);
      pickNodeGroups(node);

      searchBelow(
        captainIdx,
        i + 1,
        remBelow - 1,
        baseScore + node.belowScore,
        combineFaction(commonFaction, node.officer.faction),
      );

      unpickNodeGroups(node);
      pickedBelow.pop();
      used[node.index] = 0;
    }
  };

  const searchBridge = (
    captainIdx: number,
    startIdx: number,
    remBridge: number,
    baseScore: number,
    commonFaction: Officer["faction"] | null | "mixed",
  ): void => {
    if (remBridge === 0) {
      searchBelow(captainIdx, 0, required.below_deck, baseScore, commonFaction);
      return;
    }

    const remTotal = remBridge + required.below_deck;
    const synBound = upperBoundRemainingSynergy(remTotal);
    const facBound = factionUpperBound(commonFaction);
    const belowMaxBound =
      required.below_deck > 0 ? maxTopAvailableScore(belowReduced, 0, required.below_deck, false) : 0;
    if (belowMaxBound === null) return;

    for (let i = startIdx; i <= bridgeReduced.length - remBridge; i++) {
      const node = bridgeReduced[i]!;
      if (used[node.index]) continue;

      if (topResults.length === top) {
        const bridgeMax = maxTopAvailableScore(bridgeReduced, i, remBridge, true);
        if (bridgeMax === null) break;
        const upper = baseScore + currentSynergyScore + bridgeMax + belowMaxBound + synBound + facBound;
        if (upper < cutoffScore) {
          break;
        }
        if (upper === cutoffScore) {
          const optKey = optimisticTieBreakerKey(
            captainIdx,
            pickedBridge,
            pickedBelow,
            i,
            remBridge,
            0,
            required.below_deck,
          );
          if (optKey === null || optKey.localeCompare(cutoffTieBreakerKey) > 0) {
            break;
          }
          if (minAllowedUtf16 !== "" && node.officer.id < minAllowedUtf16) {
            continue;
          }
        }
      }

      used[node.index] = 1;
      pickedBridge.push(node.index);
      pickNodeGroups(node);

      searchBridge(
        captainIdx,
        i + 1,
        remBridge - 1,
        baseScore + node.bridgeScore,
        combineFaction(commonFaction, node.officer.faction),
      );

      unpickNodeGroups(node);
      pickedBridge.pop();
      used[node.index] = 0;
    }
  };

  if (canCompleteSlots) {
    const captainOptions: Array<OwnedNode | null> = required.captain === 0 ? [null] : captainsReduced;
    for (const captainNode of captainOptions) {
      if (captainNode) {
        used[captainNode.index] = 1;
        pickNodeGroups(captainNode);
      }

      const capBase = captainNode ? captainNode.capScore : 0;
      const capFaction: Officer["faction"] | null = captainNode ? captainNode.officer.faction : null;
      const remSlots = required.bridge + required.below_deck;

      let pruned = false;
      if (topResults.length === top) {
        const bridgeMax = maxTopAvailableScore(bridgeReduced, 0, required.bridge, true);
        const belowMax = maxTopAvailableScore(belowReduced, 0, required.below_deck, false);
        if (bridgeMax === null || belowMax === null) {
          pruned = true;
        } else {
          const upper =
            capBase +
            currentSynergyScore +
            bridgeMax +
            belowMax +
            upperBoundRemainingSynergy(remSlots) +
            factionUpperBound(capFaction);
          if (upper < cutoffScore) {
            pruned = true;
          } else if (upper === cutoffScore) {
            const capIdx = captainNode ? captainNode.index : -1;
            const optKey = optimisticTieBreakerKey(
              capIdx,
              [],
              [],
              0,
              required.bridge,
              0,
              required.below_deck,
            );
            if (optKey === null || optKey.localeCompare(cutoffTieBreakerKey) > 0) {
              pruned = true;
            }
          }
        }
      }

      if (!pruned) {
        searchBridge(captainNode ? captainNode.index : -1, 0, required.bridge, capBase, capFaction);
      }

      if (captainNode) {
        unpickNodeGroups(captainNode);
        used[captainNode.index] = 0;
      }
    }
  }

  let rankedScored: ScoredCrew[];
  if (topResults.length === 0) {
    const bestCaptain = captainsAll[0]?.officer ?? null;
    const bridge = bridgeAll
      .filter((node) => node.officer.id !== bestCaptain?.id)
      .slice(0, required.bridge)
      .map((node) => node.officer);
    const usedFallback = new Set(memberIds(bestCaptain, bridge, []));
    const belowDeck = belowAll
      .filter((node) => !usedFallback.has(node.officer.id))
      .slice(0, required.below_deck)
      .map((node) => node.officer);

    rankedScored = [scoreCrew(allMembersByGroup, task, bestCaptain, bridge, belowDeck)];
  } else {
    rankedScored = topResults.map((entry) =>
      scoreCrew(
        allMembersByGroup,
        task,
        entry.captainIdx >= 0 ? nodes[entry.captainIdx]!.officer : null,
        entry.bridgeIndices.map((idx) => nodes[idx]!.officer),
        entry.belowIndices.map((idx) => nodes[idx]!.officer),
      ),
    );
  }

  const ranked = rankedScored.map((scored, index) => {
    const filled: SlotConstraints = {
      captain: scored.captain ? 1 : 0,
      bridge: scored.bridge.length,
      below_deck: scored.belowDeck.length,
    };

    return buildRecommendation(scored, index + 1, required, filled);
  });

  if (ranked.length > 0) {
    for (const crew of ranked) {
      crew.rationale.officer_abilities.sort();
    }
  }

  return {
    task_id: task.id,
    ranked_crews: ranked,
  };
}
