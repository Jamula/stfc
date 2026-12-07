import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import * as path from "node:path";
import { formatUnknownOfficerError, loadOfficerDatabase, type OfficerDatabase } from "../../src/crew/database.ts";
import { optimizeCrew, type OptimizedCrew, type OptimizerTaskInput } from "../../src/crew/optimizer.ts";
import { loadRoster } from "../../src/crew/roster.ts";
import { loadTask, loadTaskDefinitions } from "../../src/crew/tasks.ts";
import type { Officer, Roster } from "../../src/crew/schemas.ts";

const tinyOfficersPath = path.join(process.cwd(), "tests/crew/fixtures/tiny-officers.json");
const tinyRosterPath = path.join(process.cwd(), "tests/crew/fixtures/tiny.yaml");
const tinyTaskDir = path.join(process.cwd(), "tests/crew/fixtures/tiny-tasks");

function withOwned(roster: Roster, id: string, level = 40, rank = 3, promotions = 2): Roster {
  return {
    ...roster,
    officers: roster.officers.map((entry) => {
      if (entry.id !== id) return entry;
      return { id, owned: true, level, rank, promotions };
    }),
  };
}

function crewMemberIds(crew: OptimizedCrew): string[] {
  return [crew.crew.captain, ...crew.crew.bridge, ...crew.crew.below_deck].filter((id): id is string => Boolean(id));
}

function assertSlotLegal(database: OfficerDatabase, crew: OptimizedCrew): void {
  if (crew.crew.captain) {
    assert.match(database.getOfficerById(crew.crew.captain).bda_role, /^(captain|either)$/);
  }

  for (const id of crew.crew.bridge) {
    assert.match(database.getOfficerById(id).bda_role, /^(officer|either)$/);
    assert.notEqual(id, crew.crew.captain);
  }

  const ids = crewMemberIds(crew);
  assert.equal(new Set(ids).size, ids.length);
  const requiredTotal =
    crew.completeness.requiredSlots.captain + crew.completeness.requiredSlots.bridge + crew.completeness.requiredSlots.below_deck;
  assert.equal(ids.length, requiredTotal);
}

async function assertTinyTaskOptimization(taskId: string, expectedScore: number): Promise<void> {
  const database = await loadOfficerDatabase(tinyOfficersPath);
  const roster = withOwned(await loadRoster(tinyRosterPath), "spock", 45, 3, 2);
  const task = await loadTask(taskId, tinyTaskDir);

  const runA = optimizeCrew({ database, roster, task, top: 1 });
  const runB = optimizeCrew({ database, roster, task, top: 1 });

  assert.deepEqual(runA, runB);
  assert.equal(JSON.stringify(runA), JSON.stringify(runB));
  assert.equal(runA.ranked_crews.length, 1);
  assertSlotLegal(database, runA.ranked_crews[0]!);
  assert.equal(runA.ranked_crews[0]?.score, expectedScore);
}

function officer(
  id: string,
  role: Officer["bda_role"],
  tags: Officer["officer_ability"]["tags"],
  captainTags: Officer["captain_maneuver"]["tags"] = [],
): Officer {
  return {
    id,
    name: id,
    faction: "federation",
    synergy_groups: [],
    captain_maneuver: { text: `${id} captain`, tags: captainTags },
    officer_ability: { text: `${id} ability`, tags },
    bda_role: role,
    rank_curve: "linear",
    added_in_patch: "M90",
    source: "test",
  };
}

describe("crew optimizer", () => {
  it("throws the canonical unknown-officer error before filtering owned officers", async () => {
    const database = await loadOfficerDatabase(tinyOfficersPath);
    const baseRoster = await loadRoster(tinyRosterPath);
    const unknown = "definitely-not-real";
    const rosters: Roster[] = [
      {
        ...baseRoster,
        officers: [...baseRoster.officers, { id: unknown, owned: false }],
      },
      {
        ...baseRoster,
        officers: [...baseRoster.officers, { id: unknown, owned: true, level: 1, rank: 1, promotions: 0 }],
      },
    ];

    for (const roster of rosters) {
      assert.throws(
        () => optimizeCrew({ database, roster, task: { id: "unknown", name: "unknown", tag_weights: {}, synergy_bonus: 1 } }),
        (err: unknown) => err instanceof Error && err.message === formatUnknownOfficerError(unknown),
      );
    }
  });

  it("applies synergy bonus when a full group is present", async () => {
    const database = await loadOfficerDatabase(tinyOfficersPath);
    const baseRoster = await loadRoster(tinyRosterPath);
    const roster = withOwned(baseRoster, "spock", 45, 3, 2);

    const task: OptimizerTaskInput = {
      id: "pvp",
      name: "PVP",
      tag_weights: { pvp_damage: 2 },
      synergy_bonus: 7,
      slot_constraints: { captain: 1, bridge: 2, below_deck: 0 },
      constraints: { exclude_officers: [] },
    };

    const result = optimizeCrew({ database, roster, task, top: 1 });
    assert.equal(result.ranked_crews[0]?.score, 11);
    assert.deepEqual(result.ranked_crews[0]?.rationale.synergy_matches, [
      {
        group: "enterprise_crew",
        members: ["kirk", "spock"],
        bonus: 7,
      },
    ]);
  });

  it("enforces slot legality and degrades gracefully when roster is short", async () => {
    const database = await loadOfficerDatabase(tinyOfficersPath);
    const roster = {
      account: "tiny",
      last_updated: "2026-05-31T20:25:00Z",
      officers: [
        { id: "kirk", owned: true, level: 60, rank: 4, promotions: 3 },
        { id: "chen", owned: true, level: 28, rank: 2, promotions: 1 },
      ],
    } satisfies Roster;

    const task: OptimizerTaskInput = {
      id: "tight-slots",
      name: "tight-slots",
      tag_weights: {},
      synergy_bonus: 0,
      slot_constraints: { captain: 1, bridge: 2, below_deck: 0 },
      constraints: { exclude_officers: [] },
    };

    const result = optimizeCrew({ database, roster, task, top: 1 });
    const first = result.ranked_crews[0];
    assert.ok(first);
    assert.equal(first.crew.captain, "kirk");
    assert.deepEqual(first.crew.bridge, ["chen"]);
    assert.equal(first.completeness.missingSlots.bridge, 1);
  });

  it("returns deterministic rankings for identical inputs", async () => {
    const database = await loadOfficerDatabase(tinyOfficersPath);
    const roster = withOwned(await loadRoster(tinyRosterPath), "spock", 45, 3, 2);
    const task = await loadTask("mining-g3", tinyTaskDir);

    const runA = optimizeCrew({ database, roster, task, top: 3 });
    const runB = optimizeCrew({ database, roster, task, top: 3 });

    assert.deepEqual(runA, runB);
    assert.equal(JSON.stringify(runA), JSON.stringify(runB));
  });

  it("breaks ties predictably by lexicographic crew key", () => {
    const officers: Officer[] = [
      officer("cap", "captain", [], ["pvp_damage"]),
      officer("alpha", "officer", ["hostile_crit"]),
      officer("beta", "officer", ["hostile_crit"]),
      officer("gamma", "officer", ["hostile_crit"]),
    ];

    const database = {
      officers,
      byId: new Map(officers.map((entry) => [entry.id, entry])),
      getOfficerById: (id: string) => {
        const found = officers.find((entry) => entry.id === id);
        if (!found) throw new Error(`missing ${id}`);
        return found;
      },
    };

    const roster: Roster = {
      account: "tiny",
      last_updated: "2026-05-31T20:25:00Z",
      officers: [
        { id: "cap", owned: true, level: 50, rank: 3, promotions: 2 },
        { id: "alpha", owned: true, level: 20, rank: 2, promotions: 1 },
        { id: "beta", owned: true, level: 25, rank: 2, promotions: 1 },
        { id: "gamma", owned: true, level: 30, rank: 2, promotions: 1 },
      ],
    };

    const task: OptimizerTaskInput = {
      id: "tie",
      name: "tie",
      tag_weights: { hostile_crit: 1 },
      synergy_bonus: 0,
      slot_constraints: { captain: 1, bridge: 2, below_deck: 0 },
      constraints: { exclude_officers: [] },
    };

    const result = optimizeCrew({ database, roster, task, top: 3 });
    const keys = result.ranked_crews.map((crew) => [crew.crew.captain, ...crew.crew.bridge].sort().join("+"));
    assert.deepEqual(keys, ["alpha+beta+cap", "alpha+cap+gamma", "beta+cap+gamma"]);
  });

  it("handles an empty roster without throwing", async () => {
    const database = await loadOfficerDatabase(tinyOfficersPath);
    const roster: Roster = {
      account: "tiny",
      last_updated: "2026-05-31T20:25:00Z",
      officers: [],
    };

    const task = await loadTask("mining-g3", tinyTaskDir);
    const result = optimizeCrew({ database, roster, task, top: 1 });
    const first = result.ranked_crews[0];
    assert.ok(first);
    assert.equal(first.crew.captain, null);
    assert.deepEqual(first.crew.bridge, []);
    assert.equal(first.completeness.missingSlots.captain, 1);
    assert.equal(first.completeness.missingSlots.bridge, 2);
  });

  it("optimizes for hostile-grind against tiny world", async () => {
    await assertTinyTaskOptimization("hostile-grind", 13);
  });

  it("optimizes for armada-25 against tiny world", async () => {
    await assertTinyTaskOptimization("armada-25", 6);
  });

  it("optimizes for station-defense against tiny world", async () => {
    await assertTinyTaskOptimization("station-defense", 8);
  });

  it("matches exact ranked output for tiny fixture mining-g3", async () => {
    const database = await loadOfficerDatabase(tinyOfficersPath);
    const roster = await loadRoster(tinyRosterPath);
    const task = await loadTask("mining-g3", tinyTaskDir);

    const result = optimizeCrew({ database, roster, task, top: 1 });

    assert.deepEqual(result, {
      task_id: "mining-g3",
      ranked_crews: [
        {
          rank: 1,
          score: 0,
          crew: {
            captain: "kirk",
            bridge: ["chen"],
            below_deck: [],
          },
          completeness: {
            requiredSlots: { captain: 1, bridge: 2, below_deck: 0 },
            filledSlots: { captain: 1, bridge: 1, below_deck: 0 },
            missingSlots: { captain: 0, bridge: 1, below_deck: 0 },
          },
          rationale: {
            matched_tags: [],
            synergy_matches: [],
            faction_bonus: 0,
            captain_maneuver: "Morale grants crew-wide offensive momentum.",
            officer_abilities: [
              "Bridge survivability bonus against hostiles.",
              "Raises group damage while morale is active.",
            ],
          },
        },
      ],
    });
  });

  it("uses below_deck_ability when scoring below-deck slots and falls back to officer_ability otherwise", () => {
    const officers: Officer[] = [
      officer("cap", "captain", ["hostile_crit"], ["hostile_crit"]),
      officer("br1", "officer", ["hostile_mitigation"]),
      officer("br2", "officer", ["hostile_mitigation"]),
      {
        ...officer("bd-spec", "officer", ["mining_rate"]),
        below_deck_ability: { text: "Below-deck isolytic boost.", tags: ["isolytic_damage"] },
      },
      officer("bd-plain", "officer", ["isolytic_damage"]),
    ];
    const database: OfficerDatabase = {
      officers,
      byId: new Map(officers.map((o) => [o.id, o])),
      getOfficerById: (id) => {
        const found = officers.find((o) => o.id === id);
        if (!found) throw new Error(id);
        return found;
      },
    };
    const roster: Roster = {
      account: "bd-test",
      last_updated: "2026-12-06T00:00:00Z",
      officers: officers.map((o) => ({ id: o.id, owned: true as const, level: 30, rank: 5, promotions: 4 })),
    };

    const res = optimizeCrew({
      database,
      roster,
      task: {
        id: "bd-task",
        name: "Below Deck Task",
        tag_weights: { hostile_crit: 5, hostile_mitigation: 4, isolytic_damage: 10 },
        synergy_bonus: 0,
        slot_constraints: { captain: 1, bridge: 2, below_deck: 1 },
      },
      top: 1,
    });
    const best = res.ranked_crews[0]!;
    assert.equal(best.crew.captain, "cap");
    assert.deepEqual(best.crew.below_deck, ["bd-spec"]);
    assert.ok(best.rationale.matched_tags.some((m) => m.contributor === "bd-spec:below_deck_ability"));
    assert.ok(best.rationale.officer_abilities.includes("Below-deck isolytic boost."));
  });

  it("matches naive brute-force exactly across synergies, faction bonuses, negative weights, ties, and below-deck slots", () => {
    const factions: Officer["faction"][] = ["federation", "klingon", "romulan", "independent"];
    const tagPool: Officer["officer_ability"]["tags"][number][] = [
      "armada_damage",
      "armada_mitigation",
      "hostile_crit",
      "pvp_damage",
      "isolytic_damage",
    ];
    const officers: Officer[] = Array.from({ length: 18 }, (_, i) => ({
      id: `off-${String(i).padStart(2, "0")}`,
      name: `Officer ${i}`,
      faction: factions[i % factions.length]!,
      synergy_groups: i < 9 ? [`grp_${Math.floor(i / 3)}`] : i < 13 ? [`pair_${Math.floor((i - 9) / 2)}`] : [],
      captain_maneuver: { text: `cm ${i}`, tags: [tagPool[i % tagPool.length]!] },
      officer_ability: { text: `oa ${i}`, tags: [tagPool[(i + 1) % tagPool.length]!] },
      ...(i % 3 === 0 ? { below_deck_ability: { text: `bd ${i}`, tags: [tagPool[(i + 2) % tagPool.length]!] } } : {}),
      bda_role: i % 4 === 0 ? "captain" : i % 4 === 1 ? "either" : "officer",
      rank_curve: "linear",
      added_in_patch: "M91",
      source: "test",
    }));
    const database: OfficerDatabase = {
      officers,
      byId: new Map(officers.map((o) => [o.id, o])),
      getOfficerById: (id) => {
        const found = officers.find((o) => o.id === id);
        if (!found) throw new Error(id);
        return found;
      },
    };
    const roster: Roster = {
      account: "exact",
      last_updated: "2026-12-06T00:00:00Z",
      officers: officers.map((o, idx) => ({
        id: o.id,
        owned: true as const,
        level: 10 + (idx % 15),
        rank: 1 + (idx % 5),
        promotions: idx % 5,
      })),
    };

    const task: OptimizerTaskInput = {
      id: "exact-check",
      name: "Exact Check",
      tag_weights: { armada_damage: 7, armada_mitigation: 5, hostile_crit: 3, pvp_damage: -2, isolytic_damage: 6 },
      synergy_bonus: 8,
      faction_bonus: { federation: 4, klingon: 2, romulan: -1 },
      slot_constraints: { captain: 1, bridge: 2, below_deck: 1 },
    };

    // Naive reference brute-force over all legal (captain, bridge[2], below[1]) assignments.
    const levelById = new Map(roster.officers.map((e) => [e.id, e.owned ? e.level : 0]));
    const caps = officers.filter((o) => o.bda_role === "captain" || o.bda_role === "either");
    const brs = officers.filter((o) => o.bda_role === "officer" || o.bda_role === "either");
    const brute: Array<{ score: number; key: string; level: number; cap: string; bridge: string[]; below: string[] }> = [];

    for (const c of caps) {
      for (let i = 0; i < brs.length; i++) {
        const b1 = brs[i]!;
        if (b1.id === c.id) continue;
        for (let j = i + 1; j < brs.length; j++) {
          const b2 = brs[j]!;
          if (b2.id === c.id) continue;
          for (const bd of officers) {
            if (bd.id === c.id || bd.id === b1.id || bd.id === b2.id) continue;
            let score = 0;
            for (const t of [...c.captain_maneuver.tags, ...c.officer_ability.tags, ...b1.officer_ability.tags, ...b2.officer_ability.tags, ...(bd.below_deck_ability ?? bd.officer_ability).tags]) {
              score += task.tag_weights[t] ?? 0;
            }
            const members = [c, b1, b2, bd];
            const memberSet = new Set(members.map((m) => m.id));
            for (const group of new Set(members.flatMap((m) => m.synergy_groups))) {
              const allInGroup = officers.filter((o) => o.synergy_groups.includes(group)).map((o) => o.id);
              if (allInGroup.length >= 2 && allInGroup.every((id) => memberSet.has(id))) {
                score += task.synergy_bonus;
              }
            }
            if (members.every((m) => m.faction === c.faction)) {
              score += task.faction_bonus?.[c.faction] ?? 0;
            }
            const ids = [c.id, b1.id, b2.id, bd.id].sort();
            brute.push({
              score,
              key: ids.join("+"),
              level: ids.reduce((s, id) => s + (levelById.get(id) ?? 0), 0),
              cap: c.id,
              bridge: [b1.id, b2.id].sort(),
              below: [bd.id],
            });
          }
        }
      }
    }
    brute.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.key.localeCompare(b.key) || b.level - a.level));
    const expectedTop = brute.slice(0, 5);

    const actual = optimizeCrew({ database, roster, task, top: 5 });
    assert.deepEqual(
      actual.ranked_crews.map((r) => ({
        score: r.score,
        cap: r.crew.captain,
        bridge: r.crew.bridge,
        below: r.crew.below_deck,
      })),
      expectedTop.map((e) => ({ score: e.score, cap: e.cap, bridge: e.bridge, below: e.below })),
    );
  });

  it("preserves boundary-score ties during dominance reduction when joined crew keys invert individual ID order", () => {
    const tiedIds = Array.from({ length: 10 }, (_, i) => Array(i + 1).fill("a").join("-"));
    const officers: Officer[] = [
      officer("z", "captain", [], []),
      ...tiedIds.map((id) => officer(id, "officer", ["hostile_crit"])),
      officer("low-score-decoy", "officer", ["mining_rate"]),
    ];
    const database: OfficerDatabase = {
      officers,
      byId: new Map(officers.map((o) => [o.id, o])),
      getOfficerById: (id) => {
        const found = officers.find((o) => o.id === id);
        if (!found) throw new Error(id);
        return found;
      },
    };
    const roster: Roster = {
      account: "tie-boundary",
      last_updated: "2026-12-06T00:00:00Z",
      officers: officers.map((o) => ({ id: o.id, owned: true as const, level: 30, rank: 5, promotions: 4 })),
    };

    const result = optimizeCrew({
      database,
      roster,
      task: {
        id: "tie-boundary-task",
        name: "Tie Boundary Task",
        tag_weights: { hostile_crit: 5 },
        synergy_bonus: 0,
        slot_constraints: { captain: 1, bridge: 1, below_deck: 0 },
      },
      top: 1,
    });

    assert.equal(result.ranked_crews[0]?.crew.captain, "z");
    assert.deepEqual(result.ranked_crews[0]?.crew.bridge, ["a-a-a-a-a-a-a-a-a-a"]);
  });

  it("handles tie-heavy 225+ officer 5-slot rosters with zero synergy within bounded latency while preserving joined crew-key order", async () => {
    const database = await loadOfficerDatabase(path.join(process.cwd(), "data/crew/officers.json"));
    const equalScoreRoster: Roster = {
      account: "tie-heavy-large",
      last_updated: "2026-12-06T00:00:00Z",
      officers: database.officers.slice(0, 225).map((entry, idx) => ({
        id: entry.id,
        owned: true as const,
        level: 10 + (idx % 21),
        rank: 1 + (idx % 5),
        promotions: idx % 5,
      })),
    };

    const t0 = performance.now();
    const res = optimizeCrew({
      database,
      roster: equalScoreRoster,
      task: {
        id: "equal-score-5slot",
        name: "Equal Score 5-Slot",
        tag_weights: {},
        synergy_bonus: 0,
        slot_constraints: { captain: 1, bridge: 2, below_deck: 2 },
      },
      top: 3,
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.ranked_crews.length, 3);
    assert.equal(res.ranked_crews[0]?.score, 0);
    assertSlotLegal(database, res.ranked_crews[0]!);
    assert.ok(
      elapsedMs < 500,
      `expected tie-heavy 225-officer 5-slot search in < 500ms, took ${elapsedMs.toFixed(1)}ms`,
    );

    // Also verify hyphenated-prefix ties inside a 225-officer 5-slot equal-score roster.
    const hyphenIds = Array.from({ length: 10 }, (_, i) => Array(i + 1).fill("a").join("-"));
    const synthOfficers: Officer[] = [
      ...hyphenIds.map((id) => officer(id, "either", [])),
      ...Array.from({ length: 215 }, (_, i) => officer(`officer-${String(i).padStart(3, "0")}`, "either", [])),
    ];
    const synthDb: OfficerDatabase = {
      officers: synthOfficers,
      byId: new Map(synthOfficers.map((o) => [o.id, o])),
      getOfficerById: (id) => {
        const found = synthOfficers.find((o) => o.id === id);
        if (!found) throw new Error(id);
        return found;
      },
    };
    const synthRoster: Roster = {
      account: "tie-heavy-hyphen",
      last_updated: "2026-12-06T00:00:00Z",
      officers: synthOfficers.map((o) => ({ id: o.id, owned: true as const, level: 30, rank: 5, promotions: 4 })),
    };

    const tHyphen0 = performance.now();
    const hyphenRes = optimizeCrew({
      database: synthDb,
      roster: synthRoster,
      task: {
        id: "hyphen-5slot",
        name: "Hyphen 5-Slot",
        tag_weights: {},
        synergy_bonus: 0,
        slot_constraints: { captain: 1, bridge: 2, below_deck: 2 },
      },
      top: 1,
    });
    const hyphenElapsedMs = performance.now() - tHyphen0;

    const winnerIds = crewMemberIds(hyphenRes.ranked_crews[0]!).sort();
    // Under UTF-16 sorting followed by localeCompare on `.join("+")`, keeping the
    // 10-part ID first (`a-a-...-a+officer-000+...`) beats any crew containing a
    // shorter hyphenated prefix (e.g. 9-part) because the shorter prefix sorts before
    // the 10-part ID in UTF-16 and places `+` where the 10-part ID has `-`.
    assert.deepEqual(winnerIds, [
      "a-a-a-a-a-a-a-a-a-a",
      "officer-000",
      "officer-001",
      "officer-002",
      "officer-003",
    ]);
    assert.ok(
      hyphenElapsedMs < 500,
      `expected hyphenated 225-officer 5-slot tie search in < 500ms, took ${hyphenElapsedMs.toFixed(1)}ms`,
    );
  });

  it("does not award self-synergy when an officer repeats the same synergy_group entry", () => {
    const officers: Officer[] = [
      { ...officer("solo-cap", "captain", []), synergy_groups: ["solo", "solo"] },
      officer("wing-a", "officer", []),
      officer("wing-b", "officer", []),
    ];
    const database: OfficerDatabase = {
      officers,
      byId: new Map(officers.map((o) => [o.id, o])),
      getOfficerById: (id) => {
        const found = officers.find((o) => o.id === id);
        if (!found) throw new Error(id);
        return found;
      },
    };
    const roster: Roster = {
      account: "dup-group",
      last_updated: "2026-12-06T00:00:00Z",
      officers: officers.map((o) => ({ id: o.id, owned: true as const, level: 20, rank: 2, promotions: 1 })),
    };

    const res = optimizeCrew({
      database,
      roster,
      task: {
        id: "dup-group-task",
        name: "Dup Group Task",
        tag_weights: {},
        synergy_bonus: 10,
        slot_constraints: { captain: 1, bridge: 2, below_deck: 0 },
      },
      top: 1,
    });
    assert.equal(res.ranked_crews[0]?.score, 0);
    assert.deepEqual(res.ranked_crews[0]?.rationale.synergy_matches, []);
  });

  it("optimizes a realistic 220+ owned-officer roster within bounded latency across all tasks and below-deck slots", async () => {
    const database = await loadOfficerDatabase(path.join(process.cwd(), "data/crew/officers.json"));
    const tasks = await loadTaskDefinitions(path.join(process.cwd(), "data/crew/tasks"));
    assert.ok(database.officers.length >= 250);

    const largeRoster: Roster = {
      account: "large-perf",
      last_updated: "2026-12-06T00:00:00Z",
      officers: database.officers.slice(0, 225).map((entry, idx) => ({
        id: entry.id,
        owned: true as const,
        level: 10 + (idx % 21),
        rank: 1 + (idx % 5),
        promotions: idx % 5,
      })),
    };

    for (const task of tasks) {
      const t0 = performance.now();
      const first = optimizeCrew({ database, roster: largeRoster, task, top: 3 });
      const elapsedMs = performance.now() - t0;
      const second = optimizeCrew({ database, roster: largeRoster, task, top: 3 });

      assert.deepEqual(first, second, `non-deterministic output on ${task.id}`);
      assert.equal(first.ranked_crews.length, 3);
      for (const crew of first.ranked_crews) {
        assertSlotLegal(database, crew);
      }
      assert.ok(
        elapsedMs < 500,
        `expected ${task.id} on 225 owned officers to complete in < 500ms, took ${elapsedMs.toFixed(1)}ms`,
      );
    }

    const tBd0 = performance.now();
    const bdResult = optimizeCrew({
      database,
      roster: largeRoster,
      task: {
        id: "isolytic-below-deck",
        name: "Isolytic Below Deck",
        tag_weights: { isolytic_damage: 10, isolytic_mitigation: 6, hostile_crit: 4 },
        synergy_bonus: 5,
        slot_constraints: { captain: 1, bridge: 2, below_deck: 2 },
      },
      top: 3,
    });
    const bdElapsedMs = performance.now() - tBd0;
    assert.equal(bdResult.ranked_crews.length, 3);
    assertSlotLegal(database, bdResult.ranked_crews[0]!);
    assert.ok(
      bdElapsedMs < 500,
      `expected 5-slot optimization on 225 owned officers in < 500ms, took ${bdElapsedMs.toFixed(1)}ms`,
    );
  });
});
