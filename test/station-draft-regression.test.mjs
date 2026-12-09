import test from 'node:test';
import assert from 'node:assert/strict';
import { initStationAdmin } from '../public/station-admin.js';

class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.listeners = new Map();
    this.attributes = new Map();
    this.className = '';
    this.classList = { toggle: () => {} };
    this.value = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async fire(type, extra = {}) {
    const event = { target: this, preventDefault() {}, ...extra };
    await Promise.all((this.listeners.get(type) || []).map(listener => listener(event)));
  }

  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) || null; }
  querySelector() { return null; }
  focus() {}
  scrollIntoView() {}
  showModal() {}
  close() {}
}

function createDocument() {
  const elements = new Map();
  const events = new Map();
  return {
    hidden: false,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    createElement(tag) { return new Element(tag); },
    createTextNode(value) { return { textContent: String(value) }; },
    addEventListener(type, listener) {
      const listeners = events.get(type) || [];
      listeners.push(listener);
      events.set(type, listeners);
    },
    async fire(type) { await Promise.all((events.get(type) || []).map(listener => listener())); },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('station draft survives toggle and visibility refresh, then clears dirty state after save', async t => {
  const originalDocument = globalThis.document;
  const originalConfirm = globalThis.confirm;
  const document = createDocument();
  globalThis.document = document;
  globalThis.confirm = () => true;
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
    if (originalConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = originalConfirm;
  });

  let stations = [{ id: 'a', name: '旧站点', region: '旧地区', enabled: true, aliases: [] }];
  const api = async (path, options = {}) => {
    if (path === '/v1/admin/stations') return { stations };
    if (path === '/v1/admin/stations/a' && options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      stations = [{ id: 'a', ...body }];
      return { station: stations[0] };
    }
    if (path === '/v1/admin/station-candidates') return { candidates: [] };
    return {};
  };
  initStationAdmin({ api, notice() {} });

  await document.getElementById('station-settings-tab').fire('click');
  await flush();
  const name = document.getElementById('station-name');
  const region = document.getElementById('station-region');
  name.value = '未保存站点'; region.value = '未保存地区';
  await name.fire('input');
  await region.fire('input');
  await document.getElementById('station-enabled').fire('click');
  assert.equal(name.value, '未保存站点');
  assert.equal(region.value, '未保存地区');

  stations = [{ id: 'a', name: '服务端已更新', region: '服务端地区', enabled: true, aliases: [] }];
  await document.fire('visibilitychange');
  await flush();
  assert.equal(name.value, '未保存站点');
  assert.equal(region.value, '未保存地区');

  await document.getElementById('station-form').fire('submit');
  await flush();
  assert.equal(name.value, '未保存站点');
  stations = [{ id: 'a', name: '保存后刷新', region: '刷新地区', enabled: true, aliases: [] }];
  await document.fire('visibilitychange');
  await flush();
  assert.equal(name.value, '保存后刷新');
  assert.equal(region.value, '刷新地区');
});

test('refresh still leaves a deleted selected station instead of retaining its unsaveable draft', async t => {
  const originalDocument = globalThis.document;
  const document = createDocument();
  globalThis.document = document;
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
  });

  let stations = [
    { id: 'a', name: '待删除站点', region: '甲地', enabled: true, aliases: [] },
    { id: 'b', name: '保留站点', region: '乙地', enabled: true, aliases: [] },
  ];
  const api = async path => {
    if (path === '/v1/admin/stations') return { stations };
    if (path === '/v1/admin/station-candidates') return { candidates: [] };
    return {};
  };
  initStationAdmin({ api, notice() {} });
  await document.getElementById('station-settings-tab').fire('click');
  await flush();
  const name = document.getElementById('station-name');
  name.value = '待删除站点的未保存编辑';
  await name.fire('input');

  stations = [{ id: 'b', name: '保留站点', region: '乙地', enabled: true, aliases: [] }];
  await document.fire('visibilitychange');
  await flush();
  assert.equal(name.value, '保留站点');
  assert.equal(document.getElementById('station-region').value, '乙地');
});

test('explicit station switching still requires confirmation before discarding a dirty draft', async t => {
  const originalDocument = globalThis.document;
  const originalConfirm = globalThis.confirm;
  const document = createDocument();
  globalThis.document = document;
  let confirmed = false;
  globalThis.confirm = () => confirmed;
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
    if (originalConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = originalConfirm;
  });

  const stations = [
    { id: 'a', name: '当前站点', region: '甲地', enabled: true, aliases: [] },
    { id: 'b', name: '另一个站点', region: '乙地', enabled: true, aliases: [] },
  ];
  const api = async path => {
    if (path === '/v1/admin/stations') return { stations };
    if (path === '/v1/admin/station-candidates') return { candidates: [] };
    return {};
  };
  initStationAdmin({ api, notice() {} });
  await document.getElementById('station-settings-tab').fire('click');
  await flush();
  const name = document.getElementById('station-name');
  name.value = '未保存编辑';
  await name.fire('input');
  const secondStation = document.getElementById('station-list').children.filter(child => child.tagName === 'button')[1];
  await secondStation.fire('click');
  assert.equal(name.value, '未保存编辑');

  confirmed = true;
  await secondStation.fire('click');
  assert.equal(name.value, '另一个站点');
  assert.equal(document.getElementById('station-region').value, '乙地');
});
