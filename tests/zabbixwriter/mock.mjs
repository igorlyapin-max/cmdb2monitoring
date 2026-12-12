import { createServer } from 'node:http';

// Isolated replay fixture: only a lookup by the exact identity can recover this host.
let host;
let created = 0;
createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/count') return response.end(String(created));
  let data = '';
  for await (const chunk of request) data += chunk;
  const { method, params, id } = JSON.parse(data);
  let result;
  if (method === 'host.get') {
    const filter = params.tags?.[0];
    const marker = host?.tags.find(item => item.tag === 'cmdb2monitoring.identity');
    result = marker && filter?.operator === 1 && filter.tag === marker.tag && filter.value === marker.value ? [host] : [];
  } else if (method === 'host.create') {
    created++;
    host = { ...params, hostid: '20001' };
    result = { hostids: [host.hostid] };
  } else {
    throw new Error(`Unexpected API method ${method}`);
  }
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}).listen(8081);
