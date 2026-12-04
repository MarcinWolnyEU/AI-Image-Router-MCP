/**
 * The default-shape questions for the image model: aspect ratio, resolution and quality. Only
 * what the model has is asked, an advertised list also offers "model default" (send nothing),
 * and list prices are shown beside the choices where the gateway publishes them.
 */
import { readFileSync } from 'node:fs';
import type prompts from 'prompts';
import { ASPECT_RATIOS_PATH } from './paths.js';
import type { AppConfig } from './schema.js';
import { lacksParameter, type Gateway, type OptionList } from '../gateways/types.js';
import { ask, log } from './wizardPrompt.js';

/** A chosen default (null = send nothing) and the list it came from (null = not advertised). */
export interface ShapeChoice {
  value: string | null;
  supported: string[] | null;
}

type PrevImage = AppConfig['image'] | null;

const MODEL_DEFAULT = '__model_default__';

/** `$0.03/image` for this choice, or '' when no price is published. */
const priceOf = (gw: Gateway, model: string, selection: { resolution?: string | null; quality?: string | null }): string =>
  gw.imagePriceLabel?.(model, selection) ?? '';

/**
 * The saved value to pre-select. "model default" (null) is only meaningful for the model it was
 * chosen for; a saved value carries over to another model when that one lists it.
 */
function savedChoice(prev: PrevImage, model: string, key: 'defaultAspectRatio' | 'defaultResolution'): string | null | undefined {
  if (!prev) return undefined;
  return prev.model === model ? prev[key] : (prev[key] ?? undefined);
}

/** Position of the choice to pre-select; `values.length` is the "model default" entry. */
function initialIndex(values: string[], previous: string | null | undefined, preferred: string | null): number {
  if (previous === null) return values.length;
  if (previous !== undefined && values.includes(previous)) return values.indexOf(previous);
  return preferred === null ? values.length : Math.max(0, values.indexOf(preferred));
}

/**
 * A select over an advertised list plus "model default". `previous`: `undefined` = nothing
 * saved (use `preferred`), null = "model default" was chosen.
 */
async function askAdvertised(
  message: string,
  values: string[],
  previous: string | null | undefined,
  preferred: string | null,
  title: (value: string) => string = (v) => v,
): Promise<string | null> {
  const choices: prompts.Choice[] = [
    ...values.map((v) => ({ title: title(v), value: v })),
    { title: 'model default (send nothing)', value: MODEL_DEFAULT },
  ];
  const initial = initialIndex(values, previous, preferred);
  const { value } = await ask<'value'>({ type: 'select', name: 'value', message, choices, initial });
  return value === MODEL_DEFAULT ? null : (value as string);
}

/** Choice titles with their price, only when the choices differ in it (a per-token rate is the same for all). */
function pricedTitles(values: string[], price: (value: string) => string): (value: string) => string {
  const differs = new Set(values.map(price)).size > 1;
  return (value) => (differs && price(value) ? `${value}  (${price(value)})` : value);
}

/** General presets, for a gateway that does not say what the model takes. */
async function askPresetRatio(initialValue: string | null): Promise<ShapeChoice> {
  const fallback = JSON.parse(readFileSync(ASPECT_RATIOS_PATH, 'utf8')) as {
    default: string;
    ratios: Array<{ value: string; label: string; description: string }>;
  };
  const wanted = initialValue && fallback.ratios.some((r) => r.value === initialValue) ? initialValue : fallback.default;
  const { value } = await ask<'value'>({
    type: 'select',
    name: 'value',
    message: 'Default aspect ratio (the gateway does not advertise its own, so these are general presets):',
    choices: fallback.ratios.map((r) => ({ title: `${r.value}: ${r.label}`, value: r.value, description: r.description })),
    initial: Math.max(0, fallback.ratios.findIndex((r) => r.value === wanted)),
  });
  return { value, supported: null };
}

/**
 * The values to offer. A generic fallback list (the record could not be read) must not cost the
 * user a saved value of this model that it happens not to name.
 */
function offeredValues(list: OptionList, prev: PrevImage, model: string, key: 'defaultAspectRatio' | 'defaultResolution'): string[] {
  const saved = prev?.model === model ? prev[key] : null;
  return list.source === 'fallback' && saved && !list.values.includes(saved) ? [...list.values, saved] : list.values;
}

async function chooseAspectRatio(gw: Gateway, model: string, prev: PrevImage): Promise<ShapeChoice> {
  const fromApi = gw.imageAspectRatios?.(model) ?? null;
  if (lacksParameter(fromApi)) {
    log(`  ${model} has no aspect-ratio parameter (it chooses the shape itself); skipping.`);
    return { value: null, supported: [] };
  }
  if (!fromApi || fromApi.values.length === 0) return askPresetRatio(prev?.defaultAspectRatio ?? null);
  const values = offeredValues(fromApi, prev, model, 'defaultAspectRatio');
  const preferred = values.includes('1:1') ? '1:1' : null;
  const previous = savedChoice(prev, model, 'defaultAspectRatio');
  const value = await askAdvertised('Default aspect ratio:', values, previous, preferred);
  return { value, supported: fromApi.values };
}

/** Free text, for a gateway that has a size field but advertises no values. */
export async function askCustomResolution(unit: 'image' | 'video', initialValue: string | null): Promise<ShapeChoice> {
  const { value } = await ask<'value'>({
    type: 'text',
    name: 'value',
    message:
      unit === 'image'
        ? 'Default resolution (custom, e.g. "1024x1024"; check your provider docs for the expected format):'
        : 'Default video resolution (e.g. "720p" or "1280x720"):',
    initial: initialValue ?? (unit === 'video' ? '720p' : '1024x1024'),
  });
  return { value: value || null, supported: null };
}

async function askListedResolution(gw: Gateway, model: string, list: OptionList, prev: PrevImage): Promise<ShapeChoice> {
  const previous = savedChoice(prev, model, 'defaultResolution');
  const title = pricedTitles(list.values, (resolution) => priceOf(gw, model, { resolution }));
  const values = offeredValues(list, prev, model, 'defaultResolution');
  const value = await askAdvertised('Default resolution (defaulting to the highest available):', values, previous, list.values.at(-1)!, title);
  return { value, supported: list.values };
}

async function chooseResolution(gw: Gateway, model: string, prev: PrevImage): Promise<ShapeChoice> {
  const fromApi = gw.imageResolutions?.(model) ?? null;
  if (lacksParameter(fromApi)) {
    log(`  ${model} has no resolution parameter, so it renders at its native full size; skipping.`);
    return { value: null, supported: [] };
  }
  if (fromApi && fromApi.values.length > 0) return askListedResolution(gw, model, fromApi, prev);
  if (!gw.capabilities.imageResolutionParam) return { value: null, supported: null }; // e.g. Mistral: no resolution param
  return askCustomResolution('image', prev?.defaultResolution ?? null);
}

/** Asked only for a model that advertises quality levels; unknown levels keep this model's saved one. */
async function chooseQuality(gw: Gateway, model: string, resolution: string | null, prev: PrevImage): Promise<string | null> {
  const saved = prev?.model === model ? prev.defaultQuality : undefined;
  const list = gw.imageQualityLevels?.(model);
  if (list === null) return saved ?? null;
  const levels = list?.values ?? [];
  if (levels.length === 0) return null;
  const title = pricedTitles(levels, (quality) => priceOf(gw, model, { resolution, quality }));
  return askAdvertised('Default quality:', levels, saved, null, title);
}

/** What the model takes, before the questions, so a skipped one does not look like an omission. */
export function printModelSummary(gw: Gateway, model: string): void {
  const references = gw.referenceSemantics?.(model);
  if (references === null) log('  Reference images: not supported (text-to-image only).');
  else if (references?.min) log(`  Reference images: REQUIRED, at least ${references.min} on every call (${references.native} references).`);
  else if (references?.max) log(`  Reference images: up to ${references.max} (${references.native} references).`);
  const price = priceOf(gw, model, {});
  if (price) log(`  List price: ${price}.`);
}

export async function askImageShape(
  gw: Gateway,
  model: string,
  prev: PrevImage,
): Promise<{ aspect: ShapeChoice; resolution: ShapeChoice; quality: string | null }> {
  const aspect = await chooseAspectRatio(gw, model, prev);
  const resolution = await chooseResolution(gw, model, prev);
  const quality = await chooseQuality(gw, model, resolution.value, prev);
  const price = priceOf(gw, model, { resolution: resolution.value, quality });
  if (price) log(`  List price with these defaults: ${price}.`);
  return { aspect, resolution, quality };
}
