/** Quote.inclusions as an object; older quotes hold plain text, a list or nothing. */
export function parseQuoteInclusions(inclusions) {
  let value = inclusions;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Takes the extras ticked on the quote form out of `inclusions.extras` so their price can be added to the fee.
 * They are kept as `includedExtras`, meaning "already in baseFee", so no later step adds them a second time.
 */
export function foldExtrasIntoInclusions(inclusions) {
  const { extras, ...rest } = parseQuoteInclusions(inclusions);
  const priced = (Array.isArray(extras) ? extras : [])
    .map((extra) => ({ name: String(extra?.name || '').trim(), amount: Number(extra?.amount) }))
    .filter((extra) => extra.name && Number.isFinite(extra.amount) && extra.amount > 0);
  if (priced.length === 0) return { extrasTotal: 0, inclusions };

  return {
    extrasTotal: priced.reduce((sum, extra) => sum + extra.amount, 0),
    inclusions: JSON.stringify({ ...rest, includedExtras: [...(rest.includedExtras || []), ...priced] }),
  };
}
