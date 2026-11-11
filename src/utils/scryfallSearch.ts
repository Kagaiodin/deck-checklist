import type { Finish } from "../types/trade";
import type { ScryfallPrices } from "./tradePricing";
import { scryfallGet, scryfallPost, ScryfallBusyError } from "./scryfallClient";

const BATCH_SIZE = 75;

interface ScryfallImageUris { small?: string; normal?: string }

interface ScryfallPrintingRaw {
  id: string;
  name: string;
  set: string;
  set_name: string;
  collector_number: string;
  finishes?: Finish[];
  prices?: ScryfallPrices;
  image_uris?: ScryfallImageUris;
  card_faces?: { image_uris?: ScryfallImageUris }[];
}

/** A Scryfall search result (not a Collection Printing; see GLOSSARY.md). */
export interface ScryfallPrinting {
  scryfallId: string;
  name: string;
  set: string;
  setName: string;
  collectorNumber: string;
  finishes: Finish[];
  imageUrl?: string;
  prices: ScryfallPrices;
}

export function toScryfallPrinting(raw: ScryfallPrintingRaw): ScryfallPrinting {
  const img = raw.image_uris ?? raw.card_faces?.[0]?.image_uris;
  return {
    scryfallId: raw.id,
    name: raw.name,
    set: raw.set,
    setName: raw.set_name,
    collectorNumber: raw.collector_number,
    finishes: raw.finishes?.length ? raw.finishes : ["nonfoil"],
    imageUrl: img?.small ?? img?.normal,
    prices: raw.prices ?? {},
  };
}

/**
 * Card-name autocomplete. Empty for short input; empty on any Scryfall failure, busy included
 * (best-effort UI). An abort still rejects, so a stale query can be told apart from "no match".
 */
export async function autocomplete(query: string, signal?: AbortSignal): Promise<string[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  let res;
  try {
    res = await scryfallGet(`/cards/autocomplete?q=${encodeURIComponent(q)}`, { signal });
  } catch (e) {
    if (e instanceof ScryfallBusyError) return [];
    throw e;
  }
  if (!res.ok) return [];
  return (res.body as { data?: string[] } | null)?.data ?? [];
}

/** Every printing of an exact card name, newest first. Empty when nothing matches (Scryfall 404). */
export async function searchPrintings(name: string, signal?: AbortSignal): Promise<ScryfallPrinting[]> {
  const q = encodeURIComponent(`!"${name.replace(/"/g, "")}"`);
  const res = await scryfallGet(`/cards/search?q=${q}&unique=prints&order=released`, { signal });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Scryfall error ${res.status}`);
  return ((res.body as { data?: ScryfallPrintingRaw[] } | null)?.data ?? []).map(toScryfallPrinting);
}

export interface PriceLookup {
  /** scryfallId when known, otherwise set + collector number (share-link cards carry no id). */
  scryfallId?: string;
  set: string;
  collectorNumber: string;
}

export const priceKey = (l: PriceLookup) => l.scryfallId || `${l.set.toLowerCase()}:${l.collectorNumber}`;

/**
 * Batch-fetches current prices via POST /cards/collection, 75 per request.
 * Returns a map keyed by `priceKey`. Batches that fail are simply absent from the map so the
 * caller can leave the prior price and mark those rows stale. Rejects with ScryfallBusyError when
 * Scryfall refuses a batch twice; the batches already fetched are dropped then.
 */
export async function fetchPrices(lookups: PriceLookup[]): Promise<Map<string, ScryfallPrinting>> {
  const out = new Map<string, ScryfallPrinting>();
  for (let i = 0; i < lookups.length; i += BATCH_SIZE) {
    const chunk = lookups.slice(i, i + BATCH_SIZE);
    try {
      const res = await scryfallPost("/cards/collection", {
        identifiers: chunk.map((l) =>
          l.scryfallId ? { id: l.scryfallId } : { set: l.set.toLowerCase(), collector_number: l.collectorNumber }
        ),
      });
      if (!res.ok) continue;
      for (const raw of (res.body as { data?: ScryfallPrintingRaw[] } | null)?.data ?? []) {
        const p = toScryfallPrinting(raw);
        out.set(p.scryfallId, p);
        out.set(`${p.set.toLowerCase()}:${p.collectorNumber}`, p);
      }
    } catch (e) {
      if (e instanceof ScryfallBusyError) throw e;
      /* leave this batch absent */
    }
  }
  return out;
}
