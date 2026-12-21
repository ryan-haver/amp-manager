// Strict argument helpers shared by the maintenance scripts. A destructive
// command must never guess: a flag given without a usable value is an error.

export function readFlags(values, switches = [], args = process.argv.slice(2)) {
  const result = Object.create(null);
  for (let index = 0; index < args.length; index++) {
    const match = /^--([a-z][a-z-]*)(?:=([\s\S]*))?$/.exec(args[index]);
    if (!match || (!values.includes(match[1]) && !switches.includes(match[1]))) {
      throw new Error('Unknown argument. Check the supported --options.');
    }
    const [, key, inline] = match;
    if (Object.hasOwn(result, key)) throw new Error('Duplicate option --' + key);
    if (switches.includes(key)) {
      if (inline !== undefined) throw new Error('--' + key + ' does not take a value');
      result[key] = true;
      continue;
    }
    const value = inline ?? args[++index];
    if (key === 'days') {
      // Empty strings, overflow and a tiny positive value rounded to zero must
      // never become an instruction to remove today's recovery data.
      const days = Number(value);
      if (!/^\d+(\.\d+)?$/.test(value ?? '') || !Number.isFinite(days) || (days === 0 && /[1-9]/.test(value))) {
        throw new Error('--days requires a nonnegative number, for example --days 7');
      }
      result.days = days;
    } else {
      if (!value?.trim() || value.trimStart().startsWith('--')) throw new Error('--' + key + ' requires a value');
      result[key] = value;
    }
  }
  return result;
}
