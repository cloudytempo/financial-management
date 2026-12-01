const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('pg');
const ExcelJS = require('exceljs');
const express = require('express');
const { parseWorkbook, restore } = require('../src/household-import');

test('household export restores links atomically and requires replacement confirmation', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  const database = 'homint_import_test_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${database}`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = '/' + database;
  process.env.DATABASE_URL = url.toString();
  const pool = require('../src/db');
  let client, server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (client) client.release();
    await pool.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  });
  await pool.query(fs.readFileSync(path.join(__dirname, '..', '..', 'db', 'init.sql'), 'utf8'));
  await require('../src/auth').initAuthSchema();
  for (const module of require('../src/modules')) if (module.init) await module.init();
  await pool.query('ALTER TABLE expenses ADD COLUMN user_id INT REFERENCES users');
  const user = (await pool.query("INSERT INTO users(name,email,password_hash) VALUES('Importer','importer@example.test','hash') RETURNING id")).rows[0].id;
  const households = (await pool.query("INSERT INTO households(name,password_hash,created_by,public_id) VALUES('Source','hash',$1,'SOURCE'),('Target','hash',$1,'TARGET') RETURNING id", [user])).rows;
  const [source, target] = households.map((row) => row.id);
  await pool.query('INSERT INTO household_members(household_id,user_id) VALUES($1,$2),($3,$2)', [source, user, target]);
  const accounts = (await pool.query("INSERT INTO accounts(household_id,name,type,opening_balance) VALUES($1,'Cash','cash',100),($1,'Bank','bank',50) RETURNING id", [source])).rows.map((row) => row.id);
  await pool.query("INSERT INTO account_transfers(household_id,from_account_id,to_account_id,amount,transfer_date) VALUES($1,$2,$3,5,'2026-01-01')", [source, ...accounts]);
  const expense = (await pool.query("INSERT INTO expenses(household_id,type,amount,month,year,account_id) VALUES($1,'Food',10,1,2026,$2) RETURNING id", [source, accounts[0]])).rows[0].id;
  const bill = (await pool.query("INSERT INTO bills(household_id,name,amount,first_due,account_id) VALUES($1,'Water',10,'2026-01-01',$2) RETURNING id", [source, accounts[0]])).rows[0].id;
  await pool.query("INSERT INTO bill_payments(bill_id,due_date,paid_on,amount,expense_id,account_id) VALUES($1,'2026-01-01','2026-01-02',10,$2,$3)", [bill, expense, accounts[0]]);
  const installment = (await pool.query("INSERT INTO installments(household_id,type,amount,duration_months,due_day,start_month,start_year,account_id) VALUES($1,'Loan',20,2,1,1,2026,$2) RETURNING id", [source, accounts[1]])).rows[0].id;
  await pool.query('INSERT INTO installment_payments(installment_id,period,account_id,payment_amount) VALUES($1,1,$2,20)', [installment, accounts[1]]);
  const split = (await pool.query("INSERT INTO bill_splits(household_id,name,total_amount,due_date) VALUES($1,'Dinner',20,'2026-01-01') RETURNING id", [source])).rows[0].id;
  await pool.query("INSERT INTO bill_split_shares(split_id,name,amount,paid) VALUES($1,'Person',20,true)", [split]);
  await pool.query("INSERT INTO contacts(household_id,name,phone) VALUES($1,'Contact','12345')", [source]);
  await pool.query("INSERT INTO events(household_id,title,type,event_date,notes) VALUES($1,'Old member birthday','Birthday','2026-01-01','auto_birthday:999')", [source]);
  let buffer;
  const res = { set() { return this; }, send(value) { buffer = value; } };
  await require('../src/exporter').householdExport({ household: { id: source }, query: {} }, res);
  const parsed = await parseWorkbook(buffer);
  client = await pool.connect();
  assert.equal(await restore(client, parsed, target, user, false), true);
  const links = await pool.query(`SELECT e.id AS imported_expense_id,e.account_id,b.account_id AS bill_account,
    p.expense_id,p.account_id AS payment_account,i.account_id AS installment_account,ip.account_id AS installment_payment_account,
    t.from_account_id,t.to_account_id FROM expenses e
    JOIN bills b ON b.household_id=e.household_id JOIN bill_payments p ON p.bill_id=b.id
    JOIN installments i ON i.household_id=e.household_id JOIN installment_payments ip ON ip.installment_id=i.id
    JOIN account_transfers t ON t.household_id=e.household_id WHERE e.household_id=$1`, [target]);
  assert.equal(links.rowCount, 1);
  const row = links.rows[0];
  assert.equal(row.expense_id, row.imported_expense_id);
  assert.equal(row.account_id, row.bill_account);
  assert.equal(row.payment_account, row.account_id);
  assert.equal(row.from_account_id, row.account_id);
  assert.equal(row.to_account_id, row.installment_account);
  assert.equal(row.installment_payment_account, row.installment_account);
  assert.notEqual(row.account_id, accounts[0]);
  assert.equal((await pool.query('SELECT user_id FROM expenses WHERE household_id=$1', [target])).rows[0].user_id, user);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM bill_split_shares s JOIN bill_splits b ON b.id=s.split_id WHERE b.household_id=$1', [target])).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM events WHERE household_id=$1', [target])).rows[0].n, 0);
  await pool.query("INSERT INTO events(household_id,title,type,event_date,notes) VALUES($1,'Current member birthday','Birthday','2026-01-01',$2)", [target, `auto_birthday:${user}`]);
  await pool.query("INSERT INTO contact_qr(contact_id,household_id,mime,data) SELECT id,household_id,'image/png',decode('00','hex') FROM contacts WHERE household_id=$1", [target]);
  assert.equal(await restore(client, parsed, target, user, false), false);
  const invalidData = structuredClone(parsed);
  invalidData.expenses[0].amount = -1;
  await assert.rejects(restore(client, invalidData, target, user, true), /Invalid household export/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM expenses WHERE household_id=$1', [target])).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM contact_qr WHERE household_id=$1', [target])).rows[0].n, 1);
  assert.equal(await restore(client, parsed, target, user, true), true);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM contact_qr WHERE household_id=$1', [target])).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM events WHERE household_id=$1 AND notes=$2', [target, `auto_birthday:${user}`])).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM expenses WHERE household_id=$1', [source])).rows[0].n, 1);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  workbook.removeWorksheet(workbook.getWorksheet('expenses').id);
  await assert.rejects(parseWorkbook(Buffer.from(await workbook.xlsx.writeBuffer())), /Invalid household export/);
  const app = express();
  app.use((req, res, next) => { req.household = { id: target }; req.user = { id: user }; next(); });
  app.use('/export', require('../src/modules/export').router);
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const endpoint = `http://127.0.0.1:${server.address().port}/export/import`;
  const post = (body, replace = false) => fetch(endpoint + (replace ? '?replace=true' : ''), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });
  assert.equal((await post(buffer)).status, 409);
  assert.equal((await post(Buffer.from('not an xlsx'), true)).status, 400);
  assert.equal((await post(buffer, true)).status, 200);
  if (process.env.TEST_IMPORT_FILE) {
    const supplied = await parseWorkbook(fs.readFileSync(process.env.TEST_IMPORT_FILE));
    assert.equal(await restore(client, supplied, target, user, true), true);
  }
});
