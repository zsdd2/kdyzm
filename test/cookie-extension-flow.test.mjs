import test from 'node:test';
import assert from 'node:assert/strict';
import {createSyncFlow} from '../cookie-extension/sync-flow.mjs';
const baseUrl='https://fixture.invalid', expiresAt=Date.UTC(2100,0,1);
const scope={id:'group',family:true,baseUrl};
const entry=(platform,bound=false,id=platform)=>({
  ...scope,accountId:id,selected:true,account:{id,platform,familyId:'family',credentialVersion:1},
  connection:{id:`child-${id}`,accountId:id,platform,expiresAt,identityBound:bound,lastSyncAt:1234},
});
const outcome=(entry,status,account={})=>({account:{...entry.account,status,...account},connection:entry.connection});
const snapshot=(...accounts)=>({...scope,family:{id:'family'},connection:{id:scope.id,expiresAt},accounts});
const record=(entry,status,account={})=>({...outcome(entry,status,account),selected:true});

test('logged-in platforms finish independently and first identities wait for one confirmation',async()=>{
  const calls=[];
  const flow=createSyncFlow({call:async(action,args)=>{calls.push([action,args.accountId]);
    if(args.accountId === 'pdd') throw Object.assign(new Error('missing login'),{code:'IDENTITY_MISSING'});
    if(action.endsWith('previewSync')) return {token:'proof',identityHint:'masked',account:{platform:args.accountId}};
    return {changed:true};
  }});
  await flow.start({name:'家人'},[entry('taobao',true),entry('jd'),entry('pdd')]);
  assert.equal(flow.state.phase,'confirm');
  assert.deepEqual(flow.state.results.map(r=>r.status),['synced','confirm','error']);
  assert.equal(calls.filter(([action])=>action.endsWith('confirmSync')).length,0);
  await flow.confirm(); assert.deepEqual(flow.state.results.map(r=>r.status),['synced','synced','error']);
});
test('cancel while checking prevents stale confirmation and next-platform reads',async()=>{
  let resolve; const gate=new Promise(r=>resolve=r); const calls=[];
  const flow=createSyncFlow({call:async(action)=>{calls.push(action);if(action.endsWith('previewSync')) return gate; return {};}});
  const pending=flow.start({name:'A'},[entry('jd'),entry('pdd')]);
  await new Promise(r=>setImmediate(r)); await flow.cancel(); resolve({token:'stale'}); await pending;
  assert.equal(flow.state,null); assert.equal(calls.filter(a=>a.endsWith('previewSync')).length,1);
  assert.equal(calls.filter(a=>a.endsWith('cancelSync')).length,2);
  await flow.confirm(); assert.equal(calls.some(a=>a.endsWith('confirmSync')),false);
});
test('returning from login retries only pending platform and retains role',async()=>{
  let ready=false; const calls=[];
  const flow=createSyncFlow({call:async(action,args)=>{calls.push([action,args.accountId]);if(args.accountId === 'pdd' && !ready) throw Object.assign(new Error('login'),{code:'LOGIN_REQUIRED'});return {changed:true};}});
  const jd=entry('jd',true),pdd=entry('pdd',true);
  await flow.start({name:'original'},[jd,pdd]); ready=true; await flow.retry(pdd);
  assert.equal(flow.state.role.name,'original'); assert.equal(calls.filter(([action,id])=>action.endsWith(':sync') && id === 'jd').length,1);
  assert.deepEqual(flow.state.results.map(r=>r.status),['synced','synced']);
});
test('ambiguous targets fail before any cookie or network action',async()=>{
  let calls=0; const flow=createSyncFlow({call:async()=>{calls++;}});
  await assert.rejects(flow.start({},[entry('jd'),{...entry('jd'),accountId:'other'}]),/唯一账号/); assert.equal(calls,0);
});

test('cancel during previous-flow cleanup cannot restart a new sync',async()=>{
  let release; const cleanup=new Promise(resolve=>release=resolve); const calls=[];
  const flow=createSyncFlow({call:async action=>{calls.push(action);if(action.endsWith('cancelSync'))await cleanup;return {changed:true};}});
  await flow.start({name:'old'},[entry('jd',true)]);
  const next=flow.start({name:'new'},[entry('pdd',true)]);
  await flow.cancel(); release(); await next;
  assert.equal(flow.state,null); assert.equal(flow.running,false);
  assert.equal(calls.filter(action=>action.endsWith(':sync')).length,1);
});

test('simultaneous starts during cleanup reserve one active flow',async()=>{
  let release; const cleanup=new Promise(resolve=>release=resolve); const calls=[];
  const flow=createSyncFlow({call:async(action,args)=>{calls.push([action,args.accountId]);if(action.endsWith('cancelSync'))await cleanup;return {changed:true};}});
  await flow.start({name:'old'},[entry('jd',true)]);
  const next=flow.start({name:'new'},[entry('pdd',true)]);
  await flow.start({name:'duplicate'},[entry('taobao',true)]); release(); await next;
  assert.equal(flow.state.role.name,'new');
  assert.deepEqual(calls.filter(([action])=>action.endsWith(':sync')).map(([,id])=>id),['jd','pdd']);
});


test('verification uses read-only status responses and preserves other platforms results',async()=>{
  const taobao=entry('taobao',true), jd=entry('jd',true);
  const calls=[];
  const flow=createSyncFlow({call:async(action,args)=>{
    calls.push([action,args.accountId]);
    return args.accountId==='taobao' ? outcome(taobao,'syncing') : outcome(jd,'ok');
  }});
  await flow.start({name:'mock'},[taobao,jd]);
  const [waiting,verified]=flow.state.results;
  assert.equal(waiting.status,'awaiting');
  assert.equal(verified.status,'verified');
  flow.updateVerification([waiting,verified],scope,snapshot(record(taobao,'expired',{recheckLogin:true}),record(jd,'ok')));
  assert.equal(flow.state.results[0].status,'unverified');
  assert.equal(flow.state.results[1],verified);
  assert.deepEqual(calls,[['family:sync','taobao'],['family:sync','jd']]);
});

test('an older status response cannot replace a later retry or restore a canceled result',async()=>{
  const taobao=entry('taobao',true);
  const flow=createSyncFlow({call:async()=>({...outcome(taobao,'configured'),jobState:'queued'})});
  await flow.start({name:'mock'},[taobao]);
  const previous=flow.state.results[0];
  await flow.retry(taobao);
  const current=flow.state.results[0];
  const ready=snapshot(record(taobao,'ok'));
  flow.updateVerification([previous],scope,ready);
  assert.equal(flow.state.results[0],current);
  flow.updateVerification([current],scope,ready);
  assert.equal(flow.state.results[0].status,'verified');
  await flow.cancel();
  flow.updateVerification([current],scope,ready);
  assert.equal(flow.state,null);
});

test('failed local refresh leaves the submitted result visible',async()=>{
  const snapshots=[];
  const flow=createSyncFlow({
    call:async()=>outcome(entry('taobao',true),'expired',{recheckLogin:true}),
    changed:state=>snapshots.push([state.phase,state.results[0]?.status]),
    refresh:async()=>{throw Error('status unavailable');},
  });
  await assert.rejects(flow.start({name:'mock'},[entry('taobao',true)]),/status unavailable/);
  assert.deepEqual(snapshots.at(-1),['result','unverified']);
});


test('first account confirmation uses the new account id for later status and retry',async()=>{
  const placeholder={...entry('taobao',false,'platform-taobao'),unconfigured:true,connection:null};
  const created=entry('taobao',true,'new-taobao');
  const calls=[];
  const flow=createSyncFlow({call:async(action,args)=>{
    calls.push([action,args.accountId]);
    if(action==='family:previewSync') return {token:'mock-proof',createPlatform:'taobao'};
    return outcome(created,'configured');
  }});
  await flow.start({},[placeholder]); await flow.confirm();
  assert.equal(flow.state.entries[0].accountId,created.accountId);
  const waiting=flow.state.results[0];
  assert.equal(waiting.entry.accountId,created.accountId);
  flow.updateVerification([waiting],scope,snapshot(record(created,'ok',{verificationState:'running'})));
  assert.equal(flow.state.results[0].status,'awaiting');
  flow.updateVerification([waiting],scope,snapshot(record(created,'error',{recheckLogin:true})));
  assert.equal(flow.state.results[0].verification.action,'重新检查');
  await flow.retry(flow.state.results[0].entry);
  assert.deepEqual(calls,[['family:previewSync','platform-taobao'],['family:confirmSync','platform-taobao'],['family:sync','new-taobao']]);
});

test('status errors, revoked grants and mismatched identities cannot show a success',async t=>{
  const taobao=entry('taobao',true);
  const correct=record(taobao,'ok');
  const cases=[
    ['wrong grant', {...snapshot(correct),id:'another-group'}],
    ['wrong family', {...snapshot(correct),family:{id:'another-family'}}],
    ['different account', snapshot(record(entry('taobao',true,'another-account'),'ok'))],
    ['wrong platform', snapshot({...correct,account:{...correct.account,platform:'jd'}})],
    ['not selected', snapshot({...correct,selected:false})],
    ['revoked child', snapshot({...correct,connection:null})],
    ['replacement child', snapshot({...correct,connection:{...correct.connection,id:'another-child'}})],
    ['invalid data', snapshot(null)],
  ];
  for(const [name,data] of cases) await t.test(name,async()=>{
    const flow=createSyncFlow({call:async()=>outcome(taobao,'configured')});
    await flow.start({},[taobao]);
    flow.updateVerification([...flow.state.results],scope,data);
    assert.equal(flow.state.results[0].status,'error');
  });
  const flow=createSyncFlow({call:async()=>outcome(taobao,'ok')});
  await flow.start({},[taobao]);
  flow.updateVerification([...flow.state.results],scope,null,{code:'COOKIE_SYNC_UNAUTHORIZED',status:401});
  assert.equal(flow.state.results[0].status,'error');
});

test('a status observation from before the submission is ignored',async()=>{
  const taobao=entry('taobao',true);
  const flow=createSyncFlow({call:async()=>outcome(taobao,'configured',{credentialVersion:2})});
  await flow.start({},[taobao]);
  const [waiting]=flow.state.results;
  flow.updateVerification([waiting],scope,snapshot(record(taobao,'ok')));
  assert.equal(flow.state.results[0],waiting);
  const oldConnection={...taobao.connection,lastSyncAt:taobao.connection.lastSyncAt-1};
  const old={...record(taobao,'ok',{credentialVersion:2}),connection:oldConnection};
  flow.updateVerification([waiting],scope,snapshot(old));
  assert.equal(flow.state.results[0],waiting);
  flow.updateVerification([waiting],scope,snapshot(record(taobao,'ok',{credentialVersion:2})));
  assert.equal(flow.state.results[0].status,'verified');
  assert.match(flow.state.results[0].verification.detail,/提交于/);
});
