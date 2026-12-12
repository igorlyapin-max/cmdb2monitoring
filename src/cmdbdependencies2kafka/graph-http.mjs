export const pageSize = 100;

export function segment(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '.' || text === '..' || /[\\/\x00-\x1f]/.test(text)) {
    throw new Error('cmdb_invalid_resource');
  }
  return encodeURIComponent(text);
}

export function createReader({ baseUrl, username, password, token, timeoutMs = 10000 }) {
  // Credentials belong to this endpoint only. Never follow a Location or expose an upstream body.
  async function get(path, allowMissing = false) {
    if (!URL.canParse(baseUrl)) throw new Error('cmdb_invalid_endpoint');
    const base = new URL(baseUrl);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('cmdb_invalid_endpoint');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new Error('cmdb_invalid_timeout');
    }
    if (!token && !(username && password)) throw new Error('cmdb_credentials_required');
    const authorization = token ? 'Bearer ' + token : 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetch(base.href.replace(/\/+$/, '') + path, {
        method: 'GET', signal, redirect: 'manual', headers: { accept: 'application/json', authorization }
      });
    } catch {
      throw new Error(signal.aborted ? 'cmdb_timeout' : 'cmdb_request_failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (allowMissing && response.status === 404) return null;
      throw new Error('cmdb_http_' + response.status);
    }
    let body;
    try {
      // CMDBuild IDs are longs. Preserve the original decimal representation past JS's safe range.
      body = JSON.parse(await response.text(), (key, value, context) =>
        Number.isInteger(value) && !Number.isSafeInteger(value) ? context.source : value);
    } catch {
      throw new Error(signal.aborted ? 'cmdb_timeout' : 'cmdb_invalid_response');
    }
    if (!body || typeof body !== 'object' || body.success === false) throw new Error('cmdb_invalid_response');
    return body;
  }

  async function item(path, allowMissing = false) {
    const body = await get(path, allowMissing);
    if (body === null) return null;
    const value = Object.hasOwn(body, 'data') ? body.data : body.item ?? body;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('cmdb_invalid_object');
    return value;
  }

  async function* pages(path) {
    let start = 0;
    let previous;
    for (;;) {
      const result = await get(path + '?limit=' + pageSize + '&start=' + start);
      const rows = Array.isArray(result) ? result : result.data ?? result.items;
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error('cmdb_invalid_list');
      }
      const count = result.meta?.total ?? result.total ?? result.count;
      const total = count == null ? null : Number(count);
      if (total !== null && (!Number.isSafeInteger(total) || total < 0)) throw new Error('cmdb_invalid_total');
      if (!rows.length) {
        if (total !== null && start < total) throw new Error('cmdb_incomplete_page');
        return;
      }
      // Detect endpoints ignoring start instead of repeating a page indefinitely.
      const first = rows[0]._id ?? rows[0].id ?? rows[0].name ?? JSON.stringify(rows);
      if (start && first === previous) throw new Error('cmdb_repeated_page');
      previous = first;
      yield rows;
      start += rows.length;
      if (total === null ? rows.length < pageSize : start >= total) return;
    }
  }

  async function list(path) {
    const rows = [];
    for await (const page of pages(path)) rows.push(...page);
    return rows;
  }

  return { item, pages, list };
}
