import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { createServer as tcpServer } from 'node:net';
import { BerReader, BerWriter } from 'ldapts';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { mappedGroups, normalizeRoleMappingPayload, rolesFromGroups, oauthClaims } from '../lib/authorization.mjs';
import { testDirectory, passwordHash, startServer, reservePort, listen, close, waitForReady, request, onceExit } from './api-test-server.mjs';

const root = resolve(new URL('..', import.meta.url).pathname);
const roleMapping = { admin: ['ops', 'admins'], editor: ['writers'], viewer: ['readers'] };

test('group mapping preserves atomic names and full DNs, does not infer viewer or accept alternative claims', () => {
  const dn = 'CN=App Users,OU=Groups,DC=example,DC=org';
  const mapping = normalizeRoleMappingPayload({ admin: dn + '\nOps', editor: 'a,b', viewer: ['readers'] });
  assert.deepEqual(mapping.admin, [dn, 'Ops']);
  assert.deepEqual(rolesFromGroups(['ops', 'B', 'readers'], mapping), ['admin', 'editor', 'viewer']);
  assert.deepEqual(rolesFromGroups([dn], mapping), ['admin']);
  assert.deepEqual(rolesFromGroups(['CN=App Users', 'a,ops', 'not-a-group'], mapping), []);
  assert.deepEqual(mappedGroups({ groups: 'ops', roles: ['admins'], memberOf: dn }, 'team'), []);
  assert.deepEqual(mappedGroups({ team: ['writers', 'admins', 1, {}, 'admins'] }, 'team'), ['writers', 'admins']);
  assert.deepEqual(rolesFromGroups([], roleMapping), []);
});

async function oidc(t) {
  const port = await reservePort();
  const issuer = 'http://127.0.0.1:' + port;
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const fixture = {
    settings: {
      issuer, authorizationUrl: issuer + '/login', tokenUrl: issuer + '/token',
      jwksUrl: issuer + '/keys', userInfoUrl: issuer + '/me', clientId: 'monitoring',
      groupsClaim: 'team', groupsSource: 'idToken', scopes: 'openid profile'
    },
    profile: { sub: 'alice', team: ['readers'] },
    claims: { sub: 'alice', team: ['admins', 'writers'], groups: ['readers'] },
    userInfoCalls: 0,
    async sign(overrides = {}, key = privateKey) {
      const iat = Math.floor(Date.now() / 1000);
      return new SignJWT({ iss: issuer, aud: 'monitoring', iat, exp: iat + 120, nonce: fixture.nonce,
        ...fixture.claims, ...overrides }).setProtectedHeader({ alg: 'RS256', kid: 'key' }).sign(key);
    },
    authorize(url) {
      const params = new URL(url).searchParams;
      fixture.nonce = params.get('nonce');
      fixture.challenge = params.get('code_challenge');
      return params.get('redirect_uri') + '?code=test&state=' + params.get('state');
    }
  };
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/login?')) {
      res.writeHead(302, { location: fixture.authorize(issuer + req.url) });
      return res.end();
    }
    if (req.url.startsWith('/sc_aapm_ui/')) return res.end(JSON.stringify({ password: 'same-fixture-value' }));
    if (req.url === '/keys') return res.end(JSON.stringify({ keys: [{ ...jwk, kid: 'key' }] }));
    if (req.url === '/me') {
      fixture.userInfoCalls++;
      if (req.headers.authorization !== 'Bearer test-token') res.statusCode = 401;
      return res.end(JSON.stringify(fixture.profile));
    }
    if (req.url === '/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      const proof = createHash('sha256').update(params.get('code_verifier') || '').digest('base64url');
      if (!fixture.challenge || proof !== fixture.challenge) res.statusCode = 400;
      return res.end(JSON.stringify({ access_token: 'test-token', id_token: await fixture.sign() }));
    }
    res.writeHead(404).end();
  });
  await listen(server, port);
  t.after(() => close(server));
  return fixture;
}

test('OIDC validates claims and signature; UserInfo requires the same subject and is never merged', async t => {
  const provider = await oidc(t);
  const { settings, sign } = provider;
  provider.nonce = 'one';
  const get = async (overrides, key) => oauthClaims(settings, { id_token: await sign(overrides, key) }, 'one');
  for (const values of [{ iss: 'other' }, { aud: 'other' }, { exp: 1 }, { nonce: 'two' },
    { aud: ['monitoring', 'second'] }, { azp: 'other' }, { sub: '' }, { iat: 1e11 }]) {
    await assert.rejects(get(values));
  }
  await assert.rejects(get({}, (await generateKeyPair('RS256')).privateKey));
  assert.deepEqual((await get()).team, ['admins', 'writers']);
  assert.equal(provider.userInfoCalls, 0);
  settings.groupsSource = 'userInfo';
  const tokens = { id_token: await sign(), access_token: 'test-token' };
  assert.deepEqual((await oauthClaims(settings, tokens, 'one')).team, ['readers']);
  provider.profile = { sub: 'alice', groups: ['ops'] };
  assert.deepEqual(mappedGroups(await oauthClaims(settings, tokens, 'one'), 'team'), []);
  provider.profile.sub = 'bob';
  await assert.rejects(oauthClaims(settings, tokens, 'one'));
  await assert.rejects(oauthClaims(settings, { access_token: 'test-token' }, 'one'));
});

async function application(t, overrides = {}) {
  const directory = await testDirectory('.auth-');
  const port = await reservePort();
  const usersPath = join(directory, 'users.json');
  const rulesPath = join(directory, 'rules.json');
  const credentials = { username: 'admin', password: randomUUID() };
  await writeFile(rulesPath, await readFile(join(root, '../../rules/cmdbuild-to-zabbix-host-create.production-empty.json')));
  await writeFile(usersPath, JSON.stringify({ version: 1, users: [
    { username: 'admin', role: 'admin', password: passwordHash(credentials.password), mustChangePassword: false }
  ] }));
  if (overrides.OAUTH2_GROUPS_CLAIM) await writeFile(join(directory,'settings.json'),
    JSON.stringify({idp:{enabled:false,oauth2:{groupsClaim:'saved-groups'}}}));
  const start = () => startServer(port, directory, rulesPath, usersPath, {
    MONITORING_UI_QUEUE_MONITOR_ENABLED: 'false',
    MONITORING_UI_USE_IDP: '', OAUTH2_GROUPS_SOURCE: '', OAUTH2_GROUPS_CLAIM: '',
    OAUTH2_ISSUER: '', OAUTH2_JWKS_URL: '', SAML2_GROUPS_ATTRIBUTE: '',
    LDAP_HOST: 'unused.invalid', LDAP_BIND_PASSWORD: 'secret://inactive-ldap',
    ...overrides
  });
  let child = start();
  const logs = () => child.output;
  const restart = async () => {
    child.kill('SIGTERM');
    await onceExit(child);
    child = start();
    await waitForReady(port, child);
  };
  t.after(async () => {
    child.kill('SIGTERM');
    await onceExit(child);
    await rm(directory, { recursive: true, force: true });
  });
  await waitForReady(port, child);
  const localLogin = async () => {
    const login = await request(port, '/api/auth/login', { method: 'POST', body: credentials });
    assert.equal(login.status, 200);
    return { cookie: login.headers.get('set-cookie').split(';')[0], 'x-csrf-token': login.body.csrfToken };
  };
  const base = 'http://127.0.0.1:' + port;
  const persisted = async () => JSON.parse(await readFile(join(directory, 'settings.json')));
  return { port, logs, credentials, base, localLogin, restart, persisted };
}

const sessionHeaders = response => ({
  cookie: response.headers.getSetCookie().filter(value => !value.includes('Max-Age=0')).map(value => value.split(';')[0]).join('; ')
});

test('BFF tests a draft before switching; enforces owner, revision, roles, login state and session expiry', async t => {
  const provider = await oidc(t);
  const { port, logs, base, localLogin, credentials, restart, persisted } = await application(t, {
    PAMURL: provider.settings.issuer, PAMTOKEN: 'fixture', PAMDEFAULTACCOUNTPATH: 'test',
    SECRETS_PROVIDER: 'IndeedPamAapm'
  });
  provider.settings.clientSecret = 'secret://fixture.a';
  provider.settings.redirectUri = base + '/auth/oauth2/callback';
  const settings = { provider: 'oauth2', enabled: true, oauth2: provider.settings, roleMapping };
  const headers = await localLogin();
  const put = (body, auth = headers) => request(port, '/api/settings/idp', { method: 'PUT', body, headers: auth });
  const check = async () => {
    const start = await request(port, '/api/settings/idp/test', { method: 'POST', headers, body: { settings } });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const url = provider.authorize(start.body.redirectUrl);
    const callback = await fetch(url, { redirect: 'manual', headers: sessionHeaders(start) });
    assert.equal(callback.status, 200);
    assert.equal(sessionHeaders(callback).cookie, '');
    assert.equal((await fetch(url, { headers: sessionHeaders(start) })).status, 401);
    const checkId = start.body.checkId;
    const result = await request(port, '/api/settings/idp/test?id=' + checkId, { headers });
    assert.equal(result.status, 200);
    return { checkId, ...result.body };
  };
  assert.equal((await put(settings)).status, 409);
  provider.settings.groupsSource = 'userInfo';
  const excessiveMapping = await request(port, '/api/settings/idp/test', {
    method: 'POST', headers,
    body: { settings: { ...settings, roleMapping: { admin: Array.from({ length: 257 }, (_, i) => 'group' + i) } } }
  });
  assert.equal(excessiveMapping.status, 400);
  assert.equal(excessiveMapping.body.error, 'invalid_auth_settings');
  for (const invalid of [{jwksUrl:'wrong'}, {scopes:'profile email',groupsSource:'idToken'}]) {
    const result = await request(port, '/api/settings/idp/test', {method:'POST',headers,
      body:{settings:{...settings,oauth2:{...settings.oauth2,...invalid}}}});
    assert.equal(result.status,400);
    assert.equal(result.body.error,'invalid_auth_settings');
  }
  const limited = await check();
  assert.deepEqual(limited.roles, ['viewer']);
  assert.equal((await put({ ...settings, checkId: limited.checkId })).status, 403);
  provider.settings.groupsSource = 'idToken';
  const verified = await check();
  assert.deepEqual(verified.roles, ['admin', 'editor']);
  assert.ok(verified.expiresInSeconds > 0);
  const changedReference = { ...settings, oauth2: { ...settings.oauth2, clientSecret: 'secret://fixture.b' } };
  assert.equal((await put({ ...changedReference, checkId: verified.checkId })).status, 403);
  assert.equal(verified.source, 'ID token: team');
  const body = { ...settings, checkId: verified.checkId };
  assert.equal((await put(body, await localLogin())).status, 409);
  assert.equal((await put({ ...body, roleMapping: { admin: ['other'], viewer: ['admins'] } })).status, 403);
  assert.equal((await request(port, '/api/auth/status', { headers })).body.authenticated, true);
  const runtime = (await request(port, '/api/settings/runtime', { headers })).body;
  runtime.cmdbuild.maxTraversalDepth = 4;
  const git = { rulesFilePath: 'rules/concurrent.json', readFromGit: false };
  const save = (name, data) => request(port, '/api/settings/' + name, { method: 'PUT', body: data, headers });
  const results = await Promise.all([save('runtime', runtime), save('git', git)]);
  for (const result of results) assert.equal(result.status, 200, result.body.error);
  const [switchResult, concurrent] = await Promise.all([put(body), save('git', git)]);
  assert.equal(switchResult.body.signInRequired, true);
  assert.ok([200, 401].includes(concurrent.status));
  assert.equal((await request(port, '/api/auth/status', { headers })).body.authenticated, false);
  assert.doesNotMatch(logs(), /test-token|inactive-ldap/);
  assert.match(await (await fetch(base + '/metrics')).text(), /auth_check_denied/);
  await restart();
  const saved = await persisted();
  assert.equal(saved.cmdbuild.maxTraversalDepth, 4);
  assert.equal(saved.rules.rulesFilePath, git.rulesFilePath);
  assert.doesNotMatch(JSON.stringify(saved), /same-fixture-value/);
  const unauthenticated = await request(port, '/api/auth/status');
  assert.equal(unauthenticated.body.idp.provider, 'oauth2');
  assert.equal(unauthenticated.body.idp.roleMapping, undefined);
  assert.equal((await request(port, '/api/auth/login', { method: 'POST', body: credentials })).status, 409);
  const login = async () => {
    const start = await fetch(base + '/auth/oauth2/login', { redirect: 'manual' });
    const url = provider.authorize(start.headers.get('location'));
    return fetch(url, { headers: sessionHeaders(start), redirect: 'manual' });
  };
  provider.claims.nonce = 'invalid';
  assert.equal((await login()).status, 401);
  delete provider.claims.nonce;
  provider.claims.team = [];
  const denied = await login();
  assert.equal(denied.status, 403);
  assert.equal(sessionHeaders(denied).cookie, '');
  provider.claims.team = ['ops'];
  const approved = await login();
  assert.equal(approved.status, 302);
  const auth = sessionHeaders(approved);
  const status = await request(port, '/api/auth/status', { headers: auth });
  assert.deepEqual(status.body.user.roles, ['admin']);
  auth['x-csrf-token'] = status.body.csrfToken;
  const local = { enabled: false };
  const proof = await request(port, '/api/settings/idp/test', {
    method: 'POST', headers: auth, body: { settings: local, ...credentials }
  });
  assert.ok(proof.body.expiresInSeconds > 0);
  credentials.password = randomUUID();
  const reset = await request(port, '/api/users/reset-password', {
    method: 'POST', headers: auth,
    body: { username: credentials.username, newPassword: credentials.password, mustChangePassword: false }
  });
  assert.equal(reset.status, 200);
  assert.equal((await put({ ...local, checkId: proof.body.checkId }, auth)).status, 409);
  const fresh = await request(port, '/api/settings/idp/test', {
    method: 'POST', headers: auth, body: { settings: local, ...credentials }
  });
  assert.equal((await put({ ...local, checkId: fresh.body.checkId }, auth)).status, 200);
  assert.equal((await request(port, '/api/auth/status', { headers: auth })).body.authenticated, false);
  await localLogin();
  const metrics = await (await fetch(base + '/metrics')).text();
  for (const name of ['auth_login_denied', 'auth_check_admin']) assert.ok(metrics.includes(name), name);
  assert.doesNotMatch(logs(), /test-token|inactive-ldap/);
});

test('LDAP login uses the directory entry and group search only, even with inactive OAuth credentials', async t => {
  const directoryPort = await reservePort();
  const dn = 'CN=Ops,OU=Teams,DC=example';
  const password = randomUUID();
  const directory = tcpServer(socket => {
    let searches = 0;
    socket.on('data', data => {
      const reader = new BerReader(data);
      reader.readSequence();
      const id = reader.readInt();
      const operation = reader.readSequence();
      function send(tag, encode) {
        const writer = new BerWriter();
        writer.startSequence();
        writer.writeInt(id);
        writer.startSequence(tag);
        encode(writer);
        writer.endSequence();
        writer.endSequence();
        socket.write(writer.buffer);
      }
      function done(tag, status) {
        send(tag, writer => {
          writer.writeEnumeration(status);
          writer.writeString('');
          writer.writeString('');
        });
      }
      if (operation === 0x60) {
        reader.readInt();
        reader.readString();
        done(0x61, reader.readString(0x80) === password ? 0 : 49);
      } else if (operation === 0x63) {
        const user = searches++ === 0;
        send(0x64, writer => {
          writer.writeString(user ? 'uid=alice,dc=example' : 'cn=writers,dc=example');
          writer.startSequence();
          writer.startSequence();
          writer.writeString(user ? 'memberOf' : 'cn');
          writer.startSequence(0x31);
          writer.writeString(user ? dn : 'writers');
          writer.endSequence();
          writer.endSequence();
          writer.endSequence();
        });
        done(0x65, 0);
      }
    });
  });
  await listen(directory, directoryPort);
  t.after(() => close(directory));
  const { port, localLogin } = await application(t, {
    OAUTH2_GROUPS_CLAIM: 'inactive-team',
    LDAP_BIND_PASSWORD: '', LDAP_HOST: '127.0.0.1', OAUTH2_CLIENT_SECRET: 'secret://unused'
  });
  const headers = await localLogin();
  const settings = {
    enabled: true, provider: 'ldap', roleMapping: { ...roleMapping, admin: [dn] },
    ldap: { host: '127.0.0.1', port: directoryPort, baseDn: 'dc=example', userDnTemplate: 'uid={login},dc=example' }
  };
  const verify = await request(port, '/api/settings/idp/test', {
    method: 'POST', headers, body: { settings, username: 'alice', password }
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.deepEqual(verify.body.roles, ['admin', 'editor']);
  const saved = await request(port, '/api/settings/idp', {
    method: 'PUT', headers, body: { ...settings, checkId: verify.body.checkId }
  });
  assert.equal(saved.status, 200);
  const login = password => request(port, '/api/auth/login', { method: 'POST', body: { username: 'alice', password } });
  assert.equal((await login('wrong')).status, 401);
  assert.deepEqual((await login(password)).body.user.roles, ['admin', 'editor']);
});

test('browser: only active provider, popup proof, edit invalidation, save and sign in again', async t => {
  const { base, credentials } = await application(t);
  const provider = await oidc(t);
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
  const browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.addInitScript(() => {
    const now = Date.now;
    Date.now = () => now() + 3600000;
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.fill('#loginForm [name=username]', credentials.username);
  await page.fill('#loginForm [name=password]', credentials.password);
  await page.click('#loginForm [type=submit]');
  await page.waitForSelector('[data-view=authSettings]');
  await page.reload();
  await page.click('[data-view=gitSettings]');
  const gitPath = page.locator('#gitSettingsForm [name=rulesFilePath]');
  await page.waitForFunction(() => document.querySelector('#gitSettingsForm [name=rulesFilePath]').value !== '');
  const initialPath = await gitPath.inputValue();
  await gitPath.fill('rules/unsaved.json');
  page.once('dialog', dialog => dialog.accept());
  await page.click('[data-view=authSettings]');
  await page.waitForSelector('#authUnsavedSections');
  assert.match(await page.textContent('#authUnsavedSections'), /git/i);
  await page.click('[data-view=gitSettings]');
  assert.equal(await gitPath.inputValue(), 'rules/unsaved.json');
  await gitPath.fill(initialPath);
  await page.click('[data-view=authSettings]');
  await page.waitForSelector('#authUnsavedSections', { state: 'hidden' });
  const field = name => page.locator('#idpForm [name=' + name + ']');
  await field('authMode').waitFor();
  await page.waitForFunction(() => document.querySelector('[name=roleAdminGroups]').value.length > 0);
  assert.equal(await page.isVisible('#roleMappingBlock'), false);
  await field('authMode').selectOption('msad');
  assert.equal(await page.isVisible('#ldapSettingsBlock'), true);
  await field('authMode').selectOption('idp');
  assert.equal(await field('samlGroupsAttribute').inputValue(), 'groups');
  assert.equal(await page.isVisible('#ldapSettingsBlock'), false);
  await field('provider').selectOption('oauth2');
  assert.equal(await page.isVisible('#samlSettingsBlock'), false);
  assert.equal(await field('oauth2UserInfoUrl').isVisible(), true);
  await field('oauth2GroupsSource').selectOption('idToken');
  assert.equal(await field('oauth2UserInfoUrl').isVisible(), false);
  const { settings } = provider;
  for (const key of ['authorizationUrl', 'tokenUrl', 'clientId', 'issuer', 'jwksUrl', 'groupsClaim']) {
    await field('oauth2' + key[0].toUpperCase() + key.slice(1)).fill(settings[key]);
  }
  await field('oauth2RedirectUri').fill(base + '/auth/oauth2/callback');
  await field('roleAdminGroups').fill('ops\nadmins');
  await page.click('[data-view=gitSettings]');
  await page.click('[data-view=authSettings]');
  assert.equal(await field('roleAdminGroups').inputValue(),'ops\nadmins');
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await page.isDisabled('#saveIdp'), true);
    await page.click('#testIdp');
    await page.waitForSelector('#saveIdp:enabled');
    assert.match(await page.textContent('#authCheckResult'), /ID token: team/);
    if (attempt === 0) await field('roleViewerGroups').fill('readers');
  }
  await page.click('#saveIdp');
  await page.waitForSelector('#idpLoginButton');
  assert.deepEqual(errors, []);
});

test('signed SAML assertions use only the configured multi-value attribute and match the issued request', async t => {
  const { port, localLogin, base } = await application(t);
  const headers = await localLogin();
  const directory = await testDirectory('.saml-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = join(directory, 'test.pem');
  const cert = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-subj', '/CN=test'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  const settings = {
    provider: 'saml2', enabled: true, entityId: 'test-idp', ssoUrl: base + '/sso',
    spEntityId: 'monitoring', acsUrl: base + '/auth/saml2/acs', idpX509Certificate: cert,
    attributeMapping: { Groups: 'urn:team' }, roleMapping
  };
  const prove = async (invalid = false) => {
    const start = await request(port, '/api/settings/idp/test', { method: 'POST', headers, body: { settings } });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const params = new URL(start.body.redirectUrl).searchParams;
    const xml = inflateRawSync(Buffer.from(params.get('SAMLRequest'), 'base64')).toString();
    const id = invalid ? '_other' : / ID="([^"]+)"/.exec(xml)[1];
    const now = new Date().toISOString();
    const end = new Date(Date.now() + 120000).toISOString();
    const assertion = `<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" Version="2.0" ID="_a" IssueInstant="${now}">
      <Issuer>test-idp</Issuer>
      <Subject><NameID>alice</NameID><SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
        <SubjectConfirmationData InResponseTo="${id}" NotOnOrAfter="${end}" Recipient="${settings.acsUrl}"/>
      </SubjectConfirmation></Subject>
      <Conditions NotOnOrAfter="${end}"><AudienceRestriction><Audience>monitoring</Audience></AudienceRestriction></Conditions>
      <AttributeStatement>
        <Attribute Name="groups"><AttributeValue>readers</AttributeValue></Attribute>
        <Attribute Name="urn:team"><AttributeValue>writers</AttributeValue><AttributeValue>ops</AttributeValue></Attribute>
      </AttributeStatement>
    </Assertion>`;
    const canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';
    const signature = new SignedXml({
      privateKey: await readFile(key), canonicalizationAlgorithm,
      signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
    });
    signature.addReference({
      xpath: "//*[local-name()='Assertion']",
      transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', canonicalizationAlgorithm],
      digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256'
    });
    signature.computeSignature(assertion);
    const response = `<Response xmlns="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r" Version="2.0" IssueInstant="${now}" InResponseTo="${id}">
      <Status><StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></Status>
      ${signature.getSignedXml()}
    </Response>`;
    const acs = await fetch(settings.acsUrl, {
      method: 'POST', headers: sessionHeaders(start), redirect: 'manual',
      body: new URLSearchParams({ RelayState: params.get('RelayState'), SAMLResponse: Buffer.from(response).toString('base64') })
    });
    assert.equal(acs.status, invalid ? 401 : 200, await acs.text());
    return (await request(port, '/api/settings/idp/test?id=' + start.body.checkId, { headers })).body;
  };
  assert.deepEqual((await prove(true)).roles, []);
  assert.deepEqual((await prove()).roles, ['admin', 'editor']);
  settings.attributeMapping.Groups = 'missing';
  assert.deepEqual((await prove()).roles, []);
});
