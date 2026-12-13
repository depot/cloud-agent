import assert from 'node:assert/strict'
import {after, before, beforeEach, test} from 'node:test'
import {setImmediate} from 'node:timers/promises'
import {MockAgent, getGlobalDispatcher, setGlobalDispatcher} from 'undici'
import {GetDesiredStateResponse, GetDesiredStateResponse_Kind as Kind} from '../../proto/depot/cloud/v5/cloud_pb'
import type {CurrentState} from './reconcile'

const dispatcher = getGlobalDispatcher()
const agent = new MockAgent()
const host = 'http://fly.invalid'
const pool = agent.get(host)
const endpoint = {method: 'POST', path: '/v1/apps/test/volumes'}
const state: CurrentState = {cloud: 'fly', region: 'iad', machines: [], volumes: []}
const volume = {id: 'test', zone: 'sa', size: 10, kind: Kind.BUILDKIT_4X4}
const invalid = {error: 'invalid region'}
const deprecated = {
  error:
    'Region bom is deprecated and cannot have new resources provisioned. Please consider using an alternate region such as sin',
}
let reconcile: typeof import('./reconcile').reconcile
let clearCompletedTasks: typeof import('../scheduler').clearCompletedTasks
let reports = 0

before(() => {
  Object.assign(process.env, {
    CLOUD_AGENT_CONNECTION_ID: 'test',
    CLOUD_AGENT_CONNECTION_TOKEN: 'test',
    CLOUD_AGENT_AWS_SG_BUILDKIT: 'test',
    CLOUD_AGENT_AWS_SUBNET_ID: 'test',
    CLOUD_AGENT_API_URL: 'http://localhost:1',
    FLY_API_HOST: host,
    FLY_APP_ID: 'test',
    FLY_API_TOKEN: 'test',
  })
  agent.disableNetConnect()
  setGlobalDispatcher(agent)
  require('../grpc').client.reportErrors = async () => {
    reports++
  }
  reconcile = require('./reconcile').reconcile
  clearCompletedTasks = require('../scheduler').clearCompletedTasks
})

beforeEach(() => pass([]))

after(async () => {
  setGlobalDispatcher(dispatcher)
  await agent.close()
})

async function pass(newVolumes = [volume], current = state) {
  clearCompletedTasks()
  await reconcile(new GetDesiredStateResponse({newVolumes}), current)
  await setImmediate()
  agent.assertNoPendingInterceptors()
}

test('unchanged requests wait 20–30 seconds per region rejection, then recover', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let random = 0
  t.mock.method(Math, 'random', () => random)
  const start = reports
  pool.intercept(endpoint).reply(400, invalid)
  await pass()
  now += 19_999
  await pass()
  assert.equal(reports - start, 1)
  now++
  random = 1 - Number.EPSILON
  pool.intercept(endpoint).reply(400, invalid)
  await pass()
  now += 29_999
  await pass()
  assert.equal(reports - start, 2)
  now++
  pool.intercept(endpoint).reply(200, {})
  await pass()
  pool.intercept(endpoint).reply(200, {})
  await pass()
  assert.equal(reports - start, 2)
})

test('same ID with changed region, size or GPU kind bypasses backoff', async () => {
  const bom = {...volume, zone: 'bom'}
  const start = reports
  pool.intercept(endpoint).reply(400, deprecated)
  await pass([bom])
  await pass([bom])
  assert.equal(reports - start, 1)
  for (const request of [volume, {...volume, size: 20}, {...volume, size: 20, kind: Kind.BUILDKIT_16X32_GPU}]) {
    pool.intercept(endpoint).reply(400, invalid)
    await pass([request])
  }
  assert.equal(reports - start, 4)
})

test('withdrawn or observed volumes drop the wait', async () => {
  pool.intercept(endpoint).reply(400, invalid)
  await pass()
  require('./reconcile').clearVolumeRetries()
  pool.intercept(endpoint).reply(400, invalid)
  await pass()
  await pass([volume], {
    ...state,
    volumes: [{name: volume.id, id: 'vol', region: 'sa', state: 'created', created_at: ''}],
  })
  pool.intercept(endpoint).reply(200, {})
  await pass()
})

test('late rejection cannot restore a withdrawn request; overlapping creates stay serialized', async () => {
  const start = reports
  pool.intercept(endpoint).reply(400, invalid)
  clearCompletedTasks()
  const response = new GetDesiredStateResponse({newVolumes: [volume]})
  void reconcile(response, state)
  void reconcile(response, state)
  void reconcile(new GetDesiredStateResponse(), state)
  await pass()
  assert.equal(reports - start, 1)
  pool.intercept(endpoint).reply(200, {})
  await pass()
})

test('overlapping unchanged requests retain the rejection without blocking another ID', async () => {
  const start = reports
  pool.intercept(endpoint).reply(400, invalid)
  void reconcile(new GetDesiredStateResponse({newVolumes: [volume]}), state)
  await pass()
  await pass()
  pool.intercept({...endpoint, body: (body) => JSON.parse(body).name === 'other'}).reply(200, {})
  await pass([volume, {...volume, id: 'other'}])
  assert.equal(reports - start, 1)
})

test('other errors retry next pass', async () => {
  for (const [status, body] of [
    [400, deprecated],
    [400, 'malformed'],
    [400, {error: 'invalid size'}],
    [404, invalid],
    [422, invalid],
    [429, invalid],
    [500, invalid],
  ] as const) {
    pool.intercept(endpoint).reply(status, body)
    await pass()
    pool.intercept(endpoint).reply(200, {})
    await pass()
  }
})
