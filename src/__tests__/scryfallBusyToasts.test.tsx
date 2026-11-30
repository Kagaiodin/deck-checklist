import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderApp } from "../test/renderApp";
import { DECKS_KEY } from "../store/storageKeys";
import { ScryfallBusyError } from "../utils/scryfallClient";
import type { Card, Deck } from "../types/index";

// App-level: the background Scryfall work a deck triggers (price refresh, Extra info) says so
// when it fails, instead of failing silently.

const refreshDeckPrices = vi.hoisted(() => vi.fn());
vi.mock("../utils/deckCost", async importOriginal => ({
  ...(await importOriginal<typeof import("../utils/deckCost")>()),
  refreshDeckPrices,
}));

const enrichDeckExtraInfo = vi.hoisted(() => vi.fn());
vi.mock("../utils/validator", async importOriginal => ({
  ...(await importOriginal<typeof import("../utils/validator")>()),
  validateDecklist: vi.fn(async (parsed: { count: number; name: string }[]) => ({
    cards: parsed.map((p): Card => ({ id: p.name, name: p.name, quantity: p.count, acquired: false, color: [], type: "Artifact" })),
    errors: [],
  })),
  enrichDeckExtraInfo,
}));

const card = (name: string): Card => ({ id: name, name, quantity: 1, acquired: false, color: [], type: "Instant" });

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  refreshDeckPrices.mockReset().mockResolvedValue({ prices: {}, ok: false, busy: false });
  enrichDeckExtraInfo.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); });

async function importDeck() {
  const user = userEvent.setup();
  await user.click(screen.getByTitle("New deck"));
  await user.type(screen.getByPlaceholderText(/4 Lightning Bolt/), "1 Sol Ring");
  await user.click(screen.getByRole("button", { name: "Import & Validate" }));
}

describe("background Scryfall failures", () => {
  it("says Scryfall is busy when a deck's price refresh is refused", async () => {
    refreshDeckPrices.mockResolvedValue({ prices: {}, ok: false, busy: true });
    // No pricesUpdatedAt, so opening the deck refreshes its prices.
    const deck: Deck = { id: "d1", name: "Burn", cards: [card("Sol Ring")], createdAt: 1 };
    renderApp({ storage: { [DECKS_KEY]: JSON.stringify([deck]) } });
    await userEvent.setup().click(screen.getAllByText("Burn")[0]);
    expect(await screen.findByText("Scryfall is busy, try again shortly")).toBeInTheDocument();
  });

  it("says Scryfall is busy when loading a new deck's Extra info is refused", async () => {
    enrichDeckExtraInfo.mockRejectedValue(new ScryfallBusyError());
    renderApp();
    await importDeck();
    expect(await screen.findByText("Scryfall is busy, try again shortly")).toBeInTheDocument();
  });

  it("says the Extra info didn't load when the lookup fails for another reason", async () => {
    enrichDeckExtraInfo.mockRejectedValue(new Error("Scryfall error 500"));
    renderApp();
    await importDeck();
    expect(await screen.findByText("Couldn't load Extra Info")).toBeInTheDocument();
  });
});
