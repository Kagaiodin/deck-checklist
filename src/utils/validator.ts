import type { Card, ErrorQueueItem, DeckToken, DeckAltPrinting, DeckExtraInfo } from "../types/index";
import { getFrontFaceName, isDualFace } from "./dualface";
import { pickUsdPrice } from "./deckCost";
import type { ScryfallUsdPrices } from "./deckCost";
import { scryfallGet, scryfallPost } from "./scryfallClient";

interface ScryfallCardFace {
  name: string;
  colors?: string[];
  type_line?: string;
}

interface ScryfallCard {
  id: string;
  name: string;
  colors?: string[];
  color_identity: string[];
  type_line: string;
  card_faces?: ScryfallCardFace[];
  set: string;
  rarity: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
  flavor_name?: string;
  prices?: ScryfallUsdPrices;
  all_parts?: Array<{
    object: "related_card";
    component: "token" | "meld_part" | "meld_result" | "combo_piece";
    name: string;
    type_line: string;
    uri: string;
  }>;
}

interface ScryfallNotFound {
  object: "error";
  details?: string;
}

interface ScryfallCollectionResponse {
  data: ScryfallCard[];
  not_found: { name: string }[];
}

const SCRYFALL_BATCH_SIZE = 75;

async function fetchFuzzy(name: string): Promise<ScryfallCard | null> {
  const res = await scryfallGet<ScryfallCard>(`/cards/named?fuzzy=${encodeURIComponent(name)}`);
  return res.ok ? res.body : null;
}

/** One /cards/collection batch. Throws on a failed batch, ScryfallBusyError included. */
async function fetchBatch<T>(identifiers: ({ name: string } | { id: string })[]): Promise<T> {
  const res = await scryfallPost<T>("/cards/collection", { identifiers });
  if (!res.ok || res.body === null) {
    // An error response carries Scryfall's error shape, not T.
    const err = res.body as ScryfallNotFound | null;
    throw new Error(err?.details ?? `Scryfall error ${res.status}`);
  }
  return res.body;
}

/**
 * Picks the color array to store on a Card.
 * - Dual-face cards: use the front face's colors (falls back to color_identity).
 * - Land cards: use color_identity so that e.g. Godless Shrine → ["W","B"].
 * - Everything else: use the card's own colors (falls back to color_identity).
 *
 * Exported for unit testing.
 */
export function pickCardColors(
  typeLine: string,
  colors: string[] | undefined,
  colorIdentity: string[],
  dual: boolean,
  frontFaceColors: string[] | undefined
): string[] {
  if (typeLine.includes("Land")) return colorIdentity;
  if (dual) return frontFaceColors ?? colorIdentity;
  return colors ?? colorIdentity;
}

function scryfallCardToCard(sc: ScryfallCard, quantity: number): Card {
  const dual = isDualFace(sc.card_faces);
  const colors = pickCardColors(
    sc.type_line,
    sc.colors,
    sc.color_identity,
    dual,
    dual ? sc.card_faces![0].colors : undefined
  );
  const typeLineSrc = dual ? (sc.card_faces![0].type_line ?? sc.type_line) : sc.type_line;
  const type = typeLineSrc.split("—")[0].trim();

  return {
    id: sc.id,
    name: dual ? getFrontFaceName(sc.name) : sc.name,
    quantity,
    acquired: false,
    color: colors,
    type,
    set: sc.set.toUpperCase(),
    rarity: sc.rarity,
    price: pickUsdPrice(sc.prices),
  };
}

export interface ValidationResult {
  cards: Card[];
  errors: ErrorQueueItem[];
}

export interface ValidationProgress {
  total: number;
  validated: number;
}

export async function validateDecklist(
  parsed: { count: number; name: string }[],
  onProgress?: (progress: ValidationProgress) => void
): Promise<ValidationResult> {
  const allCards: Card[] = [];
  const allErrors: ErrorQueueItem[] = [];

  const quantityMap = new Map<string, number>();
  for (const { count, name } of parsed) {
    quantityMap.set(name.toLowerCase(), (quantityMap.get(name.toLowerCase()) ?? 0) + count);
  }

  // Deduplicate: send each unique card name once, quantities are tracked in quantityMap
  const seen = new Set<string>();
  const identifiers: { name: string }[] = [];
  for (const { name } of parsed) {
    if (!seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      identifiers.push({ name });
    }
  }
  const total = identifiers.length;
  let validated = 0;

  for (let i = 0; i < identifiers.length; i += SCRYFALL_BATCH_SIZE) {
    const batch = identifiers.slice(i, i + SCRYFALL_BATCH_SIZE);
    const result = await fetchBatch<ScryfallCollectionResponse>(batch);

    for (const sc of result.data) {
      const matchName = isDualFace(sc.card_faces)
        ? getFrontFaceName(sc.name)
        : sc.name;
      const quantity = quantityMap.get(matchName.toLowerCase()) ?? 1;
      allCards.push(scryfallCardToCard(sc, quantity));
    }

    for (const nf of result.not_found) {
      const fuzzyCard = await fetchFuzzy(nf.name);
      if (fuzzyCard) {
        const quantity = quantityMap.get(nf.name.toLowerCase()) ?? 1;
        const card = scryfallCardToCard(fuzzyCard, quantity);
        card.inputName = nf.name;
        allCards.push(card);
      } else {
        allErrors.push({
          originalName: nf.name,
          searchName: nf.name,
          resolved: false,
          count: quantityMap.get(nf.name.toLowerCase()) ?? 1,
        });
      }
    }

    validated += batch.length;
    onProgress?.({ total, validated });
  }

  return { cards: allCards, errors: allErrors };
}

/** Tokens and alternate printings for a Deck's cards. Rejects if any batch fails. */
export async function enrichDeckExtraInfo(cards: Card[]): Promise<DeckExtraInfo> {
  const ids = cards.map(c => ({ id: c.id }));
  const batches: { id: string }[][] = [];
  for (let i = 0; i < ids.length; i += SCRYFALL_BATCH_SIZE) {
    batches.push(ids.slice(i, i + SCRYFALL_BATCH_SIZE));
  }

  const allResults: ScryfallCard[] = [];
  for (const batch of batches) {
    const data = await fetchBatch<{ data?: ScryfallCard[] }>(batch);
    allResults.push(...(data.data ?? []));
  }

  const tokenMap = new Map<string, DeckToken>();
  for (const card of allResults) {
    for (const part of card.all_parts ?? []) {
      if (part.component === "token") {
        const existing = tokenMap.get(part.name);
        if (existing) {
          if (!existing.createdBy.includes(card.name)) existing.createdBy.push(card.name);
        } else {
          tokenMap.set(part.name, { name: part.name, typeLine: part.type_line, createdBy: [card.name] });
        }
      }
    }
  }

  const altPrintings: DeckAltPrinting[] = allResults
    .filter(c => c.flavor_name)
    .map(c => ({
      cardName: c.name,
      setCode: c.set.toUpperCase(),
      altName: c.flavor_name!,
    }));

  return {
    tokens: Array.from(tokenMap.values()),
    altPrintings,
    enrichedAt: Date.now(),
  };
}
