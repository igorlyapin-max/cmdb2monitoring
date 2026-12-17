// Probe only this container. Inter-service checks use Services.HealthEndpoints.
const options = { redirect: 'error', signal: AbortSignal.timeout(4000) };
const { PORT } = process.env;
if (!/^[1-9]\d{0,4}$/.test(PORT) || Number(PORT) > 65535) process.exit(1);
const origin = 'http://127.0.0.1:' + PORT;

try {
  const response = await fetch(origin + '/ready', options);
  const data = await response.json();
  const ready = Object.hasOwn(data, 'ready') ? data.ready === true : data.status === 'ok';
  if (response.status !== 200 || !ready) process.exitCode = 1;
  const expectedVersion = process.argv[2];
  if (expectedVersion) {
    const health = await fetch(origin + '/health', options);
    if (!health.ok || (await health.json()).applicationVersion !== expectedVersion) process.exitCode = 1;
  }
} catch {
  process.exitCode = 1;
}
