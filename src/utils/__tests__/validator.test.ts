import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { pickCardColors, validateDecklist, enrichDeckExtraInfo } from "../validator";
import { ScryfallBusyError } from "../scryfallClient";

// ── pickCardColors ────────────────────────────────────────────────────────────
//
// This is the core logic that decides which Scryfall color field to store on a
// Card. The rules are:
//   - Land cards       → color_identity  (covers shock/fetch/pathway lands; land check wins)
//   - Dual-face spells → front face colors (falls back to color_identity)
//   - Everything else  → colors          (falls back to color_identity)

describe("pickCardColors", () => {
  // ── Non-land spells ─────────────────────────────────────────────────────────

  it("returns colors for a non-land card", () => {
    expect(pickCardColors("Instant", ["R"], ["R"], false, undefined)).toEqual(["R"]);
  });

  it("falls back to color_identity when colors is undefined on a non-land", () => {
    expect(pickCardColors("Creature — Human", undefined, ["W", "B"], false, undefined)).toEqual(["W", "B"]);
  });

  it("returns empty array for a colorless artifact", () => {
    expect(pickCardColors("Artifact", [], [], false, undefined)).toEqual([]);
  });

  // ── Land cards ──────────────────────────────────────────────────────────────

  it("uses color_identity for a basic land (colors is [])", () => {
    // Plains: colors=[], color_identity=["W"]
    expect(pickCardColors("Basic Land — Plains", [], ["W"], false, undefined)).toEqual(["W"]);
  });

  it("uses color_identity for a shock land", () => {
    // Godless Shrine: colors=[], color_identity=["W","B"]
    expect(pickCardColors("Land — Plains Swamp", [], ["W", "B"], false, undefined)).toEqual(["W", "B"]);
  });

  it("uses color_identity for a fetch land", () => {
    // Scalding Tarn: colors=[], color_identity=["U","R"]
    expect(pickCardColors("Land", [], ["U", "R"], false, undefined)).toEqual(["U", "R"]);
  });

  it("returns empty array for a truly colorless land (e.g. Wastes)", () => {
    // Wastes: colors=[], color_identity=[]
    expect(pickCardColors("Basic Land", [], [], false, undefined)).toEqual([]);
  });

  it("returns empty array for Field of the Dead (colorless utility land)", () => {
    expect(pickCardColors("Land", [], [], false, undefined)).toEqual([]);
  });

  // ── Dual-face cards ─────────────────────────────────────────────────────────

  it("uses front face colors for a dual-face spell // land", () => {
    // Bala Ged Recovery // Bala Ged Sanctuary
    // Front: Sorcery, colors=["G"]; back: Land
    expect(pickCardColors("Sorcery\nLand", undefined, ["G"], true, ["G"])).toEqual(["G"]);
  });

  it("falls back to color_identity when front face colors is undefined on a dual-face", () => {
    expect(pickCardColors("Creature", undefined, ["U", "R"], true, undefined)).toEqual(["U", "R"]);
  });

  it("land check takes priority over dual-face for MDFC pathway lands", () => {
    // Barkchannel Pathway: front face colors=[] but color_identity=["G","U"]
    // Land rule wins so we get the full identity, not the empty front-face colors
    expect(pickCardColors("Land", undefined, ["G", "U"], true, [])).toEqual(["G", "U"]);
  });

  // ── Type line matching ───────────────────────────────────────────────────────

  it("treats 'Snow Land' as a land", () => {
    expect(pickCardColors("Snow Land — Forest", [], ["G"], false, undefined)).toEqual(["G"]);
  });

  it("treats 'Artifact Land' as a land", () => {
    // Darksteel Citadel: colors=[], color_identity=[]
    expect(pickCardColors("Artifact Land", [], [], false, undefined)).toEqual([]);
  });
});

// ── validateDecklist ──────────────────────────────────────────────────────────
//
// All Scryfall HTTP calls are stubbed via vi.stubGlobal so no network traffic.
// POST to /cards/collection = batch lookup
// GET  to /cards/named      = fuzzy fallback

type ScryfallCardFace = { name: string; colors?: string[]; type_line?: string };
type ScryfallCard = {
  id: string;
  name: string;
  colors?: string[];
  color_identity: string[];
  type_line: string;
  card_faces?: ScryfallCardFace[];
  set: string;
  rarity: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
  prices?: { usd?: string | null; usd_foil?: string | null };
  flavor_name?: string;
  all_parts?: { component: string; name: string; type_line: string }[];
};
type BatchResponse = { data: ScryfallCard[]; not_found: { name: string }[] };

function makeScryCard(
  overrides: Partial<ScryfallCard> & { id: string; name: string }
): ScryfallCard {
  return {
    colors: [],
    color_identity: [],
    type_line: "Instant",
    set: "ktk",
    rarity: "common",
    ...overrides,
  };
}

function mockFetch(batchResponse: BatchResponse, fuzzyCard?: ScryfallCard | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        return { ok: true, json: async () => batchResponse };
      }
      // GET /cards/named fuzzy lookup
      if (fuzzyCard == null) {
        return { ok: false, json: async () => ({ object: "error" }) };
      }
      return { ok: true, json: async () => fuzzyCard };
    })
  );
}

const tooMany = () => ({ ok: false, status: 429, headers: new Headers(), json: async () => ({}) });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("validateDecklist", () => {

  // ── Happy path ───────────────────────────────────────────────────────────────

  it("returns a Card for each found card", async () => {
    const sc = makeScryCard({ id: "abc", name: "Lightning Bolt", colors: ["R"] });
    mockFetch({ data: [sc], not_found: [] });

    const { cards, errors } = await validateDecklist([{ count: 4, name: "Lightning Bolt" }]);

    expect(errors).toHaveLength(0);
    expect(cards).toHaveLength(1);
    expect(cards[0].name).toBe("Lightning Bolt");
    expect(cards[0].quantity).toBe(4);
    expect(cards[0].id).toBe("abc");
    expect(cards[0].acquired).toBe(false);
  });

  it("captures the USD price on the Card", async () => {
    const sc = makeScryCard({ id: "abc", name: "Sol Ring", prices: { usd: "1.75", usd_foil: "4.00" } });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Sol Ring" }]);

    expect(cards[0].price).toBe(1.75);
  });

  it("leaves price undefined when Scryfall has no price", async () => {
    const sc = makeScryCard({ id: "abc", name: "Black Lotus", prices: { usd: null, usd_foil: null } });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Black Lotus" }]);

    expect(cards[0].price).toBeUndefined();
  });

  it("uppercases the set code", async () => {
    const sc = makeScryCard({ id: "x1", name: "Sol Ring", set: "ltr" });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Sol Ring" }]);
    expect(cards[0].set).toBe("LTR");
  });

  it("preserves rarity from Scryfall", async () => {
    const sc = makeScryCard({ id: "x1", name: "Rhystic Study", set: "pcy", rarity: "uncommon" });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Rhystic Study" }]);
    expect(cards[0].rarity).toBe("uncommon");
  });

  it("strips the subtype dash from the type_line", async () => {
    const sc = makeScryCard({ id: "x1", name: "Tarmogoyf", type_line: "Creature — Lhurgoyf" });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Tarmogoyf" }]);
    expect(cards[0].type).toBe("Creature");
  });

  it("stores colors for a colored spell", async () => {
    const sc = makeScryCard({
      id: "x1", name: "Counterspell",
      colors: ["U"], color_identity: ["U"], type_line: "Instant",
    });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 2, name: "Counterspell" }]);
    expect(cards[0].color).toEqual(["U"]);
  });

  it("uses color_identity for lands (shock land example)", async () => {
    const sc = makeScryCard({
      id: "x1", name: "Godless Shrine",
      colors: [], color_identity: ["W", "B"],
      type_line: "Land — Plains Swamp",
    });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Godless Shrine" }]);
    expect(cards[0].color).toEqual(["W", "B"]);
  });

  it("returns all found cards in one batch", async () => {
    const scCards = [
      makeScryCard({ id: "a", name: "Lightning Bolt", colors: ["R"] }),
      makeScryCard({ id: "b", name: "Counterspell",   colors: ["U"] }),
    ];
    mockFetch({ data: scCards, not_found: [] });

    const { cards, errors } = await validateDecklist([
      { count: 4, name: "Lightning Bolt" },
      { count: 4, name: "Counterspell"   },
    ]);

    expect(cards).toHaveLength(2);
    expect(errors).toHaveLength(0);
  });

  // ── Deduplication ────────────────────────────────────────────────────────────

  it("deduplicates the same card name and sums quantities", async () => {
    const sc = makeScryCard({ id: "x1", name: "Lightning Bolt", colors: ["R"] });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([
      { count: 2, name: "Lightning Bolt" },
      { count: 2, name: "Lightning Bolt" },
    ]);

    expect(cards).toHaveLength(1);
    expect(cards[0].quantity).toBe(4);
    // Only one batch request issued
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
  });

  it("is case-insensitive when deduplicating names", async () => {
    const sc = makeScryCard({ id: "x1", name: "Lightning Bolt", colors: ["R"] });
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([
      { count: 1, name: "lightning bolt" },
      { count: 3, name: "Lightning Bolt" },
    ]);

    expect(cards).toHaveLength(1);
    expect(cards[0].quantity).toBe(4);
  });

  // ── not_found fuzzy fallback ──────────────────────────────────────────────────

  it("resolves not_found cards via fuzzy lookup and sets inputName", async () => {
    const fuzzy = makeScryCard({ id: "fz1", name: "Lightning Bolt", colors: ["R"] });
    mockFetch({ data: [], not_found: [{ name: "Lightnin Bolt" }] }, fuzzy);

    const { cards, errors } = await validateDecklist([{ count: 1, name: "Lightnin Bolt" }]);

    expect(errors).toHaveLength(0);
    expect(cards).toHaveLength(1);
    expect(cards[0].name).toBe("Lightning Bolt");
    expect(cards[0].inputName).toBe("Lightnin Bolt");
  });

  it("adds an ErrorQueueItem when fuzzy lookup also fails", async () => {
    mockFetch({ data: [], not_found: [{ name: "Xyzzy Card" }] }, null);

    const { cards, errors } = await validateDecklist([{ count: 1, name: "Xyzzy Card" }]);

    expect(cards).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0].originalName).toBe("Xyzzy Card");
    expect(errors[0].searchName).toBe("Xyzzy Card");
    expect(errors[0].resolved).toBe(false);
  });

  it("records the Decklist count on a Deck error", async () => {
    mockFetch({ data: [], not_found: [{ name: "Xyzzy Card" }] }, null);

    const { errors } = await validateDecklist([{ count: 3, name: "Xyzzy Card" }, { count: 1, name: "xyzzy card" }]);

    expect(errors[0].count).toBe(4);
  });

  it("handles a mix of found, fuzzy-resolved, and unresolvable cards", async () => {
    const fuzzy = makeScryCard({ id: "fz1", name: "Counterspell", colors: ["U"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, opts?: RequestInit) => {
        if (opts?.method === "POST") {
          return {
            ok: true,
            json: async () => ({
              data:      [makeScryCard({ id: "a", name: "Lightning Bolt", colors: ["R"] })],
              not_found: [{ name: "Countersspell" }, { name: "Fake Card XYZ" }],
            }),
          };
        }
        // fuzzy: succeed for first call, fail for second
        const callCount = vi.mocked(globalThis.fetch).mock.calls.filter((c: unknown[]) => (c[1] as RequestInit | undefined)?.method !== "POST").length;
        if (callCount <= 1) return { ok: true, json: async () => fuzzy };
        return { ok: false, json: async () => ({ object: "error" }) };
      })
    );

    const { cards, errors } = await validateDecklist([
      { count: 4, name: "Lightning Bolt"   },
      { count: 2, name: "Countersspell"    },
      { count: 1, name: "Fake Card XYZ"    },
    ]);

    expect(cards).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(errors[0].originalName).toBe("Fake Card XYZ");
  });

  // ── Progress callback ─────────────────────────────────────────────────────────

  it("calls onProgress with running total and validated count", async () => {
    const sc = makeScryCard({ id: "x1", name: "Sol Ring" });
    mockFetch({ data: [sc], not_found: [] });

    const snapshots: { total: number; validated: number }[] = [];
    await validateDecklist([{ count: 1, name: "Sol Ring" }], p => snapshots.push({ ...p }));

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].total).toBe(1);
    expect(snapshots[0].validated).toBe(1);
  });

  // ── Dual-faced cards ──────────────────────────────────────────────────────────

  it("uses the front face name and colors for a DFC", async () => {
    const sc: ScryfallCard = {
      id: "dfc1",
      name: "Delver of Secrets // Insectile Aberration",
      type_line: "Creature — Human Wizard // Creature — Human Insect",
      colors: undefined,
      color_identity: ["U"],
      set: "isd",
      rarity: "common",
      card_faces: [
        { name: "Delver of Secrets",      colors: ["U"], type_line: "Creature — Human Wizard"  },
        { name: "Insectile Aberration",   colors: ["U"], type_line: "Creature — Human Insect" },
      ],
    };
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Delver of Secrets" }]);

    expect(cards[0].name).toBe("Delver of Secrets");
    expect(cards[0].color).toEqual(["U"]);
    expect(cards[0].type).toBe("Creature");
  });

  it("uses front face colors for a spell // land DFC (not color_identity)", async () => {
    const sc: ScryfallCard = {
      id: "dfc2",
      name: "Bala Ged Recovery // Bala Ged Sanctuary",
      type_line: "Sorcery // Land",
      colors: undefined,
      color_identity: ["G"],
      set: "znr",
      rarity: "uncommon",
      card_faces: [
        { name: "Bala Ged Recovery",  colors: ["G"], type_line: "Sorcery" },
        { name: "Bala Ged Sanctuary", colors: [],    type_line: "Land"    },
      ],
    };
    mockFetch({ data: [sc], not_found: [] });

    const { cards } = await validateDecklist([{ count: 1, name: "Bala Ged Recovery" }]);

    expect(cards[0].name).toBe("Bala Ged Recovery");
    expect(cards[0].color).toEqual(["G"]);
    expect(cards[0].type).toBe("Sorcery");
  });

  // ── Error responses ───────────────────────────────────────────────────────────

  it("throws when Scryfall collection endpoint returns non-ok with details", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        return { ok: false, status: 400, json: async () => ({ object: "error", details: "Service unavailable" }) };
      }
      return { ok: false };
    }));

    await expect(
      validateDecklist([{ count: 1, name: "Lightning Bolt" }])
    ).rejects.toThrow("Service unavailable");
  });

  it("falls back to a generic error message when Scryfall details is absent", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return { ok: false };
    }));

    await expect(
      validateDecklist([{ count: 1, name: "Lightning Bolt" }])
    ).rejects.toThrow("Scryfall error 503");
  });

  it("rejects with a busy error when Scryfall refuses twice", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(async () => tooMany()));
      const settled = expect(validateDecklist([{ count: 1, name: "Lightning Bolt" }])).rejects.toThrow(
        "Scryfall is busy, try again shortly",
      );
      await vi.advanceTimersByTimeAsync(31_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  // ── Edge cases ────────────────────────────────────────────────────────────────

  it("returns empty results without calling fetch for an empty input list", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const { cards, errors } = await validateDecklist([]);
    expect(cards).toHaveLength(0);
    expect(errors).toHaveLength(0);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  // ── Multi-batch rate-limit ─────────────────────────────────────────────────────
  //
  // When there are more than SCRYFALL_BATCH_SIZE (75) unique card names, the batches go out
  // separately; the Scryfall client spaces them. Fake timers skip that wait.

  it("sends one batch per SCRYFALL_BATCH_SIZE cards", async () => {
    vi.useFakeTimers();
    try {
      // 76 unique cards → batch 1 (cards 0-74) + setTimeout + batch 2 (card 75)
      const batch1 = Array.from({ length: 75 }, (_, i) =>
        makeScryCard({ id: `c${i}`, name: `Card ${i}` })
      );
      const batch2 = [makeScryCard({ id: "c75", name: "Card 75" })];

      vi.stubGlobal(
        "fetch",
        vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: batch1, not_found: [] }),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: batch2, not_found: [] }),
          })
      );

      const input = Array.from({ length: 76 }, (_, i) => ({ count: 1, name: `Card ${i}` }));
      const promise = validateDecklist(input);

      // Run past the client's pacing gap (and flush all resulting microtasks)
      await vi.runAllTimersAsync();

      const { cards, errors } = await promise;

      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(2);
      expect(cards).toHaveLength(76);
      expect(errors).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── enrichDeckExtraInfo ───────────────────────────────────────────────────────

describe("enrichDeckExtraInfo", () => {
  const card = (id: string) => ({
    id, name: id, quantity: 1, acquired: false, color: [], type: "Instant",
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it("collects tokens and merges createdBy across cards", async () => {
    const a = {
      ...makeScryCard({ id: "a", name: "Card A" }),
      all_parts: [{ component: "token", name: "Goblin", type_line: "Token Creature — Goblin" }],
    };
    const b = {
      ...makeScryCard({ id: "b", name: "Card B" }),
      all_parts: [
        { component: "token", name: "Goblin", type_line: "Token Creature — Goblin" },
        { component: "combo_piece", name: "Other", type_line: "x" },
      ],
    };
    mockFetch({ data: [a, b] as ScryfallCard[], not_found: [] });

    const info = await enrichDeckExtraInfo([card("a"), card("b")]);

    expect(info.tokens).toEqual([
      { name: "Goblin", typeLine: "Token Creature — Goblin", createdBy: ["Card A", "Card B"] },
    ]);
  });

  it("does not duplicate a creator name for the same token", async () => {
    const a = {
      ...makeScryCard({ id: "a", name: "Card A" }),
      all_parts: [
        { component: "token", name: "Treasure", type_line: "Token Artifact" },
        { component: "token", name: "Treasure", type_line: "Token Artifact" },
      ],
    };
    mockFetch({ data: [a] as ScryfallCard[], not_found: [] });

    const info = await enrichDeckExtraInfo([card("a")]);
    expect(info.tokens[0].createdBy).toEqual(["Card A"]);
  });

  it("records alternate printings that have a flavor name", async () => {
    const a = makeScryCard({ id: "a", name: "Card A", set: "spm", flavor_name: "Spidey" });
    const b = makeScryCard({ id: "b", name: "Card B" });
    mockFetch({ data: [a, b], not_found: [] });

    const info = await enrichDeckExtraInfo([card("a"), card("b")]);
    expect(info.altPrintings).toEqual([{ cardName: "Card A", setCode: "SPM", altName: "Spidey" }]);
    expect(typeof info.enrichedAt).toBe("number");
  });

  it("rejects when a batch fails instead of returning partial extras", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    await expect(enrichDeckExtraInfo([card("a")])).rejects.toThrow("Scryfall error 500");
  });

  it("rejects with a busy error when Scryfall refuses twice", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(async () => tooMany()));
      const settled = expect(enrichDeckExtraInfo([card("a")])).rejects.toThrow(ScryfallBusyError);
      await vi.advanceTimersByTimeAsync(31_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});
