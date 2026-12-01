const express = require('express');
const router = express.Router();
const pool = require('../db');
const { wrap, logActivity } = require('../util');
const { householdExport } = require('../exporter');
const { parseWorkbook, restore, INVALID } = require('../household-import');

router.get('/', wrap(async (req, res) => {
  const ext = await householdExport(req, res);
  await logActivity(pool, 'data_exported', req.user.id, req.household.id, null, { actor_name: req.user.name, format: ext === 'zip' ? 'CSV' : 'Excel' })
    .catch((e) => console.error(e));
}));

const rawWorkbook = express.raw({ type: 'application/octet-stream', limit: '10mb' });
router.post('/import', (req, res, next) => rawWorkbook(req, res, (error) => {
  if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: error.status === 413 ? 'The file is too large (maximum 10 MB).' : INVALID });
  next();
}), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: INVALID });
  let data;
  try { data = await parseWorkbook(req.body); }
  catch (error) { if (error.status === 400) return res.status(400).json({ error: INVALID }); throw error; }
  const client = await pool.connect();
  try {
    const imported = await restore(client, data, req.household.id, req.user.id, req.query.replace === 'true');
    if (!imported) return res.status(409).json({ code: 'HOUSEHOLD_HAS_DATA', error: 'This household already has data.' });
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: INVALID });
    throw error;
  } finally { client.release(); }
}));

module.exports = { name: 'export', router };
