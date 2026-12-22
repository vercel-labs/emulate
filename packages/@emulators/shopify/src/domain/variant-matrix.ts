import type { ShopifyProductOption, ShopifyProductOptionValue, ShopifyVariant } from "../store/entities.js";

export interface SelectedOptionInput {
  name: string;
  value: string;
}

export interface VariantMatchOptions {
  ignoreUnknownOptions?: boolean | null;
  caseInsensitiveMatch?: boolean | null;
}

/**
 * Encodes option-value index tuples into Shopify's v1_ encoded variant string,
 * matching @shopify/hydrogen's decodeV1EncodedVariant parser.
 */
export function encodeVariantCombinations(tuples: readonly (readonly number[])[]): string | null {
  if (tuples.length === 0) return null;

  const uniqueMap = new Map<string, readonly number[]>();
  for (const t of tuples) {
    if (t.length === 0) continue;
    uniqueMap.set(t.join(":"), t);
  }
  const sorted = Array.from(uniqueMap.values()).sort((a, b) => {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (a[i]! !== b[i]!) return a[i]! - b[i]!;
    }
    return a.length - b.length;
  });

  if (sorted.length === 0) return null;
  const depth = sorted[0]!.length;

  function encodeRangeList(nums: number[]): string {
    const unique = Array.from(new Set(nums)).sort((a, b) => a - b);
    const parts: string[] = [];
    let i = 0;
    while (i < unique.length) {
      const start = unique[i]!;
      let end = start;
      while (i + 1 < unique.length && unique[i + 1]! === end + 1) {
        i++;
        end = unique[i]!;
      }
      if (end > start) {
        parts.push(`${start}-${end}`);
      } else {
        parts.push(String(start));
      }
      i++;
    }
    return parts.join(" ");
  }

  function encodeLevel(group: readonly (readonly number[])[], level: number): string {
    if (level === depth - 1) {
      return encodeRangeList(group.map((t) => t[level]!));
    }

    const buckets = new Map<number, (readonly number[])[]>();
    for (const tuple of group) {
      const key = tuple[level]!;
      let arr = buckets.get(key);
      if (!arr) {
        arr = [];
        buckets.set(key, arr);
      }
      arr.push(tuple);
    }

    const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
    let out = "";
    for (const key of keys) {
      const child = encodeLevel(buckets.get(key)!, level + 1);
      out += `${key}:${child},`;
    }
    return out;
  }

  return `v1_${encodeLevel(sorted, 0)}`;
}

export interface VariantMatrix {
  options: ShopifyProductOption[];
  variants: ShopifyVariant[];
  optionValuesByOptionId: Map<number, ShopifyProductOptionValue[]>;
  selectedOptionsForVariant(variant: ShopifyVariant): Array<{ name: string; value: string }>;
  encodedVariantExistence: string | null;
  encodedVariantAvailability: string | null;
  firstSelectableVariantForValue(optionValueId: number): ShopifyVariant | null;
  variantBySelectedOptions(
    selectedOptions: readonly SelectedOptionInput[],
    opts?: VariantMatchOptions,
  ): ShopifyVariant | null;
  selectedOrFirstAvailableVariant(
    selectedOptions?: readonly SelectedOptionInput[] | null,
    opts?: VariantMatchOptions,
  ): ShopifyVariant | null;
  adjacentVariants(
    selectedOptions?: readonly SelectedOptionInput[] | null,
    opts?: VariantMatchOptions,
  ): ShopifyVariant[];
}

/** Orders option-value position tuples so the lowest-position values come first, option by option. */
function comparePositionTuples(a: readonly number[], b: readonly number[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

export function buildVariantMatrix(
  rawOptions: readonly ShopifyProductOption[],
  rawOptionValues: readonly ShopifyProductOptionValue[],
  rawVariants: readonly ShopifyVariant[],
  isVariantAvailable: (variant: ShopifyVariant) => boolean,
): VariantMatrix {
  const options = [...rawOptions].sort((a, b) => a.position - b.position || a.id - b.id);
  const variants = [...rawVariants].sort((a, b) => a.position - b.position || a.id - b.id);

  const optionValuesByOptionId = new Map<number, ShopifyProductOptionValue[]>();
  const valueById = new Map<number, ShopifyProductOptionValue>();
  const valueIndexById = new Map<number, number>();

  for (const opt of options) {
    const vals = rawOptionValues
      .filter((v) => v.option_id === opt.id)
      .sort((a, b) => a.position - b.position || a.id - b.id);
    optionValuesByOptionId.set(opt.id, vals);
    vals.forEach((v, idx) => {
      valueById.set(v.id, v);
      valueIndexById.set(v.id, idx);
    });
  }

  function tupleForVariant(variant: ShopifyVariant): number[] | null {
    if (options.length === 0) return null;
    if (variant.option_value_ids.length !== options.length) return null;
    const tuple: number[] = [];
    for (let i = 0; i < options.length; i++) {
      const idx = valueIndexById.get(variant.option_value_ids[i]!);
      if (idx === undefined) return null;
      tuple.push(idx);
    }
    return tuple;
  }

  const existenceTuples: number[][] = [];
  const availabilityTuples: number[][] = [];
  for (const variant of variants) {
    const tuple = tupleForVariant(variant);
    if (!tuple) continue;
    existenceTuples.push(tuple);
    if (isVariantAvailable(variant)) {
      availabilityTuples.push(tuple);
    }
  }

  const encodedVariantExistence = encodeVariantCombinations(existenceTuples);
  const encodedVariantAvailability = encodeVariantCombinations(availabilityTuples);

  function selectedOptionsForVariant(variant: ShopifyVariant): Array<{ name: string; value: string }> {
    const result: Array<{ name: string; value: string }> = [];
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      const val = valueById.get(variant.option_value_ids[i]!);
      if (val) {
        result.push({ name: opt.name, value: val.name });
      }
    }
    return result;
  }

  /**
   * The variant that combines this option value with the lowest-position option values for the
   * other options, per the Storefront ProductOptionValue.firstSelectableVariant contract. Option
   * value positions decide the result, so it never depends on variant positions or availability.
   */
  function firstSelectableVariantForValue(optionValueId: number): ShopifyVariant | null {
    let best: ShopifyVariant | null = null;
    let bestTuple: number[] | null = null;
    for (const variant of variants) {
      if (!variant.option_value_ids.includes(optionValueId)) continue;
      const tuple = tupleForVariant(variant);
      if (!tuple) {
        best ??= variant;
        continue;
      }
      if (!bestTuple || comparePositionTuples(tuple, bestTuple) < 0) {
        best = variant;
        bestTuple = tuple;
      }
    }
    return best;
  }

  function normalizeSelection(
    selectedOptions: readonly SelectedOptionInput[],
    opts: VariantMatchOptions = {},
  ): { map: Map<number, string>; unknown: boolean } {
    const caseInsensitive = Boolean(opts.caseInsensitiveMatch);
    const ignoreUnknown = opts.ignoreUnknownOptions ?? false;
    const optionByName = new Map<string, ShopifyProductOption>();
    for (const opt of options) {
      optionByName.set(caseInsensitive ? opt.name.toLowerCase() : opt.name, opt);
    }

    const map = new Map<number, string>();
    let unknown = false;
    for (const sel of selectedOptions) {
      const key = caseInsensitive ? sel.name.toLowerCase() : sel.name;
      const opt = optionByName.get(key);
      if (!opt) {
        if (!ignoreUnknown) unknown = true;
        continue;
      }
      map.set(opt.id, caseInsensitive ? sel.value.toLowerCase() : sel.value);
    }
    return { map, unknown };
  }

  function matchesSelection(
    variant: ShopifyVariant,
    selectionMap: Map<number, string>,
    caseInsensitive: boolean,
  ): boolean {
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      const wanted = selectionMap.get(opt.id);
      if (wanted === undefined) continue;
      const val = valueById.get(variant.option_value_ids[i]!);
      if (!val) return false;
      const actual = caseInsensitive ? val.name.toLowerCase() : val.name;
      if (actual !== wanted) return false;
    }
    return true;
  }

  function variantBySelectedOptions(
    selectedOptions: readonly SelectedOptionInput[],
    opts: VariantMatchOptions = {},
  ): ShopifyVariant | null {
    const caseInsensitive = Boolean(opts.caseInsensitiveMatch);
    const { map, unknown } = normalizeSelection(selectedOptions, {
      ignoreUnknownOptions: opts.ignoreUnknownOptions ?? false,
      caseInsensitiveMatch: caseInsensitive,
    });
    if (unknown || map.size !== options.length) return null;
    return variants.find((v) => matchesSelection(v, map, caseInsensitive)) ?? null;
  }

  function selectedOrFirstAvailableVariant(
    selectedOptions?: readonly SelectedOptionInput[] | null,
    opts: VariantMatchOptions = {},
  ): ShopifyVariant | null {
    if (variants.length === 0) return null;
    const caseInsensitive = Boolean(opts.caseInsensitiveMatch);
    const ignoreUnknown = opts.ignoreUnknownOptions ?? true;

    if (selectedOptions && selectedOptions.length > 0) {
      const { map, unknown } = normalizeSelection(selectedOptions, {
        ignoreUnknownOptions: ignoreUnknown,
        caseInsensitiveMatch: caseInsensitive,
      });
      if (!unknown && map.size > 0) {
        const exactMatches = variants.filter((v) => matchesSelection(v, map, caseInsensitive));
        if (exactMatches.length > 0) {
          return exactMatches.find(isVariantAvailable) ?? exactMatches[0] ?? null;
        }
      }
    }

    return variants.find(isVariantAvailable) ?? variants[0] ?? null;
  }

  /**
   * Variants whose option values differ from the selection by exactly one value, ordered by variant
   * ID, per the Storefront Product.adjacentVariants contract. Only the option names the caller
   * selected take part in the comparison, so a variant that agrees with the selection on every
   * supplied option is never adjacent, whatever it does with the unselected ones. When the caller
   * supplies no usable selection, the full option tuple of the current variant is the reference. A
   * selected value the product does not have is ignored, so the reference selection is the one the
   * variant picker is showing. The selected variant itself is not adjacent to itself.
   */
  function adjacentVariants(
    selectedOptions?: readonly SelectedOptionInput[] | null,
    opts: VariantMatchOptions = {},
  ): ShopifyVariant[] {
    const current = selectedOrFirstAvailableVariant(selectedOptions, opts);
    if (!current) return [];
    const currentTuple = tupleForVariant(current);
    // A product without options has a single variant, so nothing is adjacent to it.
    if (!currentTuple) return [];

    const reference = [...currentTuple];
    // Indices of the options the caller supplied with a value the product actually has. Only these
    // take part in the comparison, so a variant that fills the unselected options differently is
    // still adjacent when it flips exactly one supplied option.
    const compared: number[] = [];
    if (selectedOptions && selectedOptions.length > 0) {
      const caseInsensitive = Boolean(opts.caseInsensitiveMatch);
      const { map } = normalizeSelection(selectedOptions, {
        ignoreUnknownOptions: true,
        caseInsensitiveMatch: caseInsensitive,
      });
      for (let optIdx = 0; optIdx < options.length; optIdx++) {
        const option = options[optIdx]!;
        const wanted = map.get(option.id);
        if (wanted === undefined) continue;
        const value = (optionValuesByOptionId.get(option.id) ?? []).find(
          (candidate) => (caseInsensitive ? candidate.name.toLowerCase() : candidate.name) === wanted,
        );
        const index = value ? valueIndexById.get(value.id) : undefined;
        if (index === undefined) continue;
        reference[optIdx] = index;
        compared.push(optIdx);
      }
    }
    // No usable selection falls back to the full tuple, so every option counts.
    if (compared.length === 0) {
      for (let optIdx = 0; optIdx < options.length; optIdx++) compared.push(optIdx);
    }

    const adjacent: ShopifyVariant[] = [];
    for (const variant of variants) {
      const tuple = tupleForVariant(variant);
      if (!tuple) continue;
      let differences = 0;
      for (const optIdx of compared) {
        if (tuple[optIdx] !== reference[optIdx]) {
          differences += 1;
          if (differences > 1) break;
        }
      }
      if (differences === 1) adjacent.push(variant);
    }
    return adjacent.sort((a, b) => a.id - b.id);
  }

  return {
    options,
    variants,
    optionValuesByOptionId,
    selectedOptionsForVariant,
    encodedVariantExistence,
    encodedVariantAvailability,
    firstSelectableVariantForValue,
    variantBySelectedOptions,
    selectedOrFirstAvailableVariant,
    adjacentVariants,
  };
}
