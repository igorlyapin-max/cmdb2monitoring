export const defaultHostNamePattern = '${Code}';

export function hostNameFields(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 512) return null;
  const fields = [];
  const remainder = pattern.replace(/\$\{([a-z0-9_]+(?:\|[a-z0-9_]+)*)\}/gi, (_, path) => {
    fields.push(...path.split('|'));
    return '';
  });
  return remainder.includes('${') ? null : fields;
}

export function renderHostNamePattern(pattern, read) {
  if (hostNameFields(pattern) === null) return '';
  let missing = false;
  const result = pattern.replace(/\$\{([^}]+)\}/g, (_, path) => {
    const value = path.split('|').map(field => String(read(field) ?? '').trim()).find(Boolean);
    if (!value) missing = true;
    return value ?? '';
  });
  return missing ? '' : result.trim();
}
