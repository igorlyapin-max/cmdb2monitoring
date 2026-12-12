export const ipv4Operators = [
  'ipv4Equals', 'ipv4NotEquals', 'ipv4In', 'ipv4NotIn',
  'ipv4Contains', 'ipv4NotContains', 'ipv4Intersects', 'ipv4NotIntersects'
];
const operations = new Set(ipv4Operators.map(name => name.toLowerCase()));
export const isIPv4Operator = operator => typeof operator === 'string' && operations.has(operator.trim().toLowerCase());

const max = 0xffffffff;

function address(text) {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((result, part) => result * 256 + Number(part), 0);
}

function interval(token) {
  const [left, right, extra] = token.split(/[/-]/);
  const start = address(left);
  if (start === null || extra !== undefined) return null;
  if (right === undefined) return [start, start];
  if (token.includes('-')) {
    const end = address(right);
    return end !== null && end >= start ? [start, end] : null;
  }
  let size;
  if (/^(0|[1-9][0-9]?)$/.test(right) && Number(right) <= 32) {
    size = 2 ** (32 - Number(right));
  } else {
    const mask = address(right);
    // All-zero and all-one dotted masks are ambiguous. Use /0 or /32.
    if (!mask || mask === max) return null;
    const wildcard = mask >= 2 ** 31 ? max - mask : mask;
    if ((wildcard & (wildcard + 1)) !== 0) return null;
    size = wildcard + 1;
  }
  const network = start - start % size;
  return [network, network + size - 1];
}

// A placeholder can expand to several octets. Fixed digits must still admit a valid number.
function validNumberTemplate(part, limit) {
  if (!part || part.length > 3 || (part.length > 1 && part[0] === '0')) return false;
  const minimum = part.replace(/^#/, '1').replaceAll('#', '0');
  return Number(minimum) <= limit;
}

function validAddressTemplate(text, mask = false) {
  if (!text.includes('#')) return mask ? interval('0.0.0.0/' + text) !== null : address(text) !== null;
  if (mask && !text.includes('.')) return validNumberTemplate(text, 32);
  const parts = text.split('.');
  if (parts.length > 4 || !parts.every(part => validNumberTemplate(part, 255))) return false;
  if (!mask || parts.length < 4) return true;
  // Only 31 non-ambiguous prefixes, each with a normal and inverse mask.
  for (let bits = 1; bits < 32; bits++) {
    const wildcard = 2 ** bits - 1;
    for (const candidate of [wildcard, max - wildcard]) {
      if (parts.every((part, i) => part.includes('#') || Number(part) === ((candidate >>> (24 - 8 * i)) & 255))) return true;
    }
  }
  return false;
}

// A differing fixed prefix determines the order even before substitution.
function possibleRange(start, end) {
  const left = start.split('.');
  const right = end.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i].includes('#') || right[i].includes('#')) return true;
    if (left[i] !== right[i]) return Number(left[i]) < Number(right[i]);
  }
  return true;
}

export function validIPv4Template(text) {
  if (typeof text !== 'string' || !text || text.length > 65536 || /(^|,)\s*(,|$)/.test(text)) return false;
  return text.trim().split(/[,\s]+/).every(token => {
    if (!token.includes('#')) return interval(token) !== null;
    if (!/^[0-9.#]+(?:[/-][0-9.#]+)?$/.test(token)) return false;
    const [left, right] = token.split(/[/-]/);
    if (!validAddressTemplate(left)) return false;
    if (!right) return true;
    if (token.includes('/')) return validAddressTemplate(right, true);
    return validAddressTemplate(right) && possibleRange(left, right);
  });
}

function parseIPv4Set(text) {
  if (typeof text !== 'string' || !text || text.length > 65536 || /(^|,)\s*(,|$)/.test(text)) return null;
  const ranges = text.trim().split(/[,\s]+/).map(interval);
  if (ranges.some(item => !item)) return null;
  ranges.sort((a, b) => a[0] - b[0]);
  const result = [];
  for (const range of ranges) {
    const last = result.at(-1);
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else result.push(range);
  }
  return result;
}

function contains(outer, inner) {
  let i = 0;
  return inner.every(([start, end]) => {
    while (i < outer.length && outer[i][1] < start) i++;
    return i < outer.length && outer[i][0] <= start && end <= outer[i][1];
  });
}

function intersects(left, right) {
  let j = 0;
  return left.some(([start, end]) => {
    while (j < right.length && right[j][1] < start) j++;
    return j < right.length && right[j][0] <= end;
  });
}

export function compareIPv4(operator, left, right) {
  const a = parseIPv4Set(left);
  const b = parseIPv4Set(right);
  if (!a || !b) return null;
  switch (operator.trim().toLowerCase()) {
    case 'ipv4equals': return contains(a, b) && contains(b, a);
    case 'ipv4notequals': return !contains(a, b) || !contains(b, a);
    case 'ipv4in': return contains(b, a);
    case 'ipv4notin': return !contains(b, a);
    case 'ipv4contains': return contains(a, b);
    case 'ipv4notcontains': return !contains(a, b);
    case 'ipv4intersects': return intersects(a, b);
    case 'ipv4notintersects': return !intersects(a, b);
    default: return null;
  }
}
