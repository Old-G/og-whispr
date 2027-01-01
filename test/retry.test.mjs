// The transcription retry, run on the code our patch writes into the app.
// The samples keep the shape of the minified bundles; names there change with every release.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { patchRetryJs, plan } from '../lib/patches.mjs'

const request = 'await fetch(U,{method:`POST`,headers:H.headers,body:B,redirect:H.redirect===`error`?`manual`:H.redirect,signal:i.signal})'
const tail = '.headers.get(`content-type`)||``;if(J.debug(`Transcription API response received`,{status:R.status},`transcription`),!R.ok)return`failed `+R.status;return R.status'
const SHAPES = {
  '1.12.7, the request is inline':
    'let R;try{R=' + request + '}catch(e){throw wrap(e,ctx)}if(R.type===`opaqueredirect`)throw red(X.REDIRECTED,ctx);let d=R' + tail,
  '1.12.8, the request is a function':
    'let le=async()=>{let e;try{e=' + request + '}catch(e){throw wrap(e,ctx)}if(e.type===`opaqueredirect`)throw red(X.REDIRECTED,ctx);return e},R=await le(),d=R' + tail
}

// answers: a status, or an Error to throw. The last one repeats.
async function run(shape, answers, { abortAfter } = {}) {
  const control = new AbortController()
  const seen = { calls: 0, waits: [] }
  const fetch = async () => {
    const a = answers[Math.min(seen.calls++, answers.length - 1)]
    if (seen.calls === abortAfter) control.abort()
    if (a instanceof Error) throw a
    return new Response('x', { status: a })
  }
  const AsyncFunction = (async () => {}).constructor
  const f = new AsyncFunction('fetch', 'setTimeout', 'J', 'i', 'U', 'H', 'B', 'X', 'ctx', 'wrap', 'red', patchRetryJs(SHAPES[shape]))
  seen.result = await f(
    fetch, (go, ms) => { seen.waits.push(ms); go() }, { debug() {}, warn() {} }, control, 'u', { headers: {} }, 'body', {}, {},
    (e) => new Error('wrapped: ' + e.message), () => new Error('redirected')
  ).catch((e) => e.message)
  return seen
}

for (const shape of Object.keys(SHAPES)) {
  test(`${shape}: a server error and a dropped network are retried`, async () => {
    const r = await run(shape, [503, new TypeError('network'), 200])
    assert.deepEqual([r.calls, r.result, r.waits], [3, 200, [1000, 2000]])
  })
  test(`${shape}: gives up after 5 retries and reports the real answer`, async () => {
    const down = await run(shape, [500])
    assert.deepEqual([down.calls, down.result], [6, 'failed 500'])
    const offline = await run(shape, [new TypeError('network')])
    assert.deepEqual([offline.calls, offline.result], [6, 'wrapped: network'])
  })
  test(`${shape}: a key or billing error is not retried`, async () => {
    for (const status of [401, 429]) assert.deepEqual((await run(shape, [status])).calls, 1)
  })
  test(`${shape}: a cancelled dictation is not sent again`, async () => {
    assert.equal((await run(shape, [500], { abortAfter: 1 })).calls, 1)
    assert.equal((await run(shape, [new TypeError('x')], { abortAfter: 1 })).calls, 1)
  })
  test(`${shape}: patched code is not patched twice`, () => {
    assert.equal(patchRetryJs(patchRetryJs(SHAPES[shape])), null)
  })
}

test('unknown code is refused, not guessed', () => {
  assert.throws(() => patchRetryJs('let R=await fetch(U)'), /anchor found 0 times/)
})

const asar = process.env.OG_TEST_ASAR
test('the retry is in the bundle of the real release once', { skip: !asar && 'OG_TEST_ASAR is not set' }, () => {
  const [t, ...more] = plan(asar).filter((p) => p.name === 'retry')
  assert.equal(more.length, 0)
  assert.equal(t.data.toString('utf8').split('[owpatch3] transcription request failed').length, 2)
})
