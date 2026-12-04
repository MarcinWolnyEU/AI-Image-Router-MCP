/**
 * OpenRouter Image API list prices (`endpoints[].pricing[]`) turned into one short label for a
 * given resolution/quality choice. PURE; used by the wizard, the tool schema and `health_status`
 * so a costly default is visible before it is billed.
 */

import { resolutionPixels } from '../util/aspect.js';

export interface PriceRow {
  billable: string;
  unit: string;
  cost_usd: number;
  /** `2k`, `low_1.5k`, `high_resolution`, … (provider-specific). */
  variant?: string;
}

export interface PriceSelection {
  resolution?: string | null;
  quality?: string | null;
}

/** The variant spellings that name a quality and/or a resolution tier (`high_2.5k`, `4k`, `768`). */
const TIER_VARIANT = /^(?:(low|medium|high)_)?(\d+(?:\.\d+)?k|\d{3,4})$/;

const usd = (n: number): string => `$${Number(n.toFixed(4))}`;

function range(costs: number[]): string {
  const low = Math.min(...costs);
  const high = Math.max(...costs);
  return low === high ? usd(low) : `${usd(low)}–${usd(high)}`;
}

/** Does a tiered row apply to the selection? An unset choice leaves every value of it open. */
function variantApplies(variant: string, sel: PriceSelection): boolean {
  const [, quality, tier] = TIER_VARIANT.exec(variant) ?? [];
  const tierFits = !sel.resolution || tier === sel.resolution.toLowerCase();
  const qualityFits = !sel.quality || !quality || quality === sel.quality;
  return tierFits && qualityFits;
}

/**
 * Is the untiered base the price of this tier? Only below every tier that has a row of its own: a
 * larger tier without one may cost anything.
 */
function baseCovers(variants: PriceRow[], resolution: string): boolean {
  const wanted = resolutionPixels(resolution);
  return variants.every((r) => wanted != null && wanted < (resolutionPixels(TIER_VARIANT.exec(r.variant!)![2]!) ?? 0));
}

/**
 * Rows that price the selection: the matching tier rows, else the untiered base (which stays in
 * the range while the resolution is open: it prices the smallest tier). When the mapping is
 * unknown (a variant like `high_resolution`, a tier with no row) every row stays in the range.
 */
function rowsFor(rows: PriceRow[], sel: PriceSelection): PriceRow[] {
  const variants = rows.filter((r) => r.variant);
  if (variants.some((r) => !TIER_VARIANT.test(r.variant!))) return rows;
  const matching = variants.filter((r) => variantApplies(r.variant!, sel));
  const base = rows.filter((r) => !r.variant);
  let picked = [...base, ...matching];
  if (sel.resolution) picked = matching.length > 0 ? matching : baseCovers(variants, sel.resolution) ? base : [];
  return picked.length > 0 ? picked : rows;
}

/** Rows come from the API or the cache file: anything that is not a priced row is skipped. */
function validRows(pricing: PriceRow[]): PriceRow[] {
  return pricing.filter((r) => typeof r?.billable === 'string' && Number.isFinite(r.cost_usd) && (r.variant === undefined || typeof r.variant === 'string'));
}

const REFERENCE_UNITS: Record<string, string> = { image: 'reference image', megapixel: 'reference megapixel', request: 'request with references' };

/** The charge for reference inputs, which comes on top of the output price. */
function referenceCharge(rows: PriceRow[], sel: PriceSelection): string | null {
  const charged = rows.filter((r) => (r.billable === 'input_image' || r.billable === 'input_reference') && Object.hasOwn(REFERENCE_UNITS, r.unit) && r.cost_usd > 0);
  if (charged.length === 0) return null;
  return `plus ${range(rowsFor(charged, sel).map((r) => r.cost_usd))} per ${REFERENCE_UNITS[charged[0]!.unit]}`;
}

/** `$0.015/image`, `$0.07 per megapixel`, or the per-token rate; null when nothing is published. */
function outputPrice(rows: PriceRow[], sel: PriceSelection): string | null {
  const output = rows.filter((r) => r.billable === 'output_image' && r.cost_usd > 0);
  const perImage = output.filter((r) => r.unit === 'image');
  if (perImage.length > 0) return `${range(rowsFor(perImage, sel).map((r) => r.cost_usd))}/image`;
  const perMegapixel = output.filter((r) => r.unit === 'megapixel');
  if (perMegapixel.length > 0) return `${range(perMegapixel.map((r) => r.cost_usd))} per megapixel`;
  const perToken = output.filter((r) => r.unit === 'token');
  if (perToken.length > 0) return `${range(perToken.map((r) => r.cost_usd * 1e6))} per 1M output tokens, no per-image price published`;
  return null;
}

/** The output price, plus any per-reference charge; null when no output price is published. */
export function imagePriceLabel(pricing: PriceRow[], sel: PriceSelection = {}): string | null {
  const rows = validRows(pricing);
  const output = outputPrice(rows, sel);
  if (!output) return null;
  const references = referenceCharge(rows, sel);
  return references ? `${output}, ${references}` : output;
}
