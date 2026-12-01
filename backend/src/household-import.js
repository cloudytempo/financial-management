const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { BIRTHDAY_MARKER } = require('./util');

const TABLES = {
  accounts: ['name', 'type', 'opening_balance', 'is_active', 'created_at', 'statement_day', 'due_day'],
  account_transfers: ['from_account_id', 'to_account_id', 'amount', 'transfer_date', 'note', 'created_at'],
  income: ['source', 'amount', 'month', 'year', 'remarks', 'recurring', 'created_at', 'account_id'],
  expenses: ['type', 'amount', 'month', 'year', 'remarks', 'created_at', 'account_id'],
  budgets: ['category', 'amount', 'effective_year', 'effective_month', 'created_at'],
  bills: ['name', 'category', 'amount', 'frequency', 'first_due', 'status', 'autopay', 'add_expense', 'created_at', 'account_id'],
  bill_payments: ['bill_id', 'due_date', 'paid_on', 'amount', 'expense_id', 'account_id'],
  bill_splits: ['name', 'total_amount', 'due_date', 'created_at'],
  bill_split_shares: ['split_id', 'name', 'amount', 'paid'],
  installments: ['type', 'name', 'amount', 'duration_months', 'due_day', 'start_month', 'start_year', 'created_at', 'account_id'],
  installment_payments: ['installment_id', 'period', 'paid_at', 'account_id', 'payment_amount'],
  goals: ['name', 'target_amount', 'saved_amount', 'target_date', 'status', 'last_progress_at', 'created_at'],
  contacts: ['name', 'phone', 'category', 'notes', 'favorite', 'created_at', 'birth_date'],
  events: ['title', 'event_date', 'notes', 'event_time', 'type'],
};
const CHILDREN = new Set(['bill_payments', 'bill_split_shares', 'installment_payments']);
const REFERENCES = {
  account_transfers: { from_account_id: 'accounts', to_account_id: 'accounts' },
  income: { account_id: 'accounts' },
  expenses: { account_id: 'accounts' },
  bills: { account_id: 'accounts' },
  bill_payments: { bill_id: 'bills', expense_id: 'expenses', account_id: 'accounts' },
  bill_split_shares: { split_id: 'bill_splits' },
  installments: { account_id: 'accounts' },
  installment_payments: { installment_id: 'installments', account_id: 'accounts' },
};
const INVALID = 'Invalid household export file.';
const invalid = () => Object.assign(new Error(INVALID), { status: 400 });
const idKey = (value) => {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw invalid();
  return String(value);
};

async function parseWorkbook(buffer) {
  let workbook;
  try {
    const zip = await JSZip.loadAsync(buffer);
    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    if (entries.length > 1000 || entries.some((entry) => !Number.isSafeInteger(entry._data.uncompressedSize)) ||
        entries.reduce((sum, entry) => sum + entry._data.uncompressedSize, 0) > 100 * 1024 * 1024) throw invalid();
    workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
  } catch (error) {
    if (error.status === 400) throw error;
    throw invalid();
  }
  const expectedSheets = ['members', ...Object.keys(TABLES)];
  if (workbook.worksheets.length !== expectedSheets.length || expectedSheets.some((name) => !workbook.getWorksheet(name))) throw invalid();
  const result = {};
  let totalRows = 0;
  for (const name of expectedSheets) {
    const sheet = workbook.getWorksheet(name);
    const fields = name === 'members' ? ['name', 'email', 'phone', 'birthday', 'joined_at', 'is_owner'] :
      [...(name === 'installment_payments' ? [] : ['id']), ...(CHILDREN.has(name) ? [] : ['household_id']), ...TABLES[name], ...(name === 'contacts' ? ['has_qr'] : [])];
    const allowed = new Set([...fields, ...(name === 'members' ? [] : ['user_id'])]);
    const headers = sheet.getRow(1).values.slice(1);
    if (headers.some((header) => typeof header !== 'string' || !allowed.has(header)) ||
        new Set(headers).size !== headers.length || fields.some((field) => !headers.includes(field))) throw invalid();
    const rows = [];
    sheet.eachRow((row, number) => {
      if (number === 1) return;
      if (row.cellCount > headers.length) throw invalid();
      const record = {};
      headers.forEach((header, index) => {
        const value = row.getCell(index + 1).value;
        if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw invalid();
        record[header] = value;
      });
      rows.push(record);
    });
    totalRows += rows.length;
    if (totalRows > 50000) throw invalid();
    result[name] = rows;
  }
  const keys = {};
  for (const name of Object.keys(TABLES).filter((table) => table !== 'installment_payments')) {
    const ids = result[name].map((row) => idKey(row.id));
    keys[name] = new Set(ids);
    if (keys[name].size !== ids.length) throw invalid();
  }
  for (const [table, refs] of Object.entries(REFERENCES)) {
    for (const row of result[table]) {
      for (const [field, parent] of Object.entries(refs)) {
        if (row[field] == null) continue;
        const key = idKey(row[field]);
        if (!keys[parent].has(key)) throw invalid();
      }
    }
  }
  return result;
}

async function restore(client, data, householdId, userId, replace) {
  const tables = Object.keys(TABLES);
  await client.query('BEGIN');
  try {
    await client.query(`LOCK TABLE ${tables.join(', ')}, contact_qr IN SHARE ROW EXCLUSIVE MODE`);
    const parents = tables.filter((name) => !CHILDREN.has(name));
    const existing = await client.query(`SELECT ${parents.map((name) =>
      `EXISTS(SELECT 1 FROM ${name} WHERE household_id=$1)`).join(' OR ')} AS has_data`, [householdId]);
    if (existing.rows[0].has_data && !replace) {
      await client.query('ROLLBACK');
      return false;
    }
    for (const table of [...parents].reverse()) {
      if (table === 'events') {
        await client.query(`DELETE FROM events e WHERE e.household_id=$1 AND NOT (e.type='Birthday' AND EXISTS
          (SELECT 1 FROM household_members m WHERE m.household_id=$1 AND e.notes=$2 || ':' || m.user_id::text))`, [householdId, BIRTHDAY_MARKER]);
      } else await client.query(`DELETE FROM ${table} WHERE household_id=$1`, [householdId]);
    }
    const userColumns = await client.query(`SELECT table_name FROM information_schema.columns
      WHERE table_schema='public' AND column_name='user_id' AND table_name=ANY($1::text[])`, [tables]);
    const hasUser = new Set(userColumns.rows.map((row) => row.table_name));
    const ids = Object.fromEntries(tables.map((name) => [name, new Map()]));
    for (const [table, fields] of Object.entries(TABLES)) {
      for (const row of data[table]) {
        if (table === 'events' && row.type === 'Birthday' && typeof row.notes === 'string' &&
            new RegExp(`^${BIRTHDAY_MARKER}:[1-9]\\d*$`).test(row.notes)) continue;
        const columns = [...fields];
        const values = fields.map((field) => {
          const parent = REFERENCES[table] && REFERENCES[table][field];
          if (!parent || row[field] == null) return row[field];
          const mapped = ids[parent].get(idKey(row[field]));
          if (!mapped) throw invalid();
          return mapped;
        });
        if (!CHILDREN.has(table)) { columns.push('household_id'); values.push(householdId); }
        if (hasUser.has(table)) { columns.push('user_id'); values.push(userId); }
        const inserted = await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${values.map((_, i) => '$' + (i + 1)).join(',')})${table === 'installment_payments' ? '' : ' RETURNING id'}`, values);
        if (table !== 'installment_payments') ids[table].set(idKey(row.id), inserted.rows[0].id);
      }
    }
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.status === 400 || /^(22|23)/.test(error.code || '')) throw invalid();
    throw error;
  }
}

module.exports = { parseWorkbook, restore, INVALID };
