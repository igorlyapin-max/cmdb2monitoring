import { createRemoteJWKSet, jwtVerify } from 'jose';

// Provider values are atomic. In particular, commas in an LDAP DN are not separators.
export function providerGroups(value) {
  return [...new Set([value].flat().filter(group => typeof group === 'string')
    .map(group => group.trim()).filter(Boolean))];
}

function configuredGroups(value) {
  if (typeof value !== 'string') return providerGroups(value);
  return providerGroups(value.split(/[\r\n;]+/).flatMap(line =>
    /(?:^|,)\s*[\w.-]+\s*=/.test(line) ? [line] : line.split(',')));
}

export function normalizeRoleMappingPayload(value = {}) {
  return {
    admin: configuredGroups(value.admin ?? value.Admin ?? value.administrator ?? value.Administrator),
    editor: configuredGroups(value.editor ?? value.Editor ?? value.operator ?? value.Operator),
    viewer: configuredGroups(value.viewer ?? value.Viewer ?? value.readonly ?? value.ReadOnly ?? value.Readonly)
  };
}

export function rolesFromGroups(groups, mapping) {
  const received = new Set(providerGroups(groups).map(group => group.toLowerCase()));
  return Object.entries(normalizeRoleMappingPayload(mapping))
    .filter(([, expected]) => expected.some(group => received.has(group.toLowerCase())))
    .map(([role]) => role);
}

export function mappedGroups(attributes, name) {
  return attributes && typeof name === 'string' && Object.hasOwn(attributes, name)
    ? providerGroups(attributes[name]) : [];
}

export function usesOpenId(settings) {
  return settings.groupsSource === 'idToken' || settings.scopes.split(/\s+/).includes('openid');
}

let keySet;
async function verifiedClaims(settings, token, nonce) {
  if (!nonce || !token) throw Error('oidc_token_missing');
  if (keySet?.url !== settings.jwksUrl) {
    keySet = { url: settings.jwksUrl, keys: createRemoteJWKSet(new URL(settings.jwksUrl), { timeoutDuration: 10000 }) };
  }
  const { payload } = await jwtVerify(token, keySet.keys, {
    issuer: settings.issuer,
    audience: settings.clientId,
    requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
    algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512']
  });
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.nonce !== nonce ||
      payload.iat > Date.now() / 1000 + 60 ||
      ((payload.azp !== undefined || payload.aud instanceof Array && payload.aud.length > 1)
        && payload.azp !== settings.clientId)) throw Error('oidc_invalid_claims');
  return payload;
}

// The source is selected before login; never fill missing groups from the other response.
export async function oauthClaims(settings, tokenSet, nonce) {
  const token = usesOpenId(settings) ? await verifiedClaims(settings, tokenSet.id_token, nonce) : null;
  if (settings.groupsSource === 'idToken') return token;
  if (settings.groupsSource !== 'userInfo' || !tokenSet.access_token) throw Error('oauth_userinfo_required');
  const response = await fetch(settings.userInfoUrl, {
    headers: { accept: 'application/json', authorization: 'Bearer ' + tokenSet.access_token },
    redirect: 'error', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw Error('oauth_userinfo_failed');
  const claims = await response.json();
  if (!claims || typeof claims !== 'object' || Array.isArray(claims) || (token && token.sub !== claims.sub)) {
    throw Error('oauth_userinfo_invalid');
  }
  return claims;
}
