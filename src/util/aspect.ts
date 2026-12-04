const RATIO_RE = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/;

/** Parse an aspect ratio string ("4:3", "16:9", "2.35:1", "9:19.5") to a w/h ratio; 1 for missing/unparseable. */
export function aspectRatioValue(ratio: string | null | undefined): number {
  if (!ratio) return 1;
  const m = RATIO_RE.exec(ratio.trim());
  if (!m) return 1;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return h > 0 ? w / h : 1;
}

/**
 * The ratio from `candidates` closest to `target` (w/h), compared on a log scale so 2:1 and
 * 1:2 are equally far from 1:1. Unparseable candidates ("auto") are skipped; null when none remain.
 */
export function nearestAspectRatio(target: number, candidates: readonly string[]): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (!RATIO_RE.test(c.trim())) continue; // "auto" etc.
    const dist = Math.abs(Math.log(aspectRatioValue(c) / target));
    if (dist < bestDist) [best, bestDist] = [c, dist];
  }
  return best;
}

/** Parse a model resolution option value ('1K', '1.5K', '512x512', '1024') to a pixel count (null if unknown). */
export function resolutionPixels(value: string): number | null {
  const v = value.toLowerCase();
  if (/^\d+x\d+$/.test(v)) return Number(v.split('x')[0]);
  const k = /^(\d+(?:\.\d+)?)k$/.exec(v);
  if (k) return Number(k[1]) * 1024;
  if (/^\d+$/.test(v)) return Number(v);
  return null;
}

/**
 * Choose a model resolution string whose pixel size is the smallest that is still
 * ≥ `targetPx` (so we always downscale, never upscale: the "closest allowed size
 * above it" rule). Falls back to the largest parseable size, then null (model
 * default) if nothing parses.
 */
export function pickGenerationResolution(values: string[], targetPx: number): string | null {
  const parsed = values.flatMap((value) => {
    const px = resolutionPixels(value);
    return px == null ? [] : [{ value, px }];
  });
  // Strict comparisons: on a tie the earlier option wins.
  const smallestAbove = firstBest(parsed.filter((o) => o.px >= targetPx), (a, b) => a.px < b.px);
  return (smallestAbove ?? firstBest(parsed, (a, b) => a.px > b.px))?.value ?? null;
}

/** The first item no later item beats (`better(candidate, current)` must be strict). */
function firstBest<T>(items: T[], better: (candidate: T, current: T) => boolean): T | undefined {
  return items.reduce<T | undefined>((current, candidate) => (current === undefined || better(candidate, current) ? candidate : current), undefined);
}
