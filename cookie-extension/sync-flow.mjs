import { errorKind, duplicatePlatforms, entryAction, entryArgs, entryKey, platformName, syncVerification } from './options-model.mjs';

const invalidStatus={code:'INVALID_RESPONSE',message:'后台状态与本次同步账号不一致，请重新检查。'};
const inactiveGrant={code:'COOKIE_SYNC_UNAUTHORIZED',message:'此账号的同步授权已失效，请重新授权。'};
const idPattern=/^[A-Za-z0-9_-]{1,128}$/;
const accountId=entry=>entry.account.id || entry.accountId;
function sameAccount(entry,account){
  return !!account && account.id === accountId(entry) && account.platform === entry.account.platform
    && account.familyId === entry.account.familyId;
}
function boundConnection(connection,account){
  return connection?.identityBound === true && Number.isSafeInteger(connection.expiresAt) && connection.expiresAt > Date.now()
    && connection.accountId === account.id && connection.platform === account.platform;
}
function readAccount(entry,status){
  if(!entry.family) return status?.connection?.id === entry.id ? status : null;
  if(status?.id !== entry.id || status.baseUrl !== entry.baseUrl || status.family?.id !== entry.account.familyId) return null;
  if(status.connection?.expiresAt <= Date.now()) return {revoked:true};
  if(status.connection?.id !== entry.id || !Number.isSafeInteger(status.connection.expiresAt) || !Array.isArray(status.accounts)) return null;
  const matches=status.accounts.filter(record=>record?.account?.id === accountId(entry));
  if(matches.length > 1) return null;
  if(!matches.length || !matches[0].selected) return {revoked:true};
  return matches[0];
}

// UI flow state holds only masked previews and single-use confirmation proofs, never Cookie values.
export function createSyncFlow({ call, changed = () => {}, refresh = async () => {} }) {
  let generation=0, state=null, running=false;
  const emit=()=>changed(state);
  const active=version=>version === generation && state;
  const setResult=(entry,patch,original=entry)=>{
    const key=entryKey(original), index=state.results.findIndex(result=>entryKey(result.entry) === key);
    if (index === -1) state.results.push({entry,...patch}); else state.results[index]={entry,...patch};
  };
  const normalizeError=error=>({code:error.code || '',status:error.status || 0,message:error.message || '操作未完成，请重试。'});
  const setError=(entry,error)=>setResult(entry,{status:'error',confirmation:null,error:normalizeError(error)});
  function setVerification(entry,data,confirmation) {
    const account=data?.account;
    const platform=entry.account.platform;
    const creates=entry.family && entry.unconfigured && entry.accountId === `platform-${platform}` && confirmation?.createPlatform === platform;
    const matches=creates && account?.id && idPattern.test(account.id) && account.id !== entry.accountId
      && account.platform === platform && account.familyId === entry.account.familyId;
    if(account && !(matches || !creates && sameAccount(entry,account))) { setError(entry,invalidStatus); return; }
    const connection=data?.connection;
    if(connection && (!account || !boundConnection(connection,account) || entry.connection?.id && entry.connection.id !== connection.id)) {
      setError(entry,invalidStatus); return;
    }
    const next=account ? {...entry,account,connection:connection || entry.connection} : entry;
    if(matches){
      Object.assign(next,{accountId:account.id,unconfigured:false});
      state.entries=state.entries.map(current=>entryKey(current) === entryKey(entry) ? next : current);
    }
    const submittedAt=connection?.lastSyncAt;
    const verification=syncVerification({...data,submittedAt});
    setResult(next,{status:verification.status,verification,submittedAt,retryAt:data?.retryAt,confirmation:null,error:null},entry);
  }
  async function finish(version,phase) {
    if (!active(version)) return;
    state.phase=phase; running=false; emit();
    await refresh();
  }
  async function check(entries,version) {
    running=true;
    for (const entry of entries) {
      if (!active(version)) break;
      try {
        const fresh=entry.connection?.identityBound;
        let data;
        try { data=await call(entryAction(entry,fresh ? 'sync' : 'previewSync'),entryArgs(entry)); }
        catch (error) {
          if (!active(version)) break;
          if (!fresh || !['NOT_CONFIRMED','COOKIE_CONFIRMATION_REQUIRED'].includes(error.code)) throw error;
          data=await call(entryAction(entry,'previewSync'),entryArgs(entry));
        }
        if (!active(version)) break;
        if (data?.token) setResult(entry,{status:'confirm',confirmation:data,error:null});
        else if (data?.pending || data?.paused) setResult(entry,{status:'error',error:{code:'BUSY',message:'此平台仍有同步正在处理，请稍后重试。'},confirmation:null});
        else setVerification(entry,data);
      } catch (error) { if (active(version)) setResult(entry,{status:'error',confirmation:null,error:normalizeError(error)}); }
      if (active(version)) emit();
    }
    if (active(version)) await finish(version,state.results.some(result=>result.status === 'confirm') ? 'confirm' : 'result');
  }
  async function start(role,entries) {
    if (running) return;
    const duplicates=duplicatePlatforms(entries.map(entry=>({...entry,selected:true})));
    if (duplicates.length) throw new Error(`请先在管理平台中选择${duplicates.map(platformName).join('、')}的唯一账号。`);
    if (!entries.length) throw new Error('请先选择要同步的平台。');
    const canceled=cancel(false),version=generation;
    running=true;
    await canceled;
    if (version !== generation) return;
    state={role,entries:[...entries],results:[],phase:'checking'}; emit();
    await check(entries,version);
  }
  async function confirm() {
    if (!state || running) return;
    const version=generation, pending=state.results.filter(result=>result.status === 'confirm');
    state.phase='syncing'; running=true; emit();
    for (const result of pending) {
      if (!active(version)) break;
      try {
        const data=await call(entryAction(result.entry,'confirmSync'),{...entryArgs(result.entry),confirmation:result.confirmation});
        if (!active(version)) break;
        if (data?.pending) throw Object.assign(new Error('此平台仍在处理中，请稍后重新检查。'),{code:'BUSY'});
        setVerification(result.entry,data,result.confirmation);
      } catch (error) { if (active(version)) setResult(result.entry,{status:'error',confirmation:null,error:normalizeError(error)}); }
      if (active(version)) emit();
    }
    await finish(version,'result');
  }
  async function retry(entry) {
    if (!state || running || !state.entries.some(item=>entryKey(item) === entryKey(entry))) return;
    state.results=state.results.filter(result=>entryKey(result.entry) !== entryKey(entry));
    state.phase='checking'; emit(); await check([entry],generation);
  }
  function updateVerification(results,scope,status,error) {
    if (!state || running) return;
    let changed=false;
    for (const result of results) {
      const entry=result.entry;
      if (!result.verification || !state.results.includes(result) || entry.id !== scope.id) continue;
      if (Boolean(entry.family) !== scope.family || entry.baseUrl !== scope.baseUrl) continue;
      if(error){
        if(errorKind(error)==='authorization' || error.code==='INVALID_RESPONSE'){ setError(entry,error); changed=true; }
        continue;
      }
      const record=readAccount(entry,status);
      if(record?.revoked || record?.connection === null){ setError(entry,inactiveGrant); changed=true; continue; }
      const account=record?.account, connection=record?.connection;
      if(!sameAccount(entry,account) || !boundConnection(connection,account) || entry.connection?.id && entry.connection.id !== connection.id){
        setError(entry,invalidStatus); changed=true; continue;
      }
      if(!Number.isSafeInteger(account.credentialVersion)){ setError(entry,invalidStatus); changed=true; continue; }
      if(account.credentialVersion < entry.account.credentialVersion) continue;
      if(result.submittedAt && !(connection.lastSyncAt >= result.submittedAt)) continue;
      const retryAt=account.status === entry.account.status && result.retryAt > Date.now() && !result.verification.watch ? result.retryAt : undefined;
      const verification=syncVerification({account,submittedAt:result.submittedAt,retryAt});
      if (result.verification.watch && verification.watch) continue;
      if (JSON.stringify(verification) === JSON.stringify(result.verification)) continue;
      const next={...entry,account,connection};
      setResult(next,{status:verification.status,verification,submittedAt:result.submittedAt,confirmation:null,error:null});
      changed=true;
    }
    if (changed) emit();
  }
  async function cancel(notify=true) {
    const old=state; generation++; state=null; running=false;
    if (notify) emit();
    if (old) await Promise.allSettled(old.entries.map(entry=>call(entryAction(entry,'cancelSync'),entryArgs(entry))));
  }
  return {start,confirm,retry,cancel,updateVerification,get state(){return state;},get running(){return running;}};
}
