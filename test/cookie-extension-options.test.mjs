import test from 'node:test';
import assert from 'node:assert/strict';
import {rolesFrom,entryStatus,syncVerification,errorKind,selectionChanges,entryKey,escapeHtml} from '../cookie-extension/options-model.mjs';
const item=(id,platform='jd',baseUrl='https://a.example')=>({id,baseUrl,account:{id:'account-'+id,familyId:'family',familyName:'家人',platform,status:'configured'},connection:{identityBound:true,lastSyncAt:123},auto:false});
test('UI grouping preserves backend boundaries and legacy grant scope',()=>{
  const roles=rolesFrom([item('a'),item('b','pdd'),item('c','jd','https://b.example')],[],'https://a.example');
  assert.equal(roles.length,1); assert.deepEqual(roles[0].entries.map(e=>e.id),['a','b']);
  assert.ok(roles[0].entries.every(e=>e.selected && !e.family));
  assert.equal(rolesFrom([],[],'https://a.example').length,0);
});
test('saved credentials never imply successful collection',()=>{
  const entry=item('a'); assert.equal(entryStatus(entry).label,'等待后台验证');
  entry.account.status='ok'; assert.equal(entryStatus(entry).kind,'verified');
  entry.account.status='error'; assert.equal(entryStatus(entry).label,'后台验证失败');
  entry.account.status='expired'; assert.equal(entryStatus(entry).action,'去登录');
  entry.error='权限未授予'; entry.errorCode='PERMISSION_REQUIRED'; assert.equal(entryStatus(entry).action,'授予权限');
});
test('account conflicts, missing login and outages have different remedies',()=>{
  assert.equal(errorKind({code:'COOKIE_IDENTITY_MISMATCH'}),'conflict');
  assert.equal(errorKind({code:'IDENTITY_MISSING'}),'login');
  assert.equal(errorKind({code:'NETWORK_ERROR'}),'network');
  assert.equal(errorKind({error:'浏览器登录的账号与后台授权账号不一致'}),'conflict');
});
test('platform management rejects ambiguous targets, deselection clears auto only for that target',()=>{
  const a=item('a'),b=item('b'),p=item('p','pdd'); const entries=[a,b,p];
  assert.throws(()=>selectionChanges(entries,[entryKey(a),entryKey(b)],[]),/只能选择一个/);
  const changed=selectionChanges(entries,[entryKey(a)],[entryKey(a),entryKey(p)]);
  assert.equal(changed[0].auto,true); assert.equal(changed[2].auto,false); assert.equal(changed[2].selected,false);
  assert.equal(changed[0].entry,a); assert.equal(changed[2].entry,p);
  assert.equal(a.selected,undefined);
});
test('backend-controlled names are escaped before HTML rendering',()=>{assert.equal(escapeHtml('<img src=x onerror="x">'), '&lt;img src=x onerror=&quot;x&quot;&gt;');});


test('a completed request can still require login validation, waiting or a manual retry',()=>{
  const retryAt=Date.UTC(2026,11,26,7,12);
  const account={platform:'taobao',status:'expired',enabled:true,recheckLogin:true};
  const expired=syncVerification({account,retryAt});
  assert.equal(expired.status,'unverified');
  assert.equal(expired.label,'登录验证暂未开始');
  assert.equal(syncVerification({account}).label,'登录验证未通过');
  assert.equal(expired.action,'重新检查');
  assert.match(expired.detail,/后重新检查/);
  assert.match(syncVerification({account:{status:'expired'}}).detail,/后台手动采集/);

  const scheduled=syncVerification({account:{status:'configured'},jobState:'queued',retryAt});
  assert.equal(scheduled.status,'awaiting');
  assert.equal(scheduled.watch,true);
  assert.match(scheduled.detail,/后台预计.*验证/);
  assert.equal(scheduled.action,undefined);
  assert.equal(syncVerification({account:{status:'ok'},jobState:'running'}).status,'awaiting');
  assert.equal(syncVerification({account:{status:'ok'}}).label,'后台最近采集成功');
  assert.equal(syncVerification({account:{status:'error'}}).status,'unverified');
  assert.equal(syncVerification({account:{status:'ok'},jobState:'error'}).status,'unverified');
  assert.equal(syncVerification({account:{status:'ok',enabled:false},jobState:'queued'}).label,'后台账号已停用');
  assert.equal(syncVerification({account:{status:'disabled'}}).status,'unverified');
  assert.equal(syncVerification({changed:true}).label,'等待后台验证');
});

test('an expired bound, selected Taobao account offers a platform-specific recheck',()=>{
  const entry={selected:true,connection:{identityBound:true},account:{platform:'taobao',status:'expired',enabled:true}};
  assert.equal(entryStatus(entry).action,'去登录');
  assert.match(entryStatus(entry).detail,/后台手动采集/);
  assert.ok(!syncVerification(entry).action);
  entry.account.recheckLogin=true;
  assert.equal(entryStatus(entry).action,'重新验证');
  assert.equal(entryStatus({...entry,selected:false}).action,'去登录');
  assert.equal(entryStatus({...entry,account:{...entry.account,platform:'pdd'}}).action,'去登录');
  assert.equal(entryStatus({...entry,account:{...entry.account,enabled:false}}).action,'查看详情');
});


test('ongoing verification overrides an old account status while cooldown and failure provide remedies',()=>{
  const retryAt=Date.UTC(2026,11,26,7,12);
  for (const platform of ['taobao','jd','pdd']) {
    const account={platform,status:'expired'};
    assert.equal(syncVerification({account}).login,true);
    assert.equal(syncVerification({account:{...account,verificationState:'queued'}}).status,'awaiting');
    assert.equal(syncVerification({account:{...account,status:'ok',verificationState:'running'}}).status,'awaiting');
  }
  const cooldown=syncVerification({account:{status:'ok'},jobState:'cooldown',retryAt});
  assert.equal(cooldown.status,'unverified');
  assert.equal(cooldown.action,'重新检查');
  assert.match(cooldown.detail,/后重新检查/);
  assert.match(syncVerification({account:{status:'error'}}).detail,/后台手动采集/);
  const modern={...item('taobao','taobao'),selected:true};
  modern.account={...modern.account,status:'error',recheckLogin:true};
  assert.equal(entryStatus(modern).action,'重新验证');
  assert.equal(syncVerification({account:modern.account}).action,'重新检查');
  modern.account.status='ok';
  assert.equal(entryStatus(modern).label,'后台最近采集成功');
  assert.match(entryStatus(modern).detail,/登录信息提交于/);
});
