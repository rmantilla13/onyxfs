// A connection that goes dead without closing.
//
// The pooler drops it while the instance holding it is frozen, or the network
// swallows it, and nothing comes back, not even a goodbye. A deadline frees
// the caller, but with max: 1 every later query went on waiting behind that
// connection until TCP gave up, minutes later.
//
// The server here is a stand-in, so this needs no database. It can go deaf on
// the connections it has while still taking new ones, and it honours a cancel
// the way Postgres does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from 'postgres';

process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
delete process.env.POSTGRES_URL;
const { withQueryDeadlines, sql: appSql, QUERY_DEADLINE_MS } = await import('../lib/db.js');

const MS = 300;
const TOO_QUIET = MS * 4 / 3;

const message = (type, body) => {
  const b = Buffer.alloc(5 + body.length);
  b.write(type);
  b.writeInt32BE(4 + body.length, 1);
  b.write(body, 5, 'latin1');
  return b;
};
const READY = message('Z', 'I');
const NO_ROWS = Buffer.concat([message('1', ''), message('n', ''), message('2', ''), message('C', 'SELECT 0\0'), READY]);
const CANCELLED = Buffer.concat([message('E', 'SERROR\0C57014\0Mcanceling statement due to user request\0\0'), READY]);
const CANCEL_REQUEST = 80877102;

/** A server and a client of it. `logins` holds what each connection was sent. */
async function connect(t, options) {
  const logins = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {});
    socket.once('data', (first) => {
      if (first.readInt32BE(4) === CANCEL_REQUEST) {
        logins[first.readInt32BE(8)].answer(CANCELLED);
        socket.end();
        return;
      }
      const login = { sent: '', deaf: false, answer: (reply) => login.deaf || socket.write(reply) };
      const pid = Buffer.alloc(8);
      pid.writeInt32BE(logins.push(login) - 1);
      socket.write(Buffer.concat([message('R', '\0\0\0\0'), message('K', pid.toString('latin1')), READY]));
      socket.on('data', (statement) => {
        login.sent += statement;
        if (!String(statement).includes('slow')) login.answer(NO_ROWS);
      });
      t.after(() => socket.destroy());
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const raw = postgres(`postgres://u:p@127.0.0.1:${server.address().port}/none`, { max: 1, max_pipeline: 0, fetch_types: false, ...options });
  return { raw, sql: withQueryDeadlines(raw, MS), logins };
}

for (const [when, options, stuck] of [
  ['with a query on it', {}, /executing on the server/],
  ['with the driver waiting for its goodbye', { idle_timeout: 0.05 }, /NEVER REACHED A CONNECTION/],
]) {
  test(`a connection that went silent ${when} is replaced`, async (t) => {
    const { raw, sql, logins } = await connect(t, options);
    const parser = (value) => value;
    raw.options.parsers[1114] = parser; // as drizzle does
    await sql`SELECT 'before'`;

    logins[0].deaf = true;
    await sleep(100);
    await assert.rejects(sql`SELECT 'lost'`, stuck);
    await sleep(TOO_QUIET - MS + 20);
    await sql`SELECT 'after'`;

    assert.ok(logins[1].sent.includes("'after'"));
    assert.ok(!logins[1].sent.includes("'lost'"), 'a query ran after its caller had given up on it');
    assert.equal(sql.options.parsers[1114], parser, 'the new client lost what drizzle set up');
  });
}

test('no query is lost when the connection died while nobody was asking', async (t) => {
  const { sql, logins } = await connect(t);
  await sql`SELECT 'before'`;

  logins[0].deaf = true;
  await sleep(TOO_QUIET + 20);
  await sql.unsafe("SELECT 'after'");

  assert.ok(logins[1].sent.includes("'after'"));
});

test('a statement that is only slow keeps its connection, and so does everyone else', async (t) => {
  const { sql, logins } = await connect(t);
  await sql`SELECT 'before'`;
  await sleep(MS / 2);
  const slow = assert.rejects(sql`SELECT 'slow'`, /exceeded 300ms/);
  await sleep(MS - 30);
  await sql`SELECT 'another request'`;
  await slow;
  await sleep(TOO_QUIET - MS + 20);
  await sql`SELECT 'after'`;

  assert.equal(logins.length, 1);
  assert.ok(logins[0].sent.includes("'after'"));
});

test('the app closes an idle connection before it would replace the client', () => {
  // or the instance holds two, and the pooler runs out of them
  assert.ok(appSql.options.idle_timeout * 1000 <= QUERY_DEADLINE_MS * 4 / 3);
});
