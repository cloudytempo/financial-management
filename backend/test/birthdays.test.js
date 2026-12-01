const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const pool = require('../src/db');
const { birthdayEvents } = require('../src/modules/birthdays');
const events = require('../src/modules/events').router;
const contacts = require('../src/modules/contacts').router;

test('birthdays recur in the correct month and year, including across New Year', () => {
  const people = [
    { id: 1, name: 'Alex', birth_date: '1990-12-31' },
    { id: 2, name: 'Sam', birth_date: '2000-01-03' },
    { id: 3, name: 'Future', birth_date: '2030-01-02' },
  ];
  assert.deepEqual(birthdayEvents(people, '2026-12-01', '2027-01-31').map((e) => e.event_date).sort(), ['2026-12-31', '2027-01-03']);
});

test('leap-day birthdays occur only in leap years', () => {
  const people = [{ id: 1, name: 'Leap', birth_date: '2000-02-29' }];
  assert.deepEqual(birthdayEvents(people, '2025-01-01', '2028-12-31').map((e) => e.event_date), ['2028-02-29']);
});

test('contact updates are reflected in household calendar endpoints', async (t) => {
  const originalQuery = pool.query;
  const rows = [
    { id: 7, household_id: 1, name: 'Alex', birth_date: '2001-02-14' },
    { id: 8, household_id: 2, name: 'Private', birth_date: '1999-02-14' },
  ];
  pool.query = async (sql, params) => {
    if (sql.startsWith('UPDATE contacts SET')) {
      const row = rows.find((r) => r.id === Number(params[7]) && r.household_id === params[8]);
      if (row && params[5]) row.birth_date = params[6];
      return { rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM contacts WHERE household_id=$1 AND birth_date IS NOT NULL'))
      return { rows: rows.filter((r) => r.household_id === params[0] && r.birth_date) };
    if (sql.includes('FROM events WHERE household_id=$1')) return { rows: [] };
    throw new Error(`Unexpected query: ${sql}`);
  };
  const app = express();
  app.use(express.json(), (req, res, next) => { req.household = { id: 1 }; next(); });
  app.use('/contacts', contacts); app.use('/events', events);
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { pool.query = originalQuery; server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = (body) => fetch(`${base}/contacts/7`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Alex', phone: '12345', category: 'Other', ...body }) });
  assert.equal((await put({ birth_date: '2001-12-25' })).status, 200);
  const response = await fetch(`${base}/events?from=2026-12-01&to=2026-12-31`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.map((e) => [e.title, e.event_date, e.source]), [["Alex's birthday", '2026-12-25', 'contact']]);
  assert.equal((await put({ birth_date: '2025-02-29' })).status, 400);
  assert.equal((await put({ favorite: true })).status, 200);
  assert.equal(rows[0].birth_date, '2001-12-25');
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  assert.equal((await put({ birth_date: today })).status, 200);
  const upcoming = await (await fetch(`${base}/events/upcoming?days=60`)).json();
  assert.deepEqual(upcoming.map((e) => [e.title, e.event_date]), [["Alex's birthday", today]]);
  assert.equal((await put({ birth_date: '' })).status, 200);
  assert.deepEqual(await (await fetch(`${base}/events?from=2026-12-01&to=2026-12-31`)).json(), []);
});
