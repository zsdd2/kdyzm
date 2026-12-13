import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/service.mjs';
import { createCollector } from '../src/collectors.mjs';

const MIDNIGHT = Date.parse('2026-12-13T00:00:00+08:00');
const MINUTE = 60000;
const ADMIN = 'synthetic-plugin-day-admin-token-for-local-tests';
const LOGIN = {
  jd: 'pin=synthetic_jd; thor=SYNTHETIC',
  pdd: 'pdd_user_id=200123456; PDDAccessToken=SYNTHETIC',
  taobao: 'unb=100123456; cookie2=SYNTHETIC; _m_h5_tk=SYNTHETIC_1794300000',
};
const EMPTY_LIST = {
  jd: { success: true, data: { orderList: [], totalNum: 0 } },
  pdd: { orders: [], has_more: false },
  taobao: { ret: ['SUCCESS'], data: { result: { mainOrders: [] }, data: {} } },
};

test('overnight and daytime plugin updates keep six staggered empty-order rounds per platform with the latest cookie', async t => {
  let now = MIDNIGHT;
  const starts = { jd: [], pdd: [], taobao: [] }, stale = [], latest = { ...LOGIN };
  const requests = { jd: 0, pdd: 0, taobao: 0 };
  const service = createService({
    encryptionKey: 'a3'.repeat(32), adminToken: ADMIN, baseUrl: 'https://pickup.example', scheduler: false, now: () => now,
    collector: async (account, cookie, options) => {
      const { platform } = account;
      starts[platform].push((now - MIDNIGHT) / MINUTE);
      const collect = createCollector({ now: () => now, fetchImpl: async (_url, { headers }) => {
        requests[platform]++;
        if (headers.Cookie !== latest[platform]) stale.push([platform, now]);
        return Response.json(EMPTY_LIST[platform]);
      } });
      return collect(account, cookie, options);
    },
  });
  t.after(() => service.close());
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const post = async (path, body, headers = {}, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    assert.equal(response.status, status, path);
    return response.json();
  };
  const accounts = [];
  for (const [platform, cookie] of Object.entries(LOGIN)) {
    const account = service.store.saveAccount({ platform, cookie, label: `合成${platform}` });
    const { code } = await post('admin/cookie-sync/pairing', { accountId: account.id }, { 'x-admin-token': ADMIN }, 201);
    const { token } = await post('cookie-sync/connections', { code, name: '合成浏览器' }, {}, 201);
    accounts.push({ platform, id: account.id, headers: { Authorization: `Bearer ${token}` }, version: account.credentialVersion });
  }

  // Five non-login field changes at 03:20–03:40, then five more between scheduled daytime rounds.
  const changes = new Set([3, 8].flatMap(hour => [20, 25, 30, 35, 40].map(minute => hour * 60 + minute)));
  for (let minute = 0; minute < 24 * 60; minute += 0.5) {
    now = MIDNIGHT + minute * MINUTE;
    if (changes.has(minute)) for (const account of accounts) {
      const { platform, headers, version } = account;
      const cookie = `${LOGIN[platform]}; visit=${minute}`;
      const body = { cookie, expectedCredentialVersion: version };
      if (minute === 3 * 60 + 20) {
        const preview = await post('cookie-sync/current/preview', { cookie }, headers);
        body.confirmationToken = preview.confirmationToken;
      }
      latest[platform] = cookie;
      const result = await post('cookie-sync/current/cookie', body, headers);
      assert.ok(service.store.cookie(account.id) === cookie, `${platform} did not retain the latest plugin update`);
      account.version = result.account.credentialVersion;
    }
    for (const account of accounts) service.jobs.pump(account.id);
    service.jobs.runDue();
    await Promise.all(service.jobs.running.values());
  }

  const hours = [6, 9, 12, 15, 18, 21];
  assert.deepEqual(starts, {
    jd: hours.map(hour => hour * 60),
    pdd: hours.map(hour => hour * 60 + 5),
    taobao: hours.map(hour => hour * 60 + 10),
  });
  assert.deepEqual(stale, []);
  // JD lists once, PDD checks two order states, Taobao refreshes its session and checks two lists.
  assert.deepEqual(requests, { jd: 6, pdd: 12, taobao: 18 });
  for (const { platform, id } of accounts) {
    const total = requests[platform];
    assert.equal(service.store.account(id).status, 'ok', platform);
    assert.deepEqual(service.jobs.schedule(id).requests, { automatic: total, manual: 0, foreground: 0, total }, platform);
  }
});
