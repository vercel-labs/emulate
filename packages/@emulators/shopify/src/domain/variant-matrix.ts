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

  function firstSelectableVariantForValue(optionValueId: number): ShopifyVariant | null {
    const matching = variants.filter((v) => v.option_value_ids.includes(optionValueId));
    if (matching.length === 0) return null;
    return matching.find(isVariantAvailable) ?? matching[0] ?? null;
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

  function adjacentVariants(
    selectedOptions?: readonly SelectedOptionInput[] | null,
    opts: VariantMatchOptions = {},
  ): ShopifyVariant[] {
    const current = selectedOrFirstAvailableVariant(selectedOptions, opts);
    if (!current) return [];
    const seen = new Set<number>();
    const result: ShopifyVariant[] = [];
    const push = (v: ShopifyVariant) => {
      if (seen.has(v.id)) return;
      seen.add(v.id);
      result.push(v);
    };

    push(current);

    for (let optIdx = 0; optIdx < options.length; optIdx++) {
      const opt = options[optIdx]!;
      const vals = optionValuesByOptionId.get(opt.id) ?? [];
      for (const val of vals) {
        const desiredIds = [...current.option_value_ids];
        desiredIds[optIdx] = val.id;
        const neighbor = variants.find(
          (v) =>
            v.option_value_ids.length === desiredIds.length &&
            v.option_value_ids.every((id, idx) => id === desiredIds[idx]),
        );
        if (neighbor) {
          push(neighbor);
        } else {
          const fallback = firstSelectableVariantForValue(val.id);
          if (fallback) push(fallback);
        }
      }
    }

    return result;
  }

  return {
    options,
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
