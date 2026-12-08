const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jsonwebtoken = require('jsonwebtoken');

const mainFilename = require.main.filename;
require.main.filename = path.join(__dirname, '..', 'index.js');
require(path.join(__dirname, '..', 'ErrorObj'));
const accessControl = require(path.join(__dirname, '..', 'accessControl'));
const dataAccess = require(path.join(__dirname, '..', 'dataAccess'));
const settings = require(path.join(__dirname, '..', 'settings'));
require.main.filename = mainFilename;

const secret = 'test-secret';
const user = {id: 42, username: 'test', roles: ['default-user'], account_type: 'native', locked: false};

function setup() {
  const sessions = [];
  let nextId = 1;
  const db = {
    getUserByUserName: async () => ({...user}),
    getCredentialsForUser: async () => [{
      salt: 'salt',
      password: crypto.createHash('sha256').update('passwordsalt').digest('hex')
    }],
    getActiveTokens: async () => sessions.map(session => session.token),
    startSession: async (token, userId, clientInfo, anonymous, connection, sessionJwt) => {
      const session = {id: nextId++, token, user_id: userId, anonymous, jwt: sessionJwt || null, ended_at: null};
      sessions.push(session);
      return session;
    },
    getSession: async (id, token) => sessions.find(session =>
      session.jwt ? session.jwt === token : session.token === token) || null
  };
  accessControl.settings = {token_header: 'bs_api_token', timeout: 120, identity: {
    provider: 'native', use_jwts: true, jwt_ttl: 10, client_secret: secret
  }};
  accessControl.dataAccess = db;
  accessControl.utilities = {
    invalidateSession: async session => { sessions.splice(sessions.indexOf(session), 1); },
    writeErrorToLog: () => {}
  };
  accessControl.extension = {jwtData: async currentUser => ({custom: currentUser.username})};
  return {sessions, db};
}

test('sign-in issues distinct JWT sessions with configured TTL and validates them', async () => {
  const {sessions} = setup();
  const first = await accessControl.signIn({username: 'test', password: 'password'}, null);
  const second = await accessControl.signIn({username: 'test', password: 'password'}, null);
  const token = first.bs_api_token;
  const claims = jsonwebtoken.verify(token, secret);
  assert.equal(claims.custom, 'test');
  assert.equal(claims.exp - claims.iat, 600);
  assert.notEqual(token, second.bs_api_token);
  assert.equal(sessions[0].jwt, token);
  assert.equal(sessions[0].token, null);
  assert.equal((await accessControl.validateToken(token, false)).session.id, sessions[0].id);
  await assert.rejects(accessControl.signIn({username: 'test', password: 'wrong'}, null), {http_status: 401});
  assert.equal(sessions.length, 2);
});

test('expired signed JWT invalidates only its session and returns 401 on optional endpoints too', async () => {
  const {sessions, db} = setup();
  const token = jsonwebtoken.sign({id: 42, exp: Math.floor(Date.now() / 1000) - 1}, secret);
  const session = await db.startSession(null, user.id, null, false, null, token);
  await assert.rejects(accessControl.validateToken(token, true), {http_status: 401, err_code: 'ac1010'});
  assert.equal(sessions.includes(session), false);
  assert.deepEqual(await accessControl.validateToken(token, true), {is_valid: false});
});

test('invalid signatures and missing expiration do not invalidate sessions', async () => {
  const {sessions, db} = setup();
  for(const token of [
    jsonwebtoken.sign({exp: Math.floor(Date.now() / 1000) - 1}, 'wrong-secret'),
    jsonwebtoken.sign({id: 42}, secret)
  ]) {
    await db.startSession(null, user.id, null, false, null, token);
    await assert.rejects(accessControl.validateToken(token, false), {http_status: 401});
    assert.deepEqual(await accessControl.validateToken(token, true), {is_valid: false});
  }
  assert.equal(sessions.length, 2);
  sessions[0].ended_at = new Date();
  assert.deepEqual(await accessControl.validateToken(sessions[0].jwt, true), {is_valid: false});
});

test('invalidation failures propagate and do not authenticate', async () => {
  const {db} = setup();
  const token = jsonwebtoken.sign({exp: Math.floor(Date.now() / 1000) - 1}, secret);
  await db.startSession(null, user.id, null, false, null, token);
  accessControl.utilities.invalidateSession = async () => { throw new Error('database unavailable'); };
  await assert.rejects(accessControl.validateToken(token, true), /database unavailable/);
});

test('fallback claims, legacy and anonymous sessions remain supported', async () => {
  setup();
  accessControl.extension = {};
  const jwtSession = await accessControl.startSession(user);
  const claims = jsonwebtoken.verify(jwtSession.jwt, secret);
  assert.equal(claims.id, user.id);
  assert.deepEqual(claims.roles, user.roles);
  const anonymous = await accessControl.startSession();
  assert.equal(anonymous.anonymous, true);
  assert.ok(anonymous.token);
  assert.equal((await accessControl.validateToken(anonymous.token, false)).session.id, anonymous.id);
  accessControl.settings.identity.use_jwts = false;
  const legacy = await accessControl.signIn({username: 'test', password: 'password'}, null);
  assert.ok(legacy.bs_api_token);
  assert.equal((await accessControl.validateToken(legacy.bs_api_token, false)).is_valid, true);
});

test('invalid JWT TTL fails sign-in explicitly without creating a session', async () => {
  const {sessions} = setup();
  for(const ttl of [null, 0, -1, '10']) {
    accessControl.settings.identity.jwt_ttl = ttl;
    await assert.rejects(accessControl.signIn({username: 'test', password: 'password'}, null), {http_status: 500});
  }
  assert.equal(sessions.length, 0);
});

test('database session lookup supports JWTs without exposing a JWT session through its old token', async () => {
  const original = dataAccess.runSql;
  let query;
  dataAccess.runSql = async (sql, params) => { query = {sql, params}; return []; };
  try {
    await dataAccess.getSession(null, 'credential');
    assert.match(query.sql, /jwt = \$1 OR \(jwt IS NULL AND token = \$1\)/);
    assert.deepEqual(query.params, ['credential']);
  }
  finally {
    dataAccess.runSql = original;
  }
});

test('database session insertion preserves the connection argument and stores the JWT', async () => {
  const original = dataAccess.runSql;
  const connection = {};
  let query;
  dataAccess.runSql = async (sql, params, passedConnection) => {
    query = {sql, params, passedConnection};
    return [{id: 1}];
  };
  try {
    await dataAccess.startSession(null, 42, {device: 'test'}, false, connection, 'jwt-value');
    assert.match(query.sql, /anonymous, jwt/);
    assert.deepEqual(query.params, [null, 42, {device: 'test'}, false, 'jwt-value']);
    assert.equal(query.passedConnection, connection);
  }
  finally {
    dataAccess.runSql = original;
  }
});

test('settings preserve jwt_ttl when saved', async () => {
  const directory = fs.mkdtempSync(path.join(__dirname, 'settings-'));
  const file = path.join(directory, 'Settings.json');
  const originalFile = settings.file;
  const originalSecret = process.env.CLIENT_SECRET;
  try {
    const config = JSON.parse(fs.readFileSync(originalFile, 'utf8'));
    config.identity.jwt_ttl = 37;
    config.identity.client_secret = 'configured-secret';
    fs.writeFileSync(file, JSON.stringify(config));
    process.env.CLIENT_SECRET = 'environment-secret';
    settings.load(file);
    assert.equal(settings.file, file);
    assert.equal(settings.identity.jwt_ttl, 37);
    assert.equal(settings.identity.client_secret, 'environment-secret');
    await settings.save();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.identity.jwt_ttl, 37);
    assert.equal(saved.identity.client_secret, 'configured-secret');
  }
  finally {
    if(originalSecret == null) delete process.env.CLIENT_SECRET;
    else process.env.CLIENT_SECRET = originalSecret;
    settings.load(originalFile);
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
});

