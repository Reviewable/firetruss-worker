import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {MessageChannel} from 'node:worker_threads';

import './worker.test.setup.js';
import Fireworker from './worker.js';

// A recording stub would accept a batch that postMessage can't actually deliver.
function createMessageWorker(t) {
  const {port1, port2} = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
  });
  return {
    worker: new Fireworker(port1),
    async receive() {
      const [batch] = await once(port2, 'message', {signal: AbortSignal.timeout(2000)});
      return batch;
    }
  };
}

test('a rejection keeps cloneable details without breaking the rest of the batch', async t => {
  const {worker, receive} = createMessageWorker(t);
  const error = Object.assign(new TypeError('failed'), {
    code: 'FAILED', retry: false, attempts: 0, params: {msg: 'wrong'},
    bad: {nested: {fn() {return 1;}}}
  });
  Object.defineProperty(error, 'broken', {get() {throw new Error('unreadable');}});
  Object.defineProperty(error, '__proto__', {value: {unsafe: true}});
  const details = {paths: ['a', null], nested: {ok: true}};
  details.self = details;
  Object.defineProperty(error, 'details', {value: details});
  worker._createRef = () => ({set: () => Promise.reject(error)});
  worker._receiveMessage({msg: 'set', id: 1});
  worker._receiveMessage({msg: 'ping', id: 2});

  const [rejection, pong] = await receive();
  assert.equal(rejection.msg, 'reject');
  assert.equal(rejection.id, 1);
  assert.deepEqual(rejection.error, {
    name: 'TypeError', message: 'failed', stack: error.stack,
    code: 'FAILED', retry: false, attempts: 0, details
  });
  assert.equal(pong.msg, 'resolve');
  assert.equal(pong.id, 2);
});

test('an unreadable error name or message still lets the cancellation through', async t => {
  const {worker, receive} = createMessageWorker(t);
  const error = {
    get name() {throw new Error('unreadable');},
    message: {fn: () => true},
    code: 'CANCELLED'
  };
  worker._onCancelCallback('cb', error);
  const [callback] = await receive();
  assert.deepEqual(callback.args[0], {name: 'Error', message: '', code: 'CANCELLED'});
});

test('listener cancellation snapshots details before the queue flushes', async t => {
  const {worker, receive} = createMessageWorker(t);
  const error = Object.assign(new Error('cancelled'), {extra: {path: '/a'}, value: null});
  worker._onCancelCallback('cb', error);
  error.extra.fn = () => true;

  const [callback] = await receive();
  assert.equal(callback.msg, 'callback');
  assert.equal(callback.id, 'cb');
  assert.deepEqual(callback.args[0].extra, {path: '/a'});
  assert.equal(callback.args[0].value, null);
});

test('Firebase Auth credentials stay out of error details', async t => {
  const {worker, receive} = createMessageWorker(t);
  const customData = {appName: 'test', _tokenResponse: {}, _serverResponse: {}};
  const error = Object.assign(new Error('sign-in failed'), {credential: {}, customData});
  worker._cachedAuth = {signInAnonymously: () => Promise.reject(error)};
  worker._receiveMessage({msg: 'authAnonymously', id: 1});

  const [rejection] = await receive();
  assert.equal(rejection.msg, 'reject');
  assert.equal(rejection.error.credential, undefined);
  assert.deepEqual(rejection.error.customData, {appName: 'test'});
  assert.deepEqual(customData, {appName: 'test', _tokenResponse: {}, _serverResponse: {}});
});

test('denied transactions report the complete proposed value for sets and updates', async t => {
  const {worker, receive} = createMessageWorker(t);
  const url = 'https://example.firebaseio.com/summary';
  const oldValue = {html: 'old', version: 42};
  worker._createRef = () => ({
    async transaction(update) {
      update({...oldValue});
      throw new Error('permission_denied');
    }
  });
  const replacement = {html: 'new', version: 43};
  for (const [relativeUpdates, expected] of [
    [{'': replacement}, replacement],
    [{html: 'new'}, {html: 'new', version: 42}]
  ]) {
    worker._receiveMessage({msg: 'transaction', id: 1, url, oldValue, relativeUpdates});
    const [rejection] = await receive();
    assert.equal(rejection.msg, 'reject');
    assert.deepEqual(rejection.error.committedValue, expected);
  }
});

test('transaction recovery sends the snapshot value without the SDK snapshot', async t => {
  const {worker, receive} = createMessageWorker(t);
  const url = 'https://example.firebaseio.com/summary';
  for (const reason of ['set', 'disconnect']) {
    worker._createRef = () => ({
      transaction: () => Promise.reject(new Error(reason)),
      once: async () => ({val: () => ({version: 43})})
    });
    worker._receiveMessage({msg: 'transaction', id: 1, url, writeSerial: 7});
    const [response] = await receive();
    assert.equal(response.msg, 'resolve');
    assert.deepEqual(response.result, {
      committed: false, snapshots: [{path: '/summary', value: {version: 43}, writeSerial: 7}]
    });
  }
});

test('Firebase Auth can create storage change events in the worker', () => {
  const change = new self.StorageEvent('storage', {key: 'auth', oldValue: 'old', newValue: ''});
  assert.ok(change instanceof Event);
  assert.equal(change.type, 'storage');
  assert.equal(change.key, 'auth');
  assert.equal(change.oldValue, 'old');
  assert.equal(change.newValue, '');

  const removed = new self.StorageEvent('storage', {key: 'auth', oldValue: 'old'});
  assert.equal(removed.newValue, null);
});

// Drives a `Fireworker` directly, with a stub port that records what it would post and a stub
// Firebase auth whose token lookups the test releases by hand.  Every ordering guarantee here is
// about the order the worker emits its messages in, so the recorded log is the assertion target.
function createWorker() {
  const sent = [];
  const port = {postMessage: messages => {sent.push(...messages);}};
  const listeners = [];
  const pendingLookups = [];

  const makeUser = uid => ({
    uid,
    toJSON: () => ({uid}),
    // Resolves only once the test releases this lookup, so a later conversion can be made to
    // overtake an earlier one.
    getIdTokenResult: () => new Promise((resolve, reject) => {
      pendingLookups.push({uid, resolve: () => resolve({claims: {}}), reject});
    })
  });

  const auth = {
    currentUser: null,
    onIdTokenChanged: listener => {
      listeners.push(listener);
      return () => undefined;
    },
    signInWithCustomToken: () => Promise.resolve({user: makeUser('signed-in')}),
    signOut: () => Promise.resolve()
  };
  globalThis.firebase.__auth = auth;

  const worker = new Fireworker(port);
  worker._app = {auth: () => auth};
  worker._cachedAuth = auth;
  worker.onAuth({url: 'https://example.firebaseio.com', callbackId: 1});

  // Takes the lookup out of the list as it settles it, so releasing the same one twice, or a uid
  // that was never held, fails the test instead of quietly settling an already-settled promise.
  const settleLookup = uid => {
    const index = pendingLookups.findIndex(candidate => candidate.uid === uid);
    assert.notEqual(index, -1, `no pending lookup for ${uid}`);
    return pendingLookups.splice(index, 1)[0];
  };

  return {
    makeUser, worker,
    // What the worker has posted so far, as compact labels.
    log: () => sent.map(message => message.msg === 'callback' ?
      `callback:${message.args[0] ? message.args[0].uid : 'null'}` :
      `${message.msg}:${message.id}`),
    // Mimics the SDK notifying its listeners of an auth change.
    notify: user => Promise.all(listeners.map(listener => listener(user))),
    release: uid => settleLookup(uid).resolve(),
    rejectLookup: (uid, error) => settleLookup(uid).reject(error),
    // The lookups that have been started and not yet settled, in the order they were started.
    startedLookups: () => pendingLookups.map(lookup => lookup.uid)
  };
}

// Lets every already-scheduled microtask and timer callback run.
function drain() {
  return new Promise(resolve => {setTimeout(resolve, 10);});
}

// Resolves to the value or the error, so a test can assert on either without branching.
function settle(promise) {
  return Promise.resolve(promise).then(value => value, error => error);
}

test('auth changes are reported in the order Firebase reported them', async () => {
  const {log, notify} = createWorker();

  // Two changes, the first of which takes longer to convert than the second.
  notify({uid: 'first', toJSON: () => ({uid: 'first'}),
    getIdTokenResult: () =>
      new Promise(resolve => {setTimeout(() => resolve({claims: {}}), 30);})});
  await drain();
  notify({uid: 'second', toJSON: () => ({uid: 'second'}),
    getIdTokenResult: () => Promise.resolve({claims: {}})});
  await new Promise(resolve => {setTimeout(resolve, 60);});

  assert.deepEqual(log(), ['callback:first', 'callback:second']);
});

test('a sign-out is not reported ahead of the sign-in it follows', async () => {
  const {log, notify, makeUser, release} = createWorker();

  // A sign-in whose conversion is held, then the sign-out that supersedes it.  Reported the other
  // way round, the client ends up signed in after a sign-out.
  notify(makeUser('user'));
  await drain();
  notify(null);
  await drain();
  release('user');
  await drain();

  assert.deepEqual(log(), ['callback:user', 'callback:null']);
});

// Only the results are serialized, so the token lookups themselves have to overlap.  Asserted by
// holding all three and checking they've all started before any is released:  timing the batch
// proves nothing, since `_onAuthCallback` returns nothing for the notification to await.
test('token lookups still run concurrently', async () => {
  const {log, makeUser, notify, release, startedLookups} = createWorker();

  notify(makeUser('a'));
  notify(makeUser('b'));
  notify(makeUser('c'));
  await drain();

  assert.deepEqual(
    startedLookups(), ['a', 'b', 'c'], 'started a lookup only once the previous one had finished');

  release('a');
  release('b');
  release('c');
  await drain();

  assert.deepEqual(log(), ['callback:a', 'callback:b', 'callback:c']);
});

// These two drive `_userToJsonInOrder` directly:  the auth requests are its callers that actually
// receive a rejection.  A failed conversion for an auth *change* is dropped by `_onAuthCallback`,
// which predates this change and is left alone.
test('a failed lookup does not wedge the ones behind it', async () => {
  const {makeUser, release, rejectLookup, worker} = createWorker();

  const failing = settle(worker._userToJsonInOrder(makeUser('failing')));
  const following = settle(worker._userToJsonInOrder(makeUser('following')));
  await drain();
  rejectLookup('failing', new Error('token lookup failed'));
  release('following');

  assert.equal((await failing).message, 'token lookup failed');
  assert.equal((await following).uid, 'following', 'the failure stopped the queue');
});

// The eager local conversion used to sit rejected with nothing attached until its turn came up,
// which the platform reports as an unhandled rejection even though the caller does get the error.
test('a lookup that fails early is not reported as unhandled', async () => {
  const {makeUser, release, rejectLookup, worker} = createWorker();
  const unhandled = [];
  const record = error => {unhandled.push((error && error.message) || String(error));};
  process.on('unhandledRejection', record);

  try {
    // The first conversion is held, so the second can't reach the front of the queue when it fails.
    const held = settle(worker._userToJsonInOrder(makeUser('held')));
    const failing = settle(worker._userToJsonInOrder(makeUser('failing')));
    await drain();
    rejectLookup('failing', new Error('token lookup failed'));
    await drain();

    assert.deepEqual(unhandled, [], 'reported a rejection that was going to be handled');

    release('held');
    assert.equal((await held).uid, 'held');
    assert.equal((await failing).message, 'token lookup failed');
    await drain();

    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
});

// The guard reads the same cached JWT exposed by the Firebase User's serialization.
function sessionUser(signInId) {
  return {
    uid: 'same', claims: {signInId, exp: 123, iat: 100},
    toJSON() {
      const payload = Buffer.from(JSON.stringify(this.claims)).toString('base64url');
      return {uid: this.uid, stsTokenManager: {accessToken: 'header.' + payload + '.signature'}};
    },
    async getIdTokenResult() {return {claims: {...this.claims}};}
  };
}

test('conditional sign-out checks the current session across ports for the same uid', async () => {
  const first = sessionUser('first'), second = sessionUser('second');
  let release, started;
  const entered = new Promise(resolve => {started = resolve;});
  const auth = {
    currentUser: first,
    signInWithCustomToken: async () => {
      started();
      await new Promise(resolve => {release = resolve;});
      auth.currentUser = second;
      return {user: second};
    },
    signOut: async () => {auth.currentUser = null;}
  };
  const messages = [];
  const reader = new Fireworker({postMessage: batch => {messages.push(...batch);}});
  const writer = new Fireworker({});
  reader._cachedAuth = writer._cachedAuth = auth;
  reader._onAuthCallback(1, first);
  await drain();
  const firstSerial = messages[0].args[1];
  const replacement = writer.authWithCustomToken({authToken: 'replacement'});
  await entered;
  const stale = reader.unauthIfCurrent({authSerial: firstSerial});
  release();
  await replacement;
  assert.equal(await stale, 'superseded');
  assert.equal(auth.currentUser, second);
  reader._onAuthCallback(1, second);
  await drain();
  assert.equal(await reader.unauthIfCurrent({authSerial: firstSerial}), 'superseded');
  assert.equal(await reader.unauthIfCurrent({authSerial: messages[1].args[1]}), 'signed-out');
  assert.equal(auth.currentUser, null);
});

test('an expired offline session can be signed out without another token lookup', async () => {
  const current = sessionUser('üser');
  const messages = [];
  const port = new Fireworker({postMessage: batch => {messages.push(...batch);}});
  const auth = port._cachedAuth = {
    currentUser: current, signOut: async () => {auth.currentUser = null;}
  };
  port._onAuthCallback(1, current);
  await drain();
  current.getIdTokenResult = async () => {throw new Error('offline');};
  // An ordinary refresh of the same session changes only the issue and expiration times.
  Object.assign(current.claims, {iat: 200, exp: 223});
  const {args: [, authSerial]} = messages[0];
  assert.equal(await port.unauthIfCurrent({authSerial}), 'signed-out');
  assert.equal(auth.currentUser, null);
  assert.equal(await port.unauthIfCurrent({authSerial}), 'already-signed-out');
});

test('a same-object replacement is protected before its notification', async () => {
  const current = sessionUser('first');
  const messages = [];
  const port = new Fireworker({postMessage: batch => {messages.push(...batch);}});
  port._cachedAuth = {currentUser: current, signOut: () => assert.fail('signed out replacement')};
  port._onAuthCallback(1, current);
  await drain();
  current.claims.signInId = 'second';
  assert.equal(await port.unauthIfCurrent({authSerial: messages[0].args[1]}), 'superseded');
});

test('only the originating port tags a notification with its auth request', async () => {
  const messages = [[], []];
  const ports = messages.map(sent => new Fireworker({postMessage: batch => sent.push(...batch)}));
  const listeners = [];
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  const auth = {
    onIdTokenChanged: callback => {listeners.push(callback);},
    async signInWithCustomToken(token) {
      if (token === 'alice') await gate;
      const user = sessionUser(token);
      for (const listener of listeners) listener(user);
      return {user};
    }
  };
  for (const port of ports) {
    port._cachedAuth = auth;
    port.onAuth({callbackId: 1});
  }
  const first = ports[0].authWithCustomToken({authToken: 'alice', authRequestId: 'request'});
  const second = ports[1].authWithCustomToken({authToken: 'bob', authRequestId: 'request'});
  release();
  await Promise.all([first, second]);
  await drain();
  assert.deepEqual(messages.map(sent => sent.map(({args}) => [args[0].claims.signInId, args[2]])),
    [[['alice', 'request'], ['bob', undefined]], [['alice', undefined], ['bob', 'request']]]);
});

test('a failed sign-in does not block a later sign-out on another port', async () => {
  const auth = {
    signInAnonymously: async () => {throw new Error('Offline');},
    signOut: async () => {auth.currentUser = null;},
    currentUser: {uid: 'previous'}
  };
  const first = new Fireworker({}), second = new Fireworker({});
  first._cachedAuth = second._cachedAuth = auth;
  const failed = first.authAnonymously({});
  const signedOut = second.unauth({});
  await assert.rejects(failed, /Offline/);
  await signedOut;
  assert.equal(auth.currentUser, null);
});

// The client serializes its auth calls on the responses it gets back, so a logout response that
// overtakes an earlier auth change makes it republish a stale user after the logout completed.
test('a logout response waits for the auth changes that preceded it', async () => {
  const {log, notify, makeUser, release, worker} = createWorker();
  const order = [];

  // An unsolicited refresh for the signed-in user, held mid-conversion.
  const refresh = notify(makeUser('old')).then(() => {order.push(...log());});
  await drain();

  // A logout:  the SDK notifies null before settling `signOut()`.
  const unauthenticated = worker.unauth({url: 'https://example.firebaseio.com'})
    .then(() => {order.push('logout-resolved');});
  const signedOut = notify(null);
  await drain();

  assert.deepEqual(order, [], 'completed the logout before the earlier auth changes were sent');

  release('old');
  await Promise.all([unauthenticated, refresh, signedOut]);
  await drain();

  // The logout must complete only after the changes that preceded it have gone out.
  assert.equal(
    order[order.length - 1], 'logout-resolved',
    'the logout response overtook an auth change');
  assert.deepEqual(log(), ['callback:old', 'callback:null']);
});

// Drives a `Fireworker`'s listeners against a stub database that records every ref it hands out
// and every listener call made on them.  `failNewRefs` makes building a ref throw, the way a
// database wrapper that encrypts paths does once its key has been released.
function createListenerWorker() {
  const calls = [];
  let failNewRefs = false;
  const makeRef = url => ({
    url,
    on: (eventType, callback) => {calls.push({method: 'on', url, eventType, callback});},
    off: (eventType, callback) => {calls.push({method: 'off', url, eventType, callback});}
  });
  const worker = new Fireworker({postMessage: () => undefined});
  worker._app = {};
  worker._cachedDatabase = {
    refFromURL: url => {
      if (failNewRefs) throw new Error('Encryption not set up');
      return makeRef(url);
    }
  };
  const listen = (callbackId, url, listenerKey = url) =>
    worker.on({listenerKey, url, eventType: 'value', callbackId});
  return {
    worker, calls, listen,
    failNewRefs: () => {failNewRefs = true;},
    offCalls: () => calls.filter(call => call.method === 'off')
  };
}

test('off removes a listener through the ref that added it', () => {
  const {worker, calls, listen, failNewRefs, offCalls} = createListenerWorker();
  const url = 'https://example.firebaseio.com/records/person';
  listen(1, url);
  failNewRefs();

  worker.off({listenerKey: url, url, eventType: 'value', callbackId: 1});

  assert.equal(offCalls().length, 1);
  assert.equal(offCalls()[0].callback, calls[0].callback, 'removed some other callback');
});

test('off for a callback that is already gone leaves other listeners alone', () => {
  const {worker, listen, offCalls} = createListenerWorker();
  const url = 'https://example.firebaseio.com/records/person';
  listen(1, url, 'mine');
  listen(2, url, 'theirs');
  worker.off({listenerKey: 'mine', url, eventType: 'value', callbackId: 1});

  // Firebase cancelled the listener already, or the client sends a duplicate off.
  worker.off({listenerKey: 'mine', url, eventType: 'value', callbackId: 1});

  assert.equal(offCalls().length, 1, 'removed listeners without naming a callback');
});

test('off by listener key removes each of its listeners and only those', () => {
  const {worker, calls, listen, failNewRefs, offCalls} = createListenerWorker();
  const url = 'https://example.firebaseio.com/records';
  listen(1, url + '/a', 'mine');
  listen(2, url + '/b', 'mine');
  listen(3, url + '/a', 'theirs');
  failNewRefs();

  worker.off({listenerKey: 'mine', url});

  assert.deepEqual(
    offCalls().map(call => call.callback),
    [calls[0].callback, calls[1].callback]);
});

test('a listener that failed to register is not removed later', () => {
  const {worker, listen, failNewRefs, offCalls} = createListenerWorker();
  const url = 'https://example.firebaseio.com/records/person';
  failNewRefs();
  assert.throws(() => listen(1, url), /Encryption not set up/);

  worker.off({listenerKey: url, url});
  worker.off({listenerKey: url, url, eventType: 'value', callbackId: 1});

  assert.deepEqual(offCalls(), []);
});
