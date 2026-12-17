import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCredentials } from '../pam.mjs';
import { kafkaConfig } from '../transport.mjs';

const config = {
  SECRETS_PROVIDER:'IndeedPamAapm', PAMURL:'https://pam.test/base/', PAMTOKEN:crypto.randomUUID(),
  KAFKA_USERNAME:'worker', KAFKA_BOOTSTRAP_SERVERS:'broker:9093',
  KAFKA_PASSWORD:'secret://org.local\\accounts.kafka', CMDBUILD_TOKEN:'aapm://cmdb'
};

test('Kafka consumer and log producer share a lazy lookup; unused CMDB token is not fetched', async () => {
  const resolved = crypto.randomUUID();
  const calls=[];
  const creds=createCredentials(config,{pamFailures:0},async(url,options)=>{
    calls.push({url,options});
    return Response.json({password:resolved});
  });
  assert.equal(calls.length,0);
  for (const auth of await Promise.all([creds.kafka(),creds.kafka()]))
    assert.equal(kafkaConfig({...config,...auth}).sasl.password,resolved);
  assert.equal(calls.length,1);
  const {url,options}=calls[0];
  assert.equal(url.pathname,'/base/sc_aapm_ui/rest/aapm/password');
  assert.equal(url.searchParams.get('sapmaccountpath'),'org.local\\accounts');
  assert.equal(url.searchParams.get('sapmaccountname'),'kafka');
  assert.equal(url.searchParams.get('token'),config.PAMTOKEN);
  assert.equal(options.redirect,'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.ok(config.KAFKA_PASSWORD.startsWith('secret://'));
});

test('application Basic credentials never enter the URL; token takes precedence over CMDB password', async () => {
  const calls=[];
  const bootstrap = crypto.randomUUID();
  const creds=createCredentials({...config, PAMTOKEN:'', PAMUSERNAME:'app', PAMPASSWORD:bootstrap,
    PAMDEFAULTACCOUNTPATH:'common', CMDBUILD_PASSWORD:'secret://unused', SASLPASSWORDSECRET:'broker',
    KAFKA_PASSWORD:''}, {pamFailures:0}, async(url,options)=>{
    calls.push({url,options});
    return Response.json({Password:url.searchParams.get('sapmaccountname')+'-value'});
  });
  assert.deepEqual(await creds.cmdb(),{token:'cmdb-value'});
  assert.equal((await creds.kafka()).KAFKA_PASSWORD,'broker-value');
  assert.equal(calls.length,2);
  for (const {url,options} of calls) {
    assert.equal(url.searchParams.get('sapmaccountpath'),'common');
    assert.equal(url.href.includes(bootstrap),false);
    assert.equal(options.headers.authorization,'Basic '+Buffer.from('app:'+bootstrap).toString('base64'));
  }
});

test('None uses literal values; unused credentials do not require PAM', async () => {
  const password = crypto.randomUUID();
  const chosen = crypto.randomUUID();
  const creds=createCredentials({KAFKA_SECURITY_PROTOCOL:'Ssl', SASLPASSWORDSECRET:'missing', CMDBUILD_USERNAME:'reader',
    CMDBUILD_PASSWORD:password, SECRETS_PROVIDER:'None'},{pamFailures:0});
  assert.equal(await creds.kafka(),undefined);
  assert.deepEqual(await creds.cmdb(),{username:'reader',password});
  const direct=createCredentials({SASLPASSWORDSECRET:'missing',SASLPASSWORD:chosen},{pamFailures:0});
  assert.equal((await direct.kafka()).KAFKA_PASSWORD,chosen);
});

test('configuration errors fail before network access and expose no secret id', async () => {
  let calls=0;
  for (const patch of [{PAMURL:'http://plain.test'}, {SECRETS_PROVIDER:'None'}, {PAMTOKEN:''},
    {PAMTOKEN:'aapm://nested'}, {KAFKA_PASSWORD:'secret://missingpath'}, {PAMURL:'https://pam.test/?token=private'}]) {
    const creds=createCredentials({...config,...patch},{pamFailures:0},async()=>calls++);
    await assert.rejects(creds.kafka(),{message:'pam_config_invalid'});
  }
  assert.equal(calls,0);
});

test('PAM failures are sanitized, counted and retried without caching a failure', async () => {
  const password = crypto.randomUUID();
  const responses = [new Error('private-request-url'),new Response('private',{status:403}),
    Response.json({}),Response.json({password:'secret://unresolved'}),Response.json({password})];
  const counters={pamFailures:0};
  const creds=createCredentials({...config,CMDBUILD_TOKEN:'',CMDBUILD_PASSWORD:'secret://path.db'},counters,async()=>{
    const result=responses.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  for(let i=0;i<4;i++) await assert.rejects(creds.cmdb(),{message:'pam_unavailable'});
  assert.equal((await creds.cmdb()).password,password);
  assert.equal(counters.pamFailures,4);
});
