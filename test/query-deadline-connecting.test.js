// A deadline that fires while the connection is still being made.
//
// postgres.js skips a cancelled query. When that query was the one opening the
// connection, the driver never marked the connection open, and with max: 1
// every later query waited out its deadline until the process restarted: a
// database that was away for twenty seconds left the web server broken for
// good.
//
// The server here is a stand-in, so this needs no database. It logs a client
// in only when told to, then answers every statement with no rows.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import postgres from 'postgres';

process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:1/none';
delete process.env.POSTGRES_URL;
const { sql, withDeadline, withQueryDeadlines, RENDER_DEADLINE_MS } = await import('../lib/db.js');

const message = (type, body = '') => {
  const b = Buffer.alloc(5 + body.length);
  b.write(type);
  b.writeInt32BE(4 + body.length, 1);
  b.write(body, 5, 'latin1');
  return b;
};
const READY = message('Z', 'I');
const LOGGED_IN = Buffer.concat([message('R', '\0\0\0\0'), READY]);
const NO_ROWS = Buffer.concat([message('1'), message('n'), message('2'), message('C', 'SELECT 0\0'), READY]);

for (const [deadline, giveUp] of [
  ['its own deadline', (raw) => withQueryDeadlines(raw, 100)`SELECT 'abandoned'`],
  ['the shorter one of a page render', (raw) => withDeadline(withQueryDeadlines(raw, 5000)`SELECT 'abandoned'`, 100)],
]) {
  test(`the client still works after the query opening its connection hits ${deadline}`, async (t) => {
    let logIn;
    const allowed = new Promise((r) => { logIn = r; });
    const ran = [];
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', async () => {
        await allowed;
        socket.on('data', (statement) => { ran.push(String(statement)); socket.write(NO_ROWS); });
        socket.write(LOGGED_IN);
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const raw = postgres(`postgres://u:p@127.0.0.1:${server.address().port}/none`, { max: 1, max_pipeline: 0 });
    t.after(async () => { await raw.end({ timeout: 0 }); server.close(); });

    await assert.rejects(giveUp(raw), /exceeded 100ms/);
    logIn();
    await withQueryDeadlines(raw, 3000)`SELECT 'next'`;

    assert.ok(ran.some((s) => s.includes("'next'")));
    assert.ok(!ran.some((s) => s.includes("'abandoned'")), 'a query ran after its caller had given up on it');
  });
}

test('the app reconnects sooner than the most impatient query gives up', () => {
  // Otherwise queries go on failing after the database is back, each giving up
  // while the driver sits out its wait.
  for (let failed = 0; failed < 30; failed++) {
    const wait = sql.options.backoff(failed) * 1000;
    assert.ok(wait < RENDER_DEADLINE_MS, `waits ${wait}ms after ${failed} failed attempts`);
  }
});
