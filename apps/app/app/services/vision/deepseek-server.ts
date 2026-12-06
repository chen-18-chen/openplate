/**
 * Server-side DeepSeek adapter — FORK ONLY, not upstream openplate.
 *
 * The browser POSTs the photo to the same-origin `/api/scan-deepseek`
 * proxy, which calls DeepSeek with the key from the server's `.env`.
 * That departs from upstream BYOK (key and photo never transit the
 * server); the departure was decided when the proxy was built, because
 * this fork's product is "users need no key, the server holds it".
 *
 * The proxy returns per-item protein/calorie RANGES; the app wants
 * per-100 g macros, so each range midpoint is divided by the item's
 * grams and scaled to 100 g. Carbs, fibre, sugars, polyols and fat are
 * not estimated by the proxy, so they are omitted (absent, not zero).
 * No token usage is reported by the proxy, so `usage` stays undefined
 * and no cost is fabricated downstream.
 */
import { z } from 'zod';

import type { PlateIdentification, PlateImageInput, ScanResultBase, VisionProvider } from './types';
import { VisionProviderError } from './types';
import type { IdentifiedFood } from './types';
import type { IntakeTaskDescriptor } from './task';

const SCAN_URL = '/api/scan-deepseek';

/**
 * The proxy's answer, parsed rather than asserted — its contents are a
 * model's JSON relayed by the fork's server route, so the shape is a
 * hope until it is parsed. `.catch(undefined)` on each member keeps a
 * malformed part (a food missing its grams, an unexpected hidden-items
 * list) from discarding the rest of the response, and a food item that
 * is not even an object degrades to an empty one, which the conversion
 * below drops for having no name.
 */
const ProxyFoodSchema = z.object({
  name: z.string().optional().catch(undefined),
  estimatedGrams: z.number().optional().catch(undefined),
  proteinLow: z.number().optional().catch(undefined),
  proteinHigh: z.number().optional().catch(undefined),
  caloriesLow: z.number().optional().catch(undefined),
  caloriesHigh: z.number().optional().catch(undefined),
  confidence: z.enum(['high', 'medium', 'low']).optional().catch(undefined),
  notes: z.string().optional().catch(undefined),
});

type ProxyFood = z.infer<typeof ProxyFoodSchema>;

const ProxyResponseSchema = z.object({
  foods: z.array(ProxyFoodSchema.catch({})).optional().catch(undefined),
  possibleHiddenItems: z.array(z.string()).optional().catch(undefined),
  error: z.string().optional().catch(undefined),
});

type ProxyResponse = z.infer<typeof ProxyResponseSchema>;

/** Midpoint of a low/high range, or null when either end is missing. */
function midpoint(low: number | undefined, high: number | undefined): number | null {
  return low === undefined || high === undefined ? null : (low + high) / 2;
}

/** The trimmed string, or null when it is absent or nothing but whitespace. */
function trimmedOrNull(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function toIdentifiedFood(raw: ProxyFood): IdentifiedFood | null {
  const name = trimmedOrNull(raw.name);
  const grams = raw.estimatedGrams;
  if (name === null || grams === undefined || grams <= 0) return null;
  const protein = midpoint(raw.proteinLow, raw.proteinHigh);
  const kcal = midpoint(raw.caloriesLow, raw.caloriesHigh);
  const notes = trimmedOrNull(raw.notes);
  return {
    name,
    estimatedGrams: grams,
    confidence: raw.confidence ?? 'medium',
    portionHint: notes ?? undefined,
    // Per-100 g from the range midpoints; a missing range leaves the
    // field absent rather than inventing a 0.
    macrosPer100g: {
      protein: protein === null ? undefined : (protein / grams) * 100,
      kcal: kcal === null ? undefined : (kcal / grams) * 100,
    },
    macroSource: 'estimated',
    // Only the English name: `FoodTranslations` is
    // `Partial<Record<LanguageCode, string>>` over the six app languages
    // (en, de, fr, it, es, tr), so the proxy's Chinese `nameZh` has no
    // typed home here and is dropped: a `zh` key would be dead data no
    // app language ever reads (a plain `{ zh: … }` literal fails
    // typecheck with TS2353). The proxy's `name` is already English.
    translations: { en: name },
  };
}

export function createDeepseekServerProvider(): VisionProvider {
  /**
   * One photo scan against the fork's proxy. It answers a plain
   * PlateIdentification rather than the interface's generic result:
   * the task descriptor is ignored on purpose (the prompt and the JSON
   * shape live server-side in the proxy, so there is no BYOK
   * prompt/schema to send and no task parse to run), and `runScan`
   * below bridges the result to the generic shape.
   */
  async function runPhotoScan(image: PlateImageInput): Promise<PlateIdentification> {
    const dataUrl = `data:${image.mimeType};base64,${image.base64}`;
    let response: Response;
    try {
      response = await fetch(SCAN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl }),
      });
    } catch {
      throw new VisionProviderError('Could not reach the scan service. Check your connection and try again.');
    }
    let payload: ProxyResponse;
    try {
      const parsed = ProxyResponseSchema.safeParse(await response.json());
      payload = parsed.success ? parsed.data : {};
    } catch {
      throw new VisionProviderError('The scan service returned an unreadable answer. Try again.');
    }
    if (!response.ok) {
      // Never forward the proxy's detail text: it can carry upstream
      // error bodies. The status is enough for the caller to classify.
      throw new VisionProviderError('The scan service could not read this photo. Try again.');
    }
    const foods = (payload.foods ?? [])
      .map((item) => toIdentifiedFood(item))
      .filter((food): food is IdentifiedFood => food !== null);
    if (foods.length === 0) {
      return { foods: [], unreadable: true, unreadableReason: 'No foods could be recognised in this photo.' };
    }
    const hidden = (payload.possibleHiddenItems ?? []).filter((item) => item.trim() !== '');
    return {
      foods,
      unreadable: false,
      // The hidden items were NOT counted in the totals, so they stay
      // visible here instead of being silently dropped (e.g. the
      // bibimbap's hidden fried egg, ~6 g protein).
      notes: hidden.length > 0 ? `可能被遮挡，未计入总数：${hidden.join('；')}` : undefined,
    };
  }

  return {
    // Generic, like the other adapters: the caller always passes the
    // photo task, so TResult is PlateIdentification at the only call
    // site, but the interface demands the generic shape.
    async runScan<TResult extends ScanResultBase>({
      image,
    }: {
      task: IntakeTaskDescriptor<TResult>;
      image: PlateImageInput;
    }): Promise<TResult> {
      const identification = await runPhotoScan(image);
      // SAFETY: this provider is only ever dispatched for the photo
      // task (see `./index.ts`), whose result type is
      // PlateIdentification, and `runTextIntake` below always throws,
      // so no other TResult can be requested from it; the value
      // returned is the complete PlateIdentification that
      // `runPhotoScan` just built and type-checked as one. The
      // intersection states exactly that overlap, the same single-
      // assertion shape `getProviderDefinition` uses in
      // `./registry.ts`.
      return identification as PlateIdentification & TResult;
    },
    async runTextIntake<TResult extends ScanResultBase>(): Promise<TResult> {
      throw new VisionProviderError('This scan service only reads photos. Type the meal instead, or connect a provider.');
    },
  };
}
