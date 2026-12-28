import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { contentJson, StationAiJobs } from '../src/station-ai.mjs';
import { StationStore } from '../src/stations.mjs';

const FIXED_NOW = Date.parse('2026-12-20T12:00:00+08:00');
const name = '合成花园快递柜', alias = `${name}2号柜`;
const result = { kind: 'locker', targetStationId: 'known', suggestedName: '', alias, subLocation: '2号柜', evidence: [alias] };
const json = JSON.stringify(result);
const response = (content, finish_reason = 'stop') => ({ choices: [{ finish_reason, message: { content } }] });

async function analyze(t, reply, autoApply = false) {
  const db = new DatabaseSync(':memory:'), now = () => FIXED_NOW;
  const stations = new StationStore({ db, now, key: Buffer.alloc(32, 7) });
  stations.saveStation('known', { name });
  stations.saveAiConfig({ channelName: '合成渠道', baseUrl: 'https://api.example.com/v1', model: 'fixture', apiKey: 'test-key', enabled: true, autoApply });
  const jobs = new StationAiJobs({ stations, now, automaticEvents: false, request: async () => reply });
  t.after(async () => { await jobs.close(); db.close(); });
  stations.enqueue([{ id: 'synthetic', stationName: alias, fragment: alias, source: 'sms' }]);
  assert.equal(jobs.request().accepted, true);
  await jobs.running;
  assert.equal(stations.aiConfig().usageToday, 1);
  assert.deepEqual(stations.station('known').aliases, []);
  return stations.candidates()[0];
}

test('station jobs accept a single JSON fence regardless of label case or a leading BOM without changing strict callers', async t => {
  for (const content of ['```JSON\r\n' + json + '\r\n```', '\uFEFF' + json]) {
    const reply = response(content);
    assert.throws(() => contentJson(reply), { code: 'AI_INVALID_RESULT' });
    const candidate = await analyze(t, reply);
    assert.equal(candidate.status, 'review');
    assert.deepEqual(candidate.suggestion, result);
  }
});

test('station jobs reject provider-truncated output even when it would otherwise qualify for automatic application', async t => {
  for (const content of [json, '{"alias":"PRIVATE_PARTIAL']) {
    const candidate = await analyze(t, response(content, 'length'), true);
    assert.equal(candidate.status, 'failed');
    assert.equal(candidate.retryAt, 0);
    assert.equal(candidate.analysis.result, null);
    assert.equal(candidate.analysis.error.code, 'AI_INVALID_RESULT');
    assert.deepEqual(candidate.analysis.error.validationFailure, { category: 'OUTPUT_TRUNCATED', fields: [] });
    assert.doesNotMatch(JSON.stringify(candidate), /PRIVATE_PARTIAL/);
  }
});

test('station wrapper handling still rejects extra content, malformed JSON and invented evidence', async t => {
  const fabricated = JSON.stringify({ ...result, evidence: ['PRIVATE_INVENTED'] });
  for (const [content, category, fields] of [
    ['```JSON\n' + json + '\n```\nPRIVATE_COMMENT', 'JSON_PARSE', []],
    ['\uFEFF' + json.slice(0, -1), 'JSON_PARSE', []],
    ['```Json\n' + fabricated + '\n```', 'EVIDENCE_NOT_IN_INPUT', ['evidence']],
  ]) {
    const candidate = await analyze(t, response(content), true);
    assert.equal(candidate.status, 'failed');
    assert.deepEqual(candidate.analysis.error.validationFailure, { category, fields });
    assert.doesNotMatch(JSON.stringify(candidate), /PRIVATE_/);
  }
});
