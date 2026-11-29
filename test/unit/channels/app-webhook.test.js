const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { buildApp } = require('../../../src/app');
const { WahaSessionMonitor } = require('../../../src/channels/waha/session-monitor');
const { version } = require('../../../package.json');

function makeApp({
  webhookToken = 'secret-token',
  webhookHmacSecret = '',
  dbReady = true,
  worker = null,
  reminderWorker = null,
  sessionMonitor = null,
  isShuttingDown = null
} = {}) {
  const seen = new Set();
  const enqueued = [];
  const logs = [];
  const db = {
    db: {
      prepare: () => ({
        get: () => {
          if (!dbReady) throw new Error('db down');
          return { 1: 1 };
        }
      })
    },
    enqueueEvent: (item) => {
      if (seen.has(item.eventId)) return false;
      seen.add(item.eventId);
      enqueued.push(item);
      return true;
    }
  };
  const app = buildApp({
    config: {
      waha: {
        webhookToken,
        webhookHeader: 'x-webhook-token',
        webhookHmacSecret
      }
    },
    db,
    worker,
    reminderWorker,
    sessionMonitor,
    isShuttingDown,
    logger: {
      level: 'silent',
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
      debug: () => {},
      trace: () => {},
      fatal: () => {},
      child: function () { return this; }
    }
  });
  return { app, enqueued, logs };
}

test('GET /health reports package.json version and service metadata', async (t) => {
  const { app } = makeApp();
  t.after(() => app.close());

  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, 'bubu-v2');
  assert.equal(body.version, version);
});

test('GET /ready reflects SQLite connectivity', async (t) => {
  const readyFixture = makeApp({ dbReady: true });
  t.after(() => readyFixture.app.close());
  const okRes = await readyFixture.app.inject({ method: 'GET', url: '/ready' });
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.json(), { ready: true });

  const downFixture = makeApp({ dbReady: false });
  t.after(() => downFixture.app.close());
  const errRes = await downFixture.app.inject({ method: 'GET', url: '/ready' });
  assert.equal(errRes.statusCode, 503);
  assert.deepEqual(errRes.json(), { ready: false });
});

test('POST /webhook enforces webhook token and deduplicates inbound events', async (t) => {
  const { app, enqueued } = makeApp({ webhookToken: 'top-secret' });
  t.after(() => app.close());

  const unauth = await app.inject({
    method: 'POST',
    url: '/webhook',
    payload: { event: 'message', payload: { id: 'evt-1', from: '6281@c.us', body: 'Halo' } }
  });
  assert.equal(unauth.statusCode, 401);
  assert.deepEqual(unauth.json(), { accepted: false });

  const first = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: { event: 'message', payload: { id: 'evt-1', from: '6281@c.us', body: 'Halo' } }
  });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { accepted: true, duplicate: false });

  const second = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: { event: 'message', payload: { id: 'evt-1', from: '6281@c.us', body: 'Halo' } }
  });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json(), { accepted: true, duplicate: true });
  assert.equal(enqueued.length, 1);

  const ignored = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: { event: 'message', payload: { id: 'evt-2', from: 'status@broadcast', body: 'Story' } }
  });
  assert.equal(ignored.statusCode, 200);
  assert.deepEqual(ignored.json(), { accepted: true, ignored: true });
});

test('POST /webhook validates token in onRequest before JSON parsing and handles array headers', async (t) => {
  const { app } = makeApp({ webhookToken: 'top-secret' });
  t.after(() => app.close());

  const malformedUnauth = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': 'wrong-token'
    },
    payload: '{not-valid-json'
  });
  assert.equal(malformedUnauth.statusCode, 401);
  assert.deepEqual(malformedUnauth.json(), { accepted: false });

  const multiHeader = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'x-webhook-token': ['top-secret', 'other']
    },
    payload: { event: 'message', payload: { id: 'evt-arr', from: '6281@c.us', body: 'Halo' } }
  });
  assert.equal(multiHeader.statusCode, 401);

  const singleArrayHeader = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'x-webhook-token': ['top-secret']
    },
    payload: { event: 'message', payload: { id: 'evt-arr-ok', from: '6281@c.us', body: 'Halo' } }
  });
  assert.equal(singleArrayHeader.statusCode, 200);
});

test('POST /webhook verifies optional HMAC-SHA512 signature over raw body bytes', async (t) => {
  const hmacSecret = 'super-hmac-secret';
  const { app, enqueued } = makeApp({ webhookToken: '', webhookHmacSecret: hmacSecret });
  t.after(() => app.close());

  const rawPayload = '{"event":"message","payload":{"id":"hmac-1","from":"6281@c.us","body":"Halo"}}';
  const validHex = crypto.createHmac('sha512', hmacSecret).update(rawPayload, 'utf8').digest('hex');

  const missingSig = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'content-type': 'application/json' },
    payload: rawPayload
  });
  assert.equal(missingSig.statusCode, 401);

  const badSig = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'content-type': 'application/json',
      'x-webhook-hmac': '0'.repeat(128)
    },
    payload: rawPayload
  });
  assert.equal(badSig.statusCode, 401);

  const wrongAlg = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'content-type': 'application/json',
      'x-webhook-hmac': validHex,
      'x-webhook-hmac-algorithm': 'sha256'
    },
    payload: rawPayload
  });
  assert.equal(wrongAlg.statusCode, 401);

  const validRaw = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'content-type': 'application/json',
      'x-webhook-hmac': validHex,
      'x-webhook-hmac-algorithm': 'sha512'
    },
    payload: rawPayload
  });
  assert.equal(validRaw.statusCode, 200);
  assert.deepEqual(validRaw.json(), { accepted: true, duplicate: false });

  const rawPayload2 = '{"event":"message","payload":{"id":"hmac-2","from":"6281@c.us","body":"Halo 2"}}';
  const validPrefixed = `sha512=${crypto.createHmac('sha512', hmacSecret).update(rawPayload2, 'utf8').digest('hex').toUpperCase()}`;
  const validPrefixRes = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: {
      'content-type': 'application/json',
      'x-webhook-hmac': validPrefixed
    },
    payload: rawPayload2
  });
  assert.equal(validPrefixRes.statusCode, 200);
  assert.equal(enqueued.length, 2);
});

test('POST /webhook handles session.status events and filters non-message webhook events', async (t) => {
  const monitor = new WahaSessionMonitor({ session: 'default' });
  const { app, enqueued, logs } = makeApp({ webhookToken: 'top-secret', sessionMonitor: monitor });
  t.after(() => app.close());

  const statusRes = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'session.status',
      session: 'default',
      payload: { name: 'default', status: 'WORKING' }
    }
  });
  assert.equal(statusRes.statusCode, 200);
  assert.deepEqual(statusRes.json(), { accepted: true, event: 'session.status', status: 'WORKING' });
  assert.equal(monitor.status, 'WORKING');
  assert.equal(monitor.isHealthy(), true);
  assert.equal(enqueued.length, 0);
  assert.ok(logs.some((entry) => entry.level === 'info'));

  for (const eventType of ['message.ack', 'message.edited', 'message.reaction', 'message.any', 'group.v2.participants']) {
    const res = await app.inject({
      method: 'POST',
      url: '/webhook',
      headers: { 'x-webhook-token': 'top-secret' },
      payload: {
        event: eventType,
        payload: { id: `evt-${eventType}`, from: '6281@c.us', body: 'Ignored' }
      }
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { accepted: true, ignored: true, eventType });
  }
  assert.equal(enqueued.length, 0);

  const implicitRes = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: { payload: { id: 'evt-implicit', from: '6281@c.us', body: 'Legacy payload' } }
  });
  assert.equal(implicitRes.statusCode, 200);
  assert.deepEqual(implicitRes.json(), { accepted: true, duplicate: false });
  assert.equal(enqueued.length, 1);
});

test('GET /ready reports detailed checks when worker, sessionMonitor, or isShuttingDown are supplied', async (t) => {
  const monitor = new WahaSessionMonitor({ session: 'default', status: 'WORKING' });
  let workerHealthy = true;
  let draining = false;
  const fixture = makeApp({
    worker: { isHealthy: () => workerHealthy },
    sessionMonitor: monitor,
    isShuttingDown: () => draining
  });
  t.after(() => fixture.app.close());

  const ok = await fixture.app.inject({ method: 'GET', url: '/ready' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), {
    ready: true,
    checks: { sqlite: true, worker: true, waha: true, draining: false }
  });

  monitor.update({ status: 'SCAN_QR_CODE' });
  const wahaDown = await fixture.app.inject({ method: 'GET', url: '/ready' });
  assert.equal(wahaDown.statusCode, 503);
  assert.deepEqual(wahaDown.json(), {
    ready: false,
    checks: { sqlite: true, worker: true, waha: false, draining: false }
  });

  monitor.update({ status: 'WORKING' });
  workerHealthy = false;
  const workerDown = await fixture.app.inject({ method: 'GET', url: '/ready' });
  assert.equal(workerDown.statusCode, 503);
  assert.deepEqual(workerDown.json(), {
    ready: false,
    checks: { sqlite: true, worker: false, waha: true, draining: false }
  });

  workerHealthy = true;
  draining = true;
  const shutting = await fixture.app.inject({ method: 'GET', url: '/ready' });
  assert.equal(shutting.statusCode, 503);
  assert.deepEqual(shutting.json(), {
    ready: false,
    checks: { sqlite: true, worker: true, waha: true, draining: true }
  });
});

test('POST /webhook updates sessionMonitor bot identity from authenticated request.body.me only', async (t) => {
  const monitor = new WahaSessionMonitor({ session: 'default' });
  const { app, enqueued } = makeApp({ webhookToken: 'top-secret', sessionMonitor: monitor });
  t.after(() => app.close());

  // Unauthenticated request must not update bot identity
  const unauth = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'wrong-token' },
    payload: {
      event: 'message',
      me: { id: '628000000000@c.us', lid: '999999@lid' },
      payload: { id: 'evt-unauth', from: '6281@c.us', body: 'Blocked' }
    }
  });
  assert.equal(unauth.statusCode, 401);
  assert.deepEqual(unauth.json(), { accepted: false });
  assert.deepEqual(monitor.getBotIdentities(), { botJid: '', botLid: '' });

  // Authenticated message webhook updates botJid and botLid while keeping exact JSON response
  const authMsg = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message',
      me: { id: '628999111222:1@s.whatsapp.net', lid: '123456789:0@lid' },
      payload: { id: 'evt-auth-me', from: '6281@c.us', body: 'Halo' }
    }
  });
  assert.equal(authMsg.statusCode, 200);
  assert.deepEqual(authMsg.json(), { accepted: true, duplicate: false });
  assert.deepEqual(monitor.getBotIdentities(), {
    botJid: '628999111222@c.us',
    botLid: '123456789@lid'
  });
  assert.equal(enqueued.length, 1);

  // Authenticated session.status webhook also updates bot identity and preserves response
  const statusWithMe = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'session.status',
      session: 'default',
      me: { id: '628777666555@c.us', lid: '555666777@lid' },
      payload: { name: 'default', status: 'WORKING' }
    }
  });
  assert.equal(statusWithMe.statusCode, 200);
  assert.deepEqual(statusWithMe.json(), { accepted: true, event: 'session.status', status: 'WORKING' });
  assert.deepEqual(monitor.getBotIdentities(), {
    botJid: '628777666555@c.us',
    botLid: '555666777@lid'
  });

  // Legacy boolean me: true does not crash or modify bot identity
  const legacyMeBool = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message',
      me: true,
      payload: { id: 'evt-me-bool', from: '6281@c.us', body: 'Self' }
    }
  });
  assert.equal(legacyMeBool.statusCode, 200);
  assert.deepEqual(legacyMeBool.json(), { accepted: true, ignored: true });
  assert.deepEqual(monitor.getBotIdentities(), {
    botJid: '628777666555@c.us',
    botLid: '555666777@lid'
  });
});

test('Stage 1: sessionMonitor.rememberOwnerLid promotes /approve from owner @lid to priority 1 in POST /webhook', async (t) => {
  const monitor = new WahaSessionMonitor({ session: 'default' });
  const enqueued = [];
  const db = {
    db: { prepare: () => ({ get: () => ({ 1: 1 }) }) },
    enqueueEvent: (item) => {
      enqueued.push(item);
      return true;
    }
  };
  const app = buildApp({
    config: {
      ownerJid: '628111111111@c.us',
      waha: { webhookToken: 'top-secret', webhookHeader: 'x-webhook-token', webhookHmacSecret: '' }
    },
    db,
    sessionMonitor: monitor,
    logger: { level: 'silent', info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, child: function () { return this; } }
  });
  t.after(() => app.close());

  monitor.rememberOwnerLid('232701932138501:0@lid');
  assert.equal(monitor.getOwnerLid(), '232701932138501@lid');

  const res = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message',
      payload: {
        id: 'evt-lid-approve',
        from: '232701932138501@lid',
        author: '232701932138501@lid',
        body: '/approve deadbeef'
      }
    }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].priority, 1);
});

test('Stage 2: GET /ready includes reminderWorker health check when supplied and returns 503 when unhealthy', async (t) => {
  const monitor = new WahaSessionMonitor({ session: 'default', status: 'WORKING' });
  let reminderHealthy = true;
  const { app } = makeApp({
    worker: { isHealthy: () => true },
    reminderWorker: { isHealthy: () => reminderHealthy },
    sessionMonitor: monitor,
    isShuttingDown: () => false
  });
  t.after(() => app.close());

  const ok = await app.inject({ method: 'GET', url: '/ready' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), {
    ready: true,
    checks: { sqlite: true, worker: true, reminderWorker: true, waha: true, draining: false }
  });

  reminderHealthy = false;
  const down = await app.inject({ method: 'GET', url: '/ready' });
  assert.equal(down.statusCode, 503);
  assert.deepEqual(down.json(), {
    ready: false,
    checks: { sqlite: true, worker: true, reminderWorker: false, waha: true, draining: false }
  });
});

test('Stage 3: POST /webhook persists poll.vote events, ignores malformed votes, and elevates /approvals & /polls owner priority', async (t) => {
  const { classifyEventPriority } = require('../../../src/app');
  const recordedVotes = [];
  const db = {
    db: { prepare: () => ({ get: () => ({ 1: 1 }) }) },
    enqueueEvent: () => true,
    recordPollVote: (vote) => {
      recordedVotes.push(vote);
      return true;
    }
  };
  const app = buildApp({
    config: {
      ownerJid: '628111111111@c.us',
      waha: { webhookToken: 'top-secret', webhookHeader: 'x-webhook-token', webhookHmacSecret: '' }
    },
    db,
    logger: { level: 'silent', info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, child: function () { return this; } }
  });
  t.after(() => app.close());

  const okVote = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'poll.vote',
      session: 'Bubu',
      payload: {
        poll: { id: 'poll-msg-77' },
        vote: { from: '628222222222@c.us', selectedOptions: ['Opsi A', { name: 'Opsi B' }] }
      }
    }
  });
  assert.equal(okVote.statusCode, 200);
  assert.deepEqual(okVote.json(), {
    accepted: true,
    event: 'poll.vote',
    recorded: true,
    pollMessageId: 'poll-msg-77'
  });
  assert.deepEqual(recordedVotes[0], {
    session: 'Bubu',
    pollMessageId: 'poll-msg-77',
    voterId: '628222222222@c.us',
    selectedOptions: ['Opsi A', 'Opsi B']
  });

  const invalidVote = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'x-webhook-token': 'top-secret' },
    payload: { event: 'poll.vote', payload: { vote: {} } }
  });
  assert.equal(invalidVote.statusCode, 200);
  assert.deepEqual(invalidVote.json(), {
    accepted: true,
    ignored: true,
    eventType: 'poll.vote'
  });

  assert.equal(
    classifyEventPriority({ chatId: '6281@c.us', senderId: '6281@c.us', text: '/approvals' }, '6281@c.us'),
    1
  );
  assert.equal(
    classifyEventPriority({ chatId: '6281@c.us', senderId: '6281@c.us', text: '/polls' }, '6281@c.us'),
    1
  );
});

test('Phase 7: POST /webhook syncs message.edited, message.revoked, event.response, enqueues actionable reactions/calls, and triggers session evaluation', async (t) => {
  const { classifyEventPriority } = require('../../../src/app');
  const enqueued = [];
  const edits = [];
  const revokes = [];
  const rsvps = [];
  const evalCalls = [];
  const monitor = new WahaSessionMonitor({ session: 'default' });
  monitor.rememberOwnerLid('232701@lid');
  monitor.evaluateHealthAndRecover = async (opts) => {
    evalCalls.push(opts);
    return { action: 'healthy' };
  };
  const db = {
    db: { prepare: () => ({ get: () => ({ 1: 1 }) }) },
    enqueueEvent: (item) => { enqueued.push(item); return true; },
    applyMessageEdit: (arg) => { edits.push(arg); return { updatedMessages: 1, updatedPassive: 0 }; },
    applyMessageRevoke: (arg) => { revokes.push(arg); return { redactedMessages: 1, redactedPassive: 1 }; },
    recordWhatsappEventRsvp: (arg) => { rsvps.push(arg); return true; }
  };

  let app = buildApp({
    config: {
      ownerJid: '628111@c.us',
      waha: { webhookToken: 'top-secret', webhookHeader: 'x-webhook-token', autoRejectCalls: true }
    },
    db,
    sessionMonitor: monitor,
    waha: { id: 'fake-waha' },
    logger: { level: 'silent', info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, child: function () { return this; } }
  });
  t.after(() => app.close());

  const editRes = await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message.edited',
      payload: { from: '232701@lid', editedMessageId: 'M10', body: 'Sudah diperbaiki' }
    }
  });
  assert.deepEqual(editRes.json(), { accepted: true, event: 'message.edited', updated: true });
  assert.equal(edits[0].chatId, '628111@c.us');

  const revRes = await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message.revoked',
      payload: { from: '120363@g.us', revokedMessageId: 'M11' }
    }
  });
  assert.deepEqual(revRes.json(), { accepted: true, event: 'message.revoked', redacted: true });
  assert.equal(revokes[0].chatId, '120363@g.us');

  const rsvpRes = await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'event.response',
      payload: {
        from: '6282@s.whatsapp.net',
        eventCreationKey: { id: 'true_120363@g.us_EV1' },
        eventResponse: { response: 'GOING', extraGuestCount: 1 }
      }
    }
  });
  assert.deepEqual(rsvpRes.json(), {
    accepted: true, event: 'event.response', recorded: true, eventMessageId: 'true_120363@g.us_EV1'
  });
  assert.equal(rsvps[0].responderId, '6282@c.us');

  // Actionable reaction queued, unsupported emoji ignored
  const reactOk = await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message.reaction',
      payload: { id: 'react-1', from: '232701@lid', reaction: { text: '✅', messageId: 'true_628111@c.us_P1' } }
    }
  });
  assert.deepEqual(reactOk.json(), { accepted: true, event: 'message.reaction', queued: true, duplicate: false });
  assert.equal(enqueued[0].priority, 1);
  assert.equal(enqueued[0].chatId, '628111@c.us');

  const reactOther = await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: {
      event: 'message.reaction',
      payload: { id: 'react-2', from: '628111@c.us', reaction: { text: '😂', messageId: 'true_628111@c.us_P1' } }
    }
  });
  assert.deepEqual(reactOther.json(), { accepted: true, ignored: true, eventType: 'message.reaction' });

  // Call queued when autoRejectCalls=true
  const callRes = await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: { event: 'call.received', payload: { id: 'C1', from: '6285@c.us', isVideo: false, isGroup: false } }
  });
  assert.deepEqual(callRes.json(), { accepted: true, event: 'call.received', queued: true, duplicate: false });
  assert.equal(enqueued[1].priority, 1);

  // session.status triggers async evaluation
  await app.inject({
    method: 'POST', url: '/webhook', headers: { 'x-webhook-token': 'top-secret' },
    payload: { event: 'session.status', payload: { name: 'default', status: 'FAILED' } }
  });
  assert.equal(evalCalls.length, 1);
  assert.equal(evalCalls[0].waha.id, 'fake-waha');

  assert.equal(
    classifyEventPriority({ chatId: '628111@c.us', senderId: '628111@c.us', text: '/events' }, '628111@c.us'),
    1
  );
});
