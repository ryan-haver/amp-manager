// Workshop, uMod and Thunderstore commonly use a leading v, abbreviated cores
// and tags like beta10. Keep decimal components as text to avoid rounding IDs.
const VERSION = /^v?(\d+(?:\.\d+)*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
const labels = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Only compare registry results when both version labels are understood. */
export function usableModVersion(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return VERSION.test(text) ? text : undefined;
}

function compareDigits(a: string, b: string) {
  const left = a.replace(/^0+/, "");
  const right = b.replace(/^0+/, "");
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * Order local mod copies. Numeric labels sort above unrecognized names.
 * Build identifiers carry no precedence, and a release outranks its prerelease.
 */
export function compareModVersions(a: string, b: string): number {
  const left = VERSION.exec(a.trim());
  const right = VERSION.exec(b.trim());
  if (!left || !right) {
    if (left) return 1;
    if (right) return -1;
    return Math.sign(labels.compare(a.trim(), b.trim()));
  }
  const coreA = left[1].split(".");
  const coreB = right[1].split(".");
  for (let i = 0; i < Math.max(coreA.length, coreB.length); i++) {
    const order = compareDigits(coreA[i] ?? "0", coreB[i] ?? "0");
    if (order) return order;
  }
  if (left[2] === right[2]) return 0;
  if (!left[2]) return 1;
  if (!right[2]) return -1;
  const preA = left[2].split(".");
  const preB = right[2].split(".");
  for (let i = 0; i < Math.min(preA.length, preB.length); i++) {
    const x = preA[i], y = preB[i];
    const numberA = /^\d+$/.test(x), numberB = /^\d+$/.test(y);
    if (numberA !== numberB) return numberA ? -1 : 1;
    const order = numberA ? compareDigits(x, y) : labels.compare(x, y);
    if (order) return Math.sign(order);
  }
  return Math.sign(preA.length - preB.length);
}
