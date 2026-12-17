const reference = /^(?:secret|aapm):\/\//i;
const literal = value => typeof value === 'string' && value.trim() && !reference.test(value.trim());
const invalid = () => { throw Error('pam_config_invalid'); };

// Shared with the deployment validator. Do not include account identifiers or URLs in errors.
export function pamAccount(env, value) {
  if (env.SECRETS_PROVIDER !== 'IndeedPamAapm' || !/^https:\/\/[^/\s]/i.test(env.PAMURL)
      || !URL.canParse(env.PAMURL)) invalid();
  const url = new URL(env.PAMURL);
  if (url.username || url.password || url.search || url.hash || !url.hostname || url.port === '0') invalid();
  if (env.PAMTOKEN?.trim() ? !literal(env.PAMTOKEN) : !literal(env.PAMUSERNAME) || !literal(env.PAMPASSWORD)) invalid();
  const id = (value ?? '').trim().replace(reference, '').trim();
  const lastDot = id.lastIndexOf('.');
  const accountPath = (lastDot < 0 ? env.PAMDEFAULTACCOUNTPATH : id.slice(0,lastDot))?.trim();
  const accountName = id.slice(lastDot + 1).trim();
  if (!literal(accountPath) || !accountName || id.includes('://') || /[\r\n]/.test(id)) invalid();
  url.pathname = url.pathname.replace(/\/+$/, '') + '/sc_aapm_ui/rest/aapm/password';
  return {url, accountPath, accountName};
}

async function readSecret(env, value, fetchImpl) {
  const {url, accountPath, accountName} = pamAccount(env, value);
  const headers = {accept: 'application/json'};
  if (env.PAMTOKEN?.trim()) url.searchParams.set('token', env.PAMTOKEN.trim());
  else headers.authorization = 'Basic ' + Buffer.from(env.PAMUSERNAME.trim() + ':' + env.PAMPASSWORD).toString('base64');
  url.searchParams.set('sapmaccountpath', accountPath);
  url.searchParams.set('sapmaccountname', accountName);
  url.searchParams.set('responsetype', 'json');
  try {
    const response = await fetchImpl(url, {headers, redirect: 'error', signal: AbortSignal.timeout(10000)});
    if (response.ok) {
      const body = await response.json();
      const password = body?.password ?? body?.Password;
      if (literal(password)) return password;
    } else await response.body?.cancel();
  } catch {
    // fetch errors can contain the full request URL; never rethrow them.
  }
  throw Error('pam_unavailable');
}

export function createCredentials(env, counters, fetchImpl = fetch) {
  // Coalesce simultaneous logger/consumer lookups. Failed requests must not poison the cache.
  const pending = new Map();
  async function resolve(value, force = false) {
    if (!force && !reference.test(value?.trim())) return value;
    if (!pending.has(value)) {
      pending.set(value, readSecret(env, value, fetchImpl).catch(error => {
        pending.delete(value);
        counters.pamFailures++;
        throw error;
      }));
    }
    return pending.get(value);
  }
  return {
    async kafka() {
      if (!(env.KAFKA_SECURITY_PROTOCOL || 'SaslSsl').toLowerCase().replace(/[-_]/g,'').startsWith('sasl')) return;
      const direct = env.KAFKA_PASSWORD?.trim() ? env.KAFKA_PASSWORD : env.SASLPASSWORD;
      const password = !direct?.trim() && env.SASLPASSWORDSECRET?.trim()
        ? await resolve(env.SASLPASSWORDSECRET, true) : await resolve(direct);
      return {KAFKA_USERNAME: env.KAFKA_USERNAME || env.SASLUSERNAME, KAFKA_PASSWORD: password};
    },
    async cmdb() {
      if (env.CMDBUILD_TOKEN?.trim()) return {token: await resolve(env.CMDBUILD_TOKEN)};
      if (reference.test(env.CMDBUILD_USERNAME?.trim())) invalid();
      return {username: env.CMDBUILD_USERNAME, password: await resolve(env.CMDBUILD_PASSWORD)};
    }
  };
}
