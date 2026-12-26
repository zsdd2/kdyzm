import { PLATFORMS, baseOrigin, pairingInput, errorText, platformForDomain } from './core.mjs';
import { rolesFrom, entryKey, entryArgs, entryAction, entryStatus, errorKind, selectionChanges, platformOrder, platformName, formatDate, escapeHtml as esc } from './options-model.mjs';
import { createSyncFlow } from './sync-flow.mjs';
import { icon } from './icons.mjs';
const $=id=>document.getElementById(id), dialog=$('flow-dialog'), content=$('dialog-content');
const version=chrome.runtime.getManifest().version, releasePage=`https://github.com/zsdd2/kdyzm/releases/tag/cookie-extension-v${version}`;
let settings={baseUrl:'',name:'我的 Chrome',baseUrls:[]}, legacy=[], groups=[], roles=[];
let pending=null, pair=null, roleKey='', mode='', connection='checking', modalVersion=0;
let busy=false, active=true, refreshBusy=false, pollBusy=false, pollTimer, loginTimer, refreshTimer, lastFocus=null, pendingLogin=null;
const verificationDelays=[2000,4000,6000,10000,15000];
let verificationTimer, verificationState, verificationChecks=0;
const role=()=>roles.find(item=>item.key===roleKey);
const textError=error=>error.message||errorText(error);
const btn=(label,action,kind='primary',attrs='')=>`<button type="button" class="button ${kind}" data-action="${action}" ${attrs}>${label}</button>`;
const logo=id=>`<span class="platform-logo ${id}" aria-hidden="true">${{taobao:'淘',jd:'JD',pdd:'拼'}[id]||''}</span>`;
const host=value=>{try{return new URL(value||settings.baseUrl).host;}catch{return '尚未设置后台';}};
const title=(label,description)=>`<h2 id="dialog-title" tabindex="-1">${label}</h2><p class="dialog-description">${description}</p>`;
const mini=(address=settings.baseUrl)=>`<div class="connection-mini">${icon('cloud')}<span class="host">${esc(host(address))}</span><span class="saved">${address===settings.baseUrl?'已记住':'本次授权目标'}</span></div>`;
const target=(name,address=settings.baseUrl)=>`<div class="target-pill">${icon('user')}<span>同步至 <strong>${esc(name)}</strong></span><span class="target-host">${esc(host(address))}</span></div>`;
const steps=n=>`<div class="progress-steps" aria-label="第 ${n} 步，共 3 步">${[1,2,3].map(i=>`<span class="${i<=n?'active':''}"></span>`).join('')}</div>`;
function notice(message='',failed=false){$('notice').textContent=message;$('notice').className=failed?'error':'';}
async function call(action,args={}){const result=await chrome.runtime.sendMessage({action,...args});if(!result?.ok)throw Object.assign(new Error(result?.message||'插件后台未响应，请重新打开页面。'),{code:result?.code,status:result?.status,platform:result?.platform});return result.data;}
function permissions(platforms=[],address=settings.baseUrl){return chrome.permissions.request({origins:[...new Set([...(address?[baseOrigin(address)+'/*']:[]),...platforms.flatMap(id=>PLATFORMS[id].origins)])]});}
async function requirePermission(promise){if(!await promise)throw Object.assign(new Error('未授予所选站点权限，可以稍后授权并继续。'),{code:'PERMISSION_REQUIRED'});}
function busyControls(){for(const el of content.querySelectorAll('button,input,textarea')){if(el.dataset.action==='close')continue;if(busy){if(!el.hasAttribute('data-previous-disabled'))el.dataset.previousDisabled=String(el.disabled);el.disabled=true;}else if(el.hasAttribute('data-previous-disabled')){el.disabled=el.dataset.previousDisabled==='true';delete el.dataset.previousDisabled;}}}
async function run(fn){if(busy)return;const epoch=modalVersion;busy=true;busyControls();try{await fn();}catch(error){if(epoch===modalVersion&&$('dialog-error'))$('dialog-error').textContent=textError(error);else notice(textError(error),true);}finally{busy=false;busyControls();}}
function shell(view,kicker,body){mode=view;const opening=!dialog.open;if(opening){lastFocus=document.activeElement;modalVersion++;}content.innerHTML=`<div class="dialog-top"><div class="dialog-kicker">${icon('package')}${esc(kicker)}</div><button class="icon-button" data-action="close" aria-label="关闭弹窗">${icon('close')}</button></div><div class="dialog-body">${body}<p id="dialog-error" role="alert"></p></div>`;if(opening)dialog.showModal();busyControls();$('dialog-title')?.focus({preventScroll:true});}
function close(){
  modalVersion++;mode='';pair=null;pendingLogin=null;clearTimeout(loginTimer);stopVerification();
  void flow.cancel().catch(()=>{});if(dialog.open)dialog.close();
}
dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
dialog.addEventListener('close',()=>{if(lastFocus?.isConnected&&!dialog.open)lastFocus.focus();});
async function loadLocal(){const [s,l,g,p]=await Promise.all([call('settings:get'),call('list'),call('family:list'),call('family:pendingRequest')]);settings=s;legacy=l;groups=g;pending=p;roles=rolesFrom(legacy,groups,settings.baseUrl);render();}
function render(){
 const saved=!!settings.baseUrl, label=!saved?'未设置':connection==='checking'?'正在更新':connection==='offline'?'暂时离线':connection==='online'?'已连接':'地址已保存';
 const hosts=settings.baseUrls.length>1?`<select id="backend-select" class="backend-select" aria-label="切换后台">${settings.baseUrls.map(address=>`<option value="${esc(address)}" ${address===settings.baseUrl?'selected':''}>${esc(host(address))}</option>`).join('')}</select>`:`<span class="hostname">${saved?esc(host()):'保存一次，之后自动记住'}</span>`;
 $('main').innerHTML=`<div class="page-heading"><div><p class="eyebrow">CONNECTED. SIMPLY.</p><h1>登录同步</h1><p>把平台登录留给浏览器，把同步交给取件助手。</p></div><span class="page-note">让每一次登录，都刚刚好。</span></div><section class="connection-bar"><span class="connection-icon">${icon('cloud')}</span><div class="connection-copy"><strong>我的后台</strong>${hosts}</div><span class="status ${connection==='online'?'green':connection==='offline'?'amber':'blue'}">${label}</span><button class="icon-button" data-action="address" aria-label="后台地址设置">${icon('chevron')}</button></section>`
 +(connection==='offline'?`<div class="inline-notice">${icon('info')}<span class="notice-copy">暂时无法连接后台，已保留角色授权和上次同步状态。</span>${btn('重试','refresh','small tertiary')}</div>`:'')
 +(pending?`<div class="inline-notice info pending-bar">${icon('clock')}<span class="notice-copy">${pending.expiresAt>Date.now()?'有一份授权申请正在等待后台批准。':'授权申请已过期，原有角色不受影响。'}</span>${btn('查看','waiting','small tinted')}</div>`:'')
 +(roles.length?roles.map(renderRole).join('')+`<button class="add-authorization" data-action="add">${icon('plus')}添加授权<span>绑定后台 · 反向授权</span></button>`:`<section class="role-card empty-state" id="empty"><div class="empty-graphic">${platformOrder.map(logo).join('')}</div><h2>从一次授权开始。</h2><p>选择要同步的平台，连接到你的角色。<br>以后只需一键，登录状态即可同步。</p>${btn(icon('plus')+'添加授权','add')}<p class="compact-note">支持淘宝、京东、拼多多</p></section>`);
}
function renderRole(item){const selected=item.entries.filter(e=>e.selected),auto=selected.filter(e=>e.auto).length;return `<section class="role-card" data-role="${esc(item.key)}"><div class="role-heading"><span class="avatar">${icon('user')}</span><div class="role-title"><h2>${esc(item.name)}</h2><p>${selected.length} 个账号 · ${item.family?'已获得角色授权':'单账号授权'}</p></div><span class="role-tag">${item.family?'角色':'兼容授权'}</span><button class="icon-button" data-action="more" data-role="${esc(item.key)}" aria-label="${esc(item.name)}更多操作">${icon('more')}</button></div>${item.error?`<div class="inline-notice role-error">${icon('info')}<span>${esc(item.error)}</span></div>`:''}<div class="platform-list">${selected.length?selected.map(entry=>renderEntry(entry,item)).join(''):'<p class="compact-note">还没有选择平台，在“管理平台”中添加。</p>'}</div><div class="role-bottom"><div class="role-actions">${btn(icon('sync')+'同步所选平台','sync','primary',`data-role="${esc(item.key)}" ${selected.length?'':'disabled'}`)}${btn('管理平台','manage','tertiary',`data-role="${esc(item.key)}"`)}</div><span class="auto-summary">${icon('sync')}${auto?`自动同步已开启 · ${auto} 个账号`:'自动同步未开启'}</span></div></section>`;}
function entryAttributes(entry,item){
  return `data-entry="${esc(entryKey(entry))}"${item ? ` data-role="${esc(item.key)}"` : ''}`;
}
function renderEntry(entry,item){
  const s=entryStatus(entry), color={verified:'green',pending:'blue',new:'blue',login:'amber',permission:'amber',verify:'amber'}[s.kind]||'red';
  const attrs=entryAttributes(entry,item);
  const account=s.action ? s.label : entry.connection?.identityHint||entry.account.label||'首次同步时核对';
  const stateIcon=icon(s.kind==='verified'?'checkCircle':s.kind==='pending'?'clock':'info');
  return `<div class="platform-row" data-entry="${esc(entryKey(entry))}">${logo(entry.account.platform)}
    <div class="platform-info"><div class="platform-name">${platformName(entry.account.platform)}</div>
    <div class="platform-account">${esc(account)}</div></div>
    <div class="platform-state"><div class="state-label ${color}-text">${stateIcon}${s.label}</div><p>${esc(s.detail)}</p></div>
    <div class="row-action">${s.action ? btn(s.action,'remedy','small tinted',attrs) : ''}
    ${s.kind==='verify' ? btn('打开登录','open-login','small tertiary',attrs) : ''}</div></div>`;
}
function statusTargets(address,verification,onlyVerification){
  const targeted=new Map();
  for(const {entry} of verification){
    if(entry.baseUrl === address) targeted.set(`${entry.family}/${entry.id}`,{id:entry.id,family:!!entry.family});
  }
  if(!onlyVerification){
    for(const group of groups) if(group.baseUrl === address) targeted.set(`true/${group.id}`,{id:group.id,family:true});
    for(const item of legacy) if(item.baseUrl === address) targeted.set(`false/${item.id}`,{id:item.id,family:false});
  }
  return [...targeted.values()];
}
async function refreshActive(verification){
  if(refreshBusy||!active||document.hidden)return;
  const address=settings.baseUrl;if(!address)return;
  refreshBusy=true;
  if(!verification){connection='checking';render();}
  const snapshots=[...(verification || (mode==='flow' && !flow.running ? flow.state?.results : null) || [])];
  const targets=statusTargets(address,snapshots,!!verification);
  const receive=(scope,status,error)=>{
    if(active&&mode==='flow'&&settings.baseUrl===address) flow.updateVerification(snapshots,{...scope,baseUrl:address},status,error);
  };
  try{
    const results=await Promise.allSettled(targets.map(async scope=>{
      try{
        const status=await call(entryAction(scope,'status'),{id:scope.id});
        receive(scope,status);
      }catch(error){
        receive(scope,null,error);
        throw error;
      }
    }));
    if(!active||settings.baseUrl!==address)return;
    if(!verification){
      connection=!results.length?'saved':results.some(r=>r.status==='fulfilled')?'online'
        :results.some(r=>errorKind(r.reason)==='network')?'offline':'saved';
    }
    await loadLocal();
  }finally{refreshBusy=false;}
}
function stopVerification(){
  clearTimeout(verificationTimer);verificationTimer=undefined;verificationState=undefined;verificationChecks=0;
}
function scheduleVerification(state){
  if(state!==verificationState||['checking','syncing'].includes(state.phase)){
    stopVerification();verificationState=state;
  }
  if(!active||mode!=='flow'||document.hidden||verificationTimer||verificationChecks>=verificationDelays.length||flow.running)return;
  if(!state.results.some(result=>result.verification?.watch))return;
  verificationTimer=setTimeout(async()=>{
    verificationTimer=undefined;
    if(!active||mode!=='flow'||document.hidden||flow.state!==state||flow.running)return;
    if(!refreshBusy){
      verificationChecks++;
      await refreshActive(state.results.filter(result=>result.verification?.watch)).catch(()=>{});
    }
    if(flow.state===state)scheduleVerification(state);
  },verificationDelays[verificationChecks]);
}
function chooser(){if(!settings.baseUrl)return addressView();shell('chooser','添加授权',title('选择连接方式','两种方式，同一个目的地。')+mini()+`<div class="choice-list"><button class="choice" data-action="bind"><span class="choice-icon">${icon('link')}</span><span class="choice-copy"><strong>绑定后台</strong><small>已有配对信息，直接连接角色</small></span>${icon('chevron')}</button><button class="choice" data-action="reverse"><span class="choice-icon reverse">${icon('reverse')}</span><span class="choice-copy"><strong>反向授权</strong><small>从这里发起，由后台选择角色并批准</small></span>${icon('chevron')}</button></div><p class="compact-note center">后台地址会自动沿用，无需重复填写。</p>`);}
function addressView(){shell('address','后台设置',title(settings.baseUrl?'你的后台，已记住。':'先连接你的后台。','两种授权方式共用这个地址。')+`<label class="form-label" for="backend-address">后台 HTTPS 地址</label><input type="url" id="backend-address" value="${esc(settings.baseUrl)}" placeholder="https://你的后台地址" autocomplete="off"><p class="input-hint">新地址会独立保存，原有角色授权仍保留。暂时离线也不会清除配置。</p><div class="dialog-actions">${btn('取消','close','tertiary')}${btn('保存地址','save-address')}</div>`);}
function bindView(){pair=null;shell('bind','绑定后台',title('连接到你的角色。','粘贴后台生成的配对信息，下一步选择平台。')+steps(1)+mini()+`<label class="form-label" for="pair-info">配对信息</label><textarea id="pair-info" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="粘贴配对信息或角色配对码"></textarea><p class="input-hint">兼容旧版单平台配对码，保持原授权范围。</p><div class="dialog-actions spread">${btn('返回','add','tertiary')}${btn('下一步'+icon('arrow'),'preview-pair')}</div>`);}
function candidates(){if(pair?.scope!=='family')return[{account:pair.account}];const records=[...pair.accounts];for(const id of platformOrder)if(!records.some(r=>r.account.platform===id))records.push({account:{id:'platform-'+id,platform:id,label:'首次同步时添加'}});return records.sort((a,b)=>platformOrder.indexOf(a.account.platform)-platformOrder.indexOf(b.account.platform));}
function selectView(reverse=false){
 const records=reverse?platformOrder.map(id=>({account:{id,platform:id}})):candidates();
 shell(reverse?'reverse':'select',reverse?'反向授权':'绑定后台',title('选择要同步的平台。',reverse?'先选择平台，再由后台决定授权给哪个角色。':'只读取你选择的平台，之后可以随时修改。')+steps(2)+(reverse?mini():target(pair.family?.name||pair.account.familyName||pair.account.label,pair.baseUrl))
 +(!reverse&&pair.baseUrl!==settings.baseUrl?`<div class="inline-notice">${icon('info')}<span>配对信息指向新的后台。确认后使用上方地址，原授权不会迁移。</span></div>`:'')
 +records.map(({account})=>`<label class="select-row">${logo(account.platform)}<span class="platform-info"><span class="platform-name">${platformName(account.platform)}</span><span class="platform-account" style="display:block">${esc(account.label||'未登录也可稍后补充')}</span></span><input type="checkbox" name="choose" value="${esc(account.id)}" data-platform="${account.platform}" aria-label="选择${platformName(account.platform)} ${esc(account.label||'')}"></label>`).join('')+`<p class="select-note">后续自动同步默认关闭。同平台有多个账号时，选择本次使用的一个。</p><div class="dialog-actions spread">${btn('返回',reverse?'add':'bind','tertiary')}${btn(reverse?'发起授权申请':'确认授权并检查',reverse?'request':'bind-selected','primary','id="selection-next" disabled')}</div>`);
}
function waitingView(){if(!pending)return chooser();const expired=pending.expiresAt<=Date.now();shell('waiting','反向授权',`<div class="status-hero"><div class="status-orb ${expired?'warning':''}">${icon(expired?'clock':'cloud')}</div>${title(expired?'申请已过期。':'等待后台授权。',expired?'后台地址已保留，可重新选择平台发起申请。':'请在后台选择或新建角色，然后批准本次申请。')}</div><div class="wait-progress">${expired?icon('info'):'<span class="spinner"></span>'}<span>${expired?'本次申请已过期':'等待管理员批准'}</span><small>有效至 ${formatDate(pending.expiresAt)}</small></div>${mini(pending.baseUrl)}<p class="compact-note">已选择 ${pending.platforms.map(platformName).join('、')}。未登录的平台可在授权后补充。</p><details class="details"><summary>申请详情</summary><p>申请码：${esc(pending.code)}<br>批准前不会发送平台 Cookie。</p></details><div class="dialog-actions spread">${btn('取消申请','cancel-request','tertiary')}${expired?btn('重新申请','restart-request'):btn('打开后台'+icon('external'),'open-request')}</div>`);}
function manageView(){const current=role();if(!current)return;shell('manage','平台管理',title('按你的习惯，同步。','选择本次同步的平台，按需开启后续自动同步。')+target(current.name)+`<div class="manage-head"><span>平台 / 账号</span><span class="head-right"><span>同步</span><span>自动同步</span></span></div>`+current.entries.map(entry=>`<div class="manage-row">${logo(entry.account.platform)}<span class="platform-info"><span class="platform-name">${platformName(entry.account.platform)}</span><span class="platform-account" style="display:block">${esc(entry.connection?.identityHint||entry.account.label)}</span></span><label class="select-check"><input type="checkbox" name="selected" value="${esc(entryKey(entry))}" data-platform="${entry.account.platform}" aria-label="同步${platformName(entry.account.platform)} ${esc(entry.account.label)}" ${entry.selected?'checked':''}></label><label class="switch"><input type="checkbox" role="switch" name="auto" value="${esc(entryKey(entry))}" aria-label="自动同步${platformName(entry.account.platform)} ${esc(entry.account.label)}" ${entry.auto?'checked':''} ${entry.selected&&entry.connection?.identityBound?'':'disabled'}><i></i></label></div>`).join('')+`<p class="compact-note">首次账号需要先核对再开启自动同步。浏览器退出或休眠时会延迟同步；验证码和扫码仍需你完成。</p><div class="dialog-actions">${btn('取消','close','tertiary')}${btn('保存设置','save-platforms')}</div>`);}
function resultAction(result){
  const label=result.verification?.action||{
    login:'去登录',permission:'授予权限',conflict:'查看账号',authorization:'重新授权',network:'重试',check:'重新检查',error:'查看详情',
  }[errorKind(result.error||{})];
  return btn(label,'result-remedy','small tinted',entryAttributes(result.entry));
}
function confirmationRow({entry,confirmation}){
  return `<div class="account-row">${logo(entry.account.platform)}<div class="platform-info">
    <strong>${platformName(entry.account.platform)}</strong><p>${esc(confirmation.identityHint)}</p></div>
    <span class="subtle-tag">首次核对</span></div>`;
}
function resultRow(result){
  const {entry,error,verification}=result;
  const label=verification?.label||{
    login:'需要登录',permission:'需要授权',conflict:'账号不匹配',authorization:'授权已失效',network:'连接失败',
  }[errorKind(error||{})]||'需要重新检查';
  const detail=verification?.detail ? `<p>${esc(verification.detail)}</p>` : '';
  const diagnostic=error ? `<details class="details"><summary>查看诊断</summary><p class="diagnostic">${esc(error.message)}</p></details>` : '';
  const action=result.status==='verified' ? `<span class="result-check">${icon('checkCircle')}</span>`
    : error||verification?.action ? resultAction(result) : '';
  const login=verification?.login
    ? btn('打开登录','open-login','small tertiary',entryAttributes(entry)) : '';
  return `<div class="account-row" ${entryAttributes(entry)}>${logo(entry.account.platform)}<div class="platform-info">
    <strong>${platformName(entry.account.platform)}</strong><p>${esc(label)}</p>${detail}${diagnostic}</div>
    ${login ? `<div>${action}${login}</div>` : action}</div>`;
}
function flowView(state){
  if(!state||!active)return;
  if(pendingLogin && state.results.some(r=>entryKey(r.entry)===entryKey(pendingLogin.entry)&&(r.status==='confirm'||r.verification))){
    pendingLogin=null;clearTimeout(loginTimer);
  }
  const confirmations=state.results.filter(r=>r.status==='confirm');
  const verified=state.results.filter(r=>r.status==='verified').length;
  const waiting=state.results.some(r=>['awaiting','synced'].includes(r.status));
  const checking=['checking','syncing'].includes(state.phase);
  const complete=verified===state.entries.length;
  const review=state.results.some(r=>r.status==='error'||r.status==='unverified');
  const label=checking ? (state.phase==='checking'?'正在检查并同步。':'正在同步所选平台。')
    : confirmations.length?'确认一次，安心同步。':complete?`${verified} 个平台最近采集成功。`
      : review?'还有平台需要处理。':'等待后台验证。';
  const description=checking?'各平台独立处理，缺少登录可以稍后补充。'
    : confirmations.length?'请确认这些账号属于目标角色；已核对过的账号会直接提交同步。'
      : waiting?'登录信息提交后，实际有效性以后台验证结果为准。':review?'请按各平台的提示继续。':'';
  const header=description ? title(label,description) : `<h2 id="dialog-title" tabindex="-1">${label}</h2>`;
  const first=confirmations.length ? `<div id="confirm-accounts">${confirmations.map(confirmationRow).join('')}</div>` : '';
  const results=state.results.filter(r=>r.status!=='confirm').map(resultRow).join('');
  const checkButton=!checking&&confirmations.length ? btn(`确认并同步 ${confirmations.length} 个平台`,'confirm-sync') : '';
  shell('flow',confirmations.length?'账号核对':'同步结果',`<div class="status-hero">
    <div class="status-orb ${!checking&&complete?'success':''}">
    ${checking?'<span class="spinner"></span>':icon(complete?'check':'cloud')}</div>${header}</div>
    ${target(state.role.name,state.role.baseUrl)}${first}<div class="result-list" id="results">${results}</div>
    <div class="dialog-actions">${btn(checking?'取消本次同步':'完成','close',confirmations.length?'tertiary':'secondary')}${checkButton}</div>`);
  scheduleVerification(state);
}
const flow=createSyncFlow({call,changed:flowView,refresh:loadLocal});
function settingsView(){shell('settings','取件助手',title('设置','常用的保持简单，更多的留在这里。')+`<section class="settings-section"><h3>连接</h3><div class="settings-group"><button class="setting-row" data-action="address">${icon('cloud')}<span class="setting-copy">后台地址<small>${esc(settings.baseUrl||'尚未设置')}</small></span>${icon('chevron')}</button><button class="setting-row" data-action="name">${icon('monitor')}<span class="setting-copy">浏览器名称</span><span>${esc(settings.name)}</span>${icon('chevron')}</button></div></section><section class="settings-section"><h3>版本与更新</h3><div class="settings-group"><button class="setting-row" data-action="update">${icon('download')}<span class="setting-copy">本地覆盖更新<small>保留当前目录和授权设置</small></span><span>${esc(version)}</span>${icon('chevron')}</button></div></section><section class="settings-section"><h3>帮助</h3><div class="settings-group"><button class="setting-row" data-action="refresh">${icon('sync')}<span class="setting-copy">刷新后台状态</span>${icon('chevron')}</button><button class="setting-row" data-action="diagnostics">${icon('info')}<span class="setting-copy">连接诊断</span>${icon('chevron')}</button></div></section><div class="dialog-actions">${btn('完成','close')}</div>`);}
function updateView(){shell('update','本地升级',`<div class="status-hero"><div class="status-orb">${icon('download')}</div>${title('更新软件，保留习惯。','在原目录覆盖更新，继续使用同一个插件。')}</div><div class="update-version"><span class="version-number">${esc(version)}<small>当前版本</small></span></div><ol class="update-steps"><li><span class="step-number">1</span><div><strong>打开本地更新工具</strong><p>首次选择 Chrome 当前加载的插件目录，之后自动记住。</p></div></li><li><span class="step-number">2</span><div><strong>确认版本与原目录</strong><p>更新工具校验安装包并备份，失败恢复原文件。</p></div></li><li><span class="step-number">3</span><div><strong>重新加载插件</strong><p>覆盖完成后点击下方按钮，无需卸载或重新配对。</p></div></li></ol><div class="dialog-actions">${btn('检查更新 / 获取工具','get-update','secondary')}${btn('重新加载插件','reload-confirm')}</div><p class="compact-note">也可直接使用安装包中的 Update-CookieExtension.cmd。覆盖前请结束正在进行的同步。</p>`);}
function moreView(){const current=role();if(!current)return;shell('more','角色设置',title(esc(current.name),'管理此角色的同步授权。')+target(current.name)+`<div class="settings-group"><div class="setting-row">${icon('shield')}<span class="setting-copy">授权范围<small>${current.family?'此角色内支持的平台':'仅以下单账号授权，不扩展权限'}</small></span></div>${current.entries.map(entry=>`<div class="setting-row"><span class="setting-copy">${platformName(entry.account.platform)}<small>${esc(entry.account.label)}</small></span><span>${formatDate(entry.connection?.expiresAt||current.expiresAt)}</span></div>`).join('')}</div><div class="dialog-actions spread">${btn('撤销授权','revoke-confirm','danger')}${btn('完成','close','secondary')}</div>`);}
function detailsView(entry,error){shell('details','平台诊断',title(errorKind(error)==='conflict'?'这个账号，暂时不同。':'查看平台状态','不会自动替换已有账号。按提示处理后，再重新同步。')+target(role()?.name||flow.state?.role.name||'当前角色')+`<div class="account-row">${logo(entry.account.platform)}<div class="platform-info"><strong>${platformName(entry.account.platform)}</strong><p>后台已核对账号：${esc(entry.connection?.identityHint||'尚未核对')}</p></div></div><p class="detail-error">${esc(error.message||error.error||entryStatus(entry).detail)}</p><div class="dialog-actions">${btn('关闭','close','tertiary')}${btn('打开平台登录','open-login','secondary',`data-entry="${esc(entryKey(entry))}"`)}${btn('重新检查','retry-entry','primary',`data-entry="${esc(entryKey(entry))}"`)}</div>`);}
function loginView(entry){pendingLogin={entry,version:modalVersion,started:Date.now()};shell('login','补充平台登录',`<div class="status-hero"><div style="display:flex;justify-content:center;margin-bottom:22px">${logo(entry.account.platform)}</div>${title(`登录${platformName(entry.account.platform)}，然后回来。`,'请在安装此插件的同一个 Chrome 用户配置中完成登录。')}</div>${target(flow.state?.role.name||role()?.name||'当前角色')}<div class="inline-notice info">${icon('info')}<span>返回后会重新检查此平台，已同步的平台无需重复操作。</span></div><div class="dialog-actions">${btn('重新检查','retry-entry','secondary',`data-entry="${esc(entryKey(entry))}"`)}${btn('打开平台'+icon('external'),'open-login','primary',`data-entry="${esc(entryKey(entry))}"`)}</div><p class="compact-note center">拼多多支持开发者工具中的平板模拟模式。</p>`);pendingLogin.version=modalVersion;}
function findEntry(key){return roles.flatMap(item=>item.entries).find(entry=>entryKey(entry)===key)||flow.state?.entries.find(entry=>entryKey(entry)===key);}
async function retryEntry(entry){if(flow.state?.entries.some(item=>entryKey(item)===entryKey(entry)))await flow.retry(entry);else await flow.start(role(),[entry]);}
function autoRecheck(){if(!pendingLogin||!active||document.hidden||busy||flow.running)return;const saved=pendingLogin;clearTimeout(loginTimer);loginTimer=setTimeout(()=>{if(saved!==pendingLogin||saved.version!==modalVersion||!active||document.hidden||busy)return;void run(()=>retryEntry(saved.entry));},650);}
async function poll(){
 clearTimeout(pollTimer);if(!pending||!active||document.hidden)return;if(pending.expiresAt<=Date.now()){if(mode==='waiting')waitingView();return;}if(busy||pollBusy){pollTimer=setTimeout(poll,3000);return;}
 const requestId=pending.requestId,epoch=modalVersion,continueFlow=mode==='waiting';pollBusy=true;
 try{const result=await call('family:pollRequest');if(pending?.requestId!==requestId||!active)return;if(result.status==='approved'){
  const group=result.group;pending=null;if(settings.baseUrl!==group.baseUrl){await loadLocal();notice(`后台已批准“${group.family.name}”，请切换到 ${host(group.baseUrl)} 继续同步。`);return;}
  await loadLocal();if(!active)return;notice(`后台已批准角色“${group.family.name}”。`);if(epoch!==modalVersion||!continueFlow)return;roleKey='family/'+group.id;await flow.start(role(),role().entries.filter(entry=>entry.selected));
 }}catch(error){notice(textError(error),true);if(['PREVIEW_EXPIRED','REQUEST_CANCELED','COOKIE_REQUEST_INVALID'].includes(error.code)){pending=await call('family:pendingRequest').catch(()=>null);render();}}
 finally{pollBusy=false;if(pending)pollTimer=setTimeout(poll,3000);}
}
document.addEventListener('click',event=>{
 const control=event.target.closest('[data-action]');if(!control||control.disabled)return;event.preventDefault();const action=control.dataset.action;
 if(action==='close'){close();return;}if(busy)return;if(control.dataset.role)roleKey=control.dataset.role;const entry=control.dataset.entry?findEntry(control.dataset.entry):null;
 if(action==='home'){close();render();return;}
 if(action==='add'){close();chooser();return;}
 if(action==='address'){close();addressView();return;}
 if(action==='settings'){close();settingsView();return;}
 if(action==='bind'){bindView();return;}
 if(action==='reverse'){if(pending)waitingView();else selectView(true);return;}
 if(action==='manage'){void flow.cancel();pendingLogin=null;manageView();return;}
 if(action==='more'){moreView();return;}
 if(action==='update'){updateView();return;}
 if(action==='waiting'){waitingView();void poll();return;}
 if(action==='get-update'){void chrome.tabs.create({url:releasePage});return;}
 if(action==='name'){shell('name','浏览器设置',title('让后台认得这台浏览器。','名称会显示在反向授权申请中。')+`<label class="form-label" for="browser-name">浏览器名称</label><input id="browser-name" type="text" maxlength="80" value="${esc(settings.name)}"><div class="dialog-actions">${btn('返回','settings','tertiary')}${btn('保存','save-name')}</div>`);return;}
 if(action==='diagnostics'){shell('diagnostics','连接诊断',title('连接状态，一目了然。','以下仅展示状态，不包含 Cookie 或配对令牌。')+`<div class="settings-group"><div class="setting-row"><span class="setting-copy">后台</span><span>${esc(host())}</span></div><div class="setting-row"><span class="setting-copy">连接状态</span><span>${({online:'已连接',offline:'暂时离线',checking:'正在更新',saved:'地址已保存'})[connection]}</span></div><div class="setting-row"><span class="setting-copy">版本</span><span>${esc(version)}</span></div></div><div class="dialog-actions">${btn('刷新状态','refresh','secondary')}${btn('完成','close')}</div>`);return;}
 if(action==='revoke-confirm'){shell('revoke','撤销授权',title(`断开“${esc(role().name)}”的授权？`,'此角色将停止同步，其他角色和已保存的后台地址不受影响。')+`<div class="dialog-actions">${btn('保留授权','close','secondary')}${btn('确认撤销','revoke','danger')}</div>`);return;}
 if(action==='reload-confirm'){shell('reload','重新加载',title('已完成原目录覆盖？','确认更新工具已完成覆盖，并结束其他插件页面正在进行的同步。重载将关闭当前页面。')+`<div class="dialog-actions">${btn('暂不重载','close','secondary')}${btn('确认重新加载','reload')}</div>`);return;}
 if(action==='reload'){void call('runtime:reload').catch(error=>{if($('dialog-error'))$('dialog-error').textContent=textError(error);else notice(textError(error),true);});return;}
 if(action==='save-address'){let address;try{address=baseOrigin($('backend-address').value);}catch(error){$('dialog-error').textContent=errorText(error);return;}void run(async()=>{await flow.cancel();settings=await call('settings:save',{baseUrl:address});await loadLocal();chooser();void refreshActive();});return;}
 if(action==='save-name'){const name=$('browser-name').value.trim();void run(async()=>{settings=await call('settings:save',{name});settingsView();});return;}
 if(action==='preview-pair'){
  let input;try{input=pairingInput($('pair-info').value,settings.baseUrl);}catch(error){$('dialog-error').textContent=errorText(error);return;}
  const permission=permissions([],input.baseUrl),epoch=modalVersion;void run(async()=>{await requirePermission(permission);if(!active||epoch!==modalVersion)return;const preview=await call(input.scope==='family'?'family:previewPair':'previewPair',input);if(!active||epoch!==modalVersion)return;pair={...input,...preview};selectView();});return;
 }
 if(action==='bind-selected'){
  const chosen=[...content.querySelectorAll('[name=choose]:checked')].map(el=>({id:el.value,platform:el.dataset.platform})),selectedPair=pair,epoch=modalVersion,permission=permissions(chosen.map(i=>i.platform),pair.baseUrl);
  void run(async()=>{await requirePermission(permission);if(epoch!==modalVersion)return;let connected;
   if(selectedPair.scope==='family')connected=await call('family:pair',{...selectedPair,familyId:selectedPair.family.id,name:settings.name});else connected=await call('pair',{...selectedPair,accountId:selectedPair.account.id,platform:selectedPair.account.platform,name:settings.name});
   if(epoch!==modalVersion){await loadLocal();return;}settings=await call('settings:save',{baseUrl:selectedPair.baseUrl});await loadLocal();roleKey=selectedPair.scope==='family'?'family/'+connected.id:'legacy/'+(connected.account.familyId||connected.id);
   const selected=role().entries.filter(item=>chosen.some(choice=>choice.id===item.account.id||choice.id==='platform-'+item.account.platform));
   for(const item of selected){if(epoch!==modalVersion)return;await call(entryAction(item,'select'),{...entryArgs(item),enabled:true});}
   const selectedKeys=new Set(selected.map(entryKey));await loadLocal();if(epoch!==modalVersion)return;pair=null;await flow.start(role(),role().entries.filter(item=>selectedKeys.has(entryKey(item))));
  });return;
 }
 if(action==='request'){
  const platforms=[...content.querySelectorAll('[name=choose]:checked')].map(el=>el.dataset.platform),epoch=modalVersion,permission=permissions(platforms,settings.baseUrl);
  void run(async()=>{if(!await permission&&!await chrome.permissions.contains({origins:[settings.baseUrl+'/*']}))await requirePermission(Promise.resolve(false));if(epoch!==modalVersion)return;const result=await call('family:startRequest',{baseUrl:settings.baseUrl,name:settings.name,platforms});if(epoch!==modalVersion){await call('family:cancelRequest');return;}pending=result;render();waitingView();await call('family:openRequest');void poll();});return;
 }
 if(action==='open-request'){void run(()=>call('family:openRequest'));return;}
 if(action==='cancel-request'||action==='restart-request'){void run(async()=>{await call('family:cancelRequest');pending=null;clearTimeout(pollTimer);render();if(action==='restart-request')selectView(true);else close();});return;}
 if(action==='save-platforms'){
  let changes;try{changes=selectionChanges(role().entries,[...content.querySelectorAll('[name=selected]:checked')].map(el=>el.value),[...content.querySelectorAll('[name=auto]:checked:not(:disabled)')].map(el=>el.value));}catch(error){$('dialog-error').textContent=error.message;return;}
  const permission=permissions(changes.filter(c=>c.selected).map(c=>c.entry.account.platform)),epoch=modalVersion;
  void run(async()=>{await requirePermission(permission);if(epoch!==modalVersion)return;const failures=[];
   for(const change of [...changes.filter(c=>!c.selected),...changes.filter(c=>c.selected)]){if(epoch!==modalVersion)return;try{if(change.selected!==change.entry.selected)await call(entryAction(change.entry,'select'),{...entryArgs(change.entry),enabled:change.selected});if(epoch!==modalVersion)return;if(change.auto!==!!change.entry.auto&&change.selected)await call(entryAction(change.entry,'auto'),{...entryArgs(change.entry),enabled:change.auto});}catch(error){failures.push(platformName(change.entry.account.platform)+'：'+textError(error));}}
   await loadLocal();if(epoch!==modalVersion)return;if(failures.length){manageView();$('dialog-error').textContent=failures.join('\n');}else{close();notice('平台选择和自动同步设置已保存。');}
  });return;
 }
 if(action==='sync'){const current=role(),entries=current.entries.filter(item=>item.selected),epoch=modalVersion,permission=permissions(entries.map(item=>item.account.platform));void run(async()=>{await requirePermission(permission);if(!active||epoch!==modalVersion)return;await flow.start(current,entries);});return;}
 if(action==='confirm-sync'){void run(()=>flow.confirm());return;}
 if(action==='result-remedy'||action==='remedy'){
   if(!entry)return;
   const result=action==='result-remedy'&&flow.state?.results.find(result=>entryKey(result.entry)===entryKey(entry));
   const error=result?.error||entry;
   const kind=result?.verification ? 'check' : result?.error ? errorKind(error) : entryStatus(entry).kind;
   if(kind==='login'){loginView(entry);return;}
   if(kind==='authorization'){close();chooser();return;}
   if(kind==='conflict'||kind==='error'){detailsView(entry,error);return;}
   const epoch=modalVersion,permission=permissions([entry.account.platform],entry.baseUrl);
   void run(async()=>{await requirePermission(permission);if(!active||epoch!==modalVersion)return;await retryEntry(entry);});return;
 }
 if(action==='open-login'){if(!entry)return;if(mode!=='login')loginView(entry);void run(()=>call(entryAction(entry,'login'),entryArgs(entry)));return;}
 if(action==='retry-entry'){if(!entry)return;const epoch=modalVersion,permission=permissions([entry.account.platform],entry.baseUrl);void run(async()=>{await requirePermission(permission);if(!active||epoch!==modalVersion)return;await retryEntry(entry);});return;}
 if(action==='refresh'){void run(async()=>{await refreshActive();notice(connection==='offline'?'后台暂时无法连接，已保留历史状态。':'后台状态已更新。',connection==='offline');});return;}
 if(action==='revoke'){const current=role();void run(async()=>{await flow.cancel();pendingLogin=null;if(current.family)await call('family:remove',{id:current.id});else for(const item of current.entries)await call('remove',{id:item.id});await loadLocal();close();notice('角色同步授权已撤销。');});}
});
document.addEventListener('change',event=>{
 if(event.target.id==='backend-select'){const baseUrl=event.target.value;void run(async()=>{close();await flow.cancel();settings=await call('settings:save',{baseUrl});await loadLocal();void refreshActive();});return;}
 if(event.target.name==='choose'){if(event.target.checked)for(const input of content.querySelectorAll('[name=choose]'))if(input!==event.target&&input.dataset.platform===event.target.dataset.platform)input.checked=false;$('selection-next').disabled=!content.querySelector('[name=choose]:checked');}
 if(event.target.name==='selected'){if(event.target.checked)for(const input of content.querySelectorAll('[name=selected]'))if(input!==event.target&&input.dataset.platform===event.target.dataset.platform)input.checked=false;for(const input of content.querySelectorAll('[name=selected]')){const toggle=[...content.querySelectorAll('[name=auto]')].find(el=>el.value===input.value),entry=findEntry(input.value);toggle.disabled=!input.checked||!entry?.connection?.identityBound;if(!input.checked)toggle.checked=false;}}
});
window.addEventListener('focus',()=>{autoRecheck();if(pending)void poll();});
document.addEventListener('visibilitychange',()=>{
 if(document.hidden){clearTimeout(pollTimer);clearTimeout(loginTimer);clearTimeout(verificationTimer);verificationTimer=undefined;}
 else{autoRecheck();void poll();if(flow.state)scheduleVerification(flow.state);}
});
chrome.cookies.onChanged.addListener(({cookie})=>{if(pendingLogin&&cookie.storeId==='0'&&!cookie.partitionKey&&platformForDomain(cookie.domain).includes(pendingLogin.entry.account.platform))autoRecheck();});
window.addEventListener('pagehide',()=>{
 active=false;modalVersion++;clearTimeout(pollTimer);clearTimeout(loginTimer);clearInterval(refreshTimer);stopVerification();
 void flow.cancel().catch(()=>{});
});
$('brand-icon').innerHTML=icon('package');$('settings-icon').innerHTML=icon('settings');$('shield-icon').innerHTML=icon('shield');
void(async()=>{try{await loadLocal();void refreshActive();if(pending){waitingView();void poll();}refreshTimer=setInterval(()=>{if(!busy&&!flow.running)void refreshActive();},60000);}catch(error){notice(textError(error),true);$('main').innerHTML='<p class="boot">本机配置读取失败，请重新打开插件。</p>';}})();
