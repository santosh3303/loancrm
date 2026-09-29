const express = require('express');
const cors = require('cors');
const db = require('./db');

const app = express();
app.use(cors());
app.use(express.json());

const auditLog = async (table, id, field, oldVal, newVal) => {
  if (String(oldVal) === String(newVal)) return;
  await db.run(
    `INSERT INTO audit_log (table_name, record_id, field_changed, old_value, new_value) VALUES (?,?,?,?,?)`,
    [table, id, field, String(oldVal ?? ''), String(newVal ?? '')]
  );
};

// ---------- CONTACTS ----------

app.get('/api/contacts/search', async (req, res) => {
  const { q, role } = req.query;
  if (!q || q.length < 2) return res.json([]);
  let sql = `SELECT * FROM contacts WHERE (name LIKE ? OR mobile LIKE ?)`;
  const args = [`%${q}%`, `%${q}%`];
  if (role) { sql += ` AND role = ?`; args.push(role); }
  sql += ` LIMIT 8`;
  res.json(await db.all(sql, args));
});

app.get('/api/contacts', async (req, res) => {
  const { role } = req.query;
  const rows = role
    ? await db.all(`SELECT * FROM contacts WHERE role = ? ORDER BY created_at DESC`, [role])
    : await db.all(`SELECT * FROM contacts ORDER BY created_at DESC`);
  res.json(rows);
});

// Distinct previously-used campaign names, for the New Lead form's FB Ads autosuggest.
// Distinct previously-used bank/NBFC names, for the New Contact form's Banker-only
// autosuggest. Both must stay ABOVE '/api/contacts/:id' below — Express matches
// routes in registration order, and these would otherwise be swallowed as an :id value.
app.get('/api/contacts/campaign-names', async (req, res) => {
  const rows = await db.all(`
    SELECT DISTINCT campaign_name FROM contacts
    WHERE campaign_name IS NOT NULL AND campaign_name != '' ORDER BY campaign_name
  `);
  res.json(rows.map(r => r.campaign_name));
});
app.get('/api/contacts/bank-names', async (req, res) => {
  const rows = await db.all(`
    SELECT DISTINCT bank_name FROM contacts
    WHERE bank_name IS NOT NULL AND bank_name != '' ORDER BY bank_name
  `);
  res.json(rows.map(r => r.bank_name));
});

app.get('/api/contacts/:id', async (req, res) => {
  const row = await db.get(`SELECT * FROM contacts WHERE id = ?`, [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

// Duplicate = same role AND at least one overlapping mobile number, checked across
// BOTH records' Mobile and Mobile 2 fields in any combination. NAME IS NOT PART OF
// THIS CHECK (changed this session, on explicit request) — matching only on name+mobile
// together let a real duplicate through whenever the name was typed even slightly
// differently (a typo, a nickname, a spelling variant) while the mobile number — the
// one genuinely unique identifier a person actually has — was identical. Mobile
// number, within the same role, is now the sole signal: two records of the SAME role
// that share any mobile number are always a duplicate, regardless of what name is on
// either of them. Scoped to the SAME role only — a Lead can freely share a mobile
// number with an existing Banker or Connector (that's one real person wearing more
// than one hat, not a duplicate); only two records of the SAME role colliding on
// mobile counts as a real duplicate. excludeId lets an edit skip matching against itself.
async function findContactDuplicate(role, mobile, mobile2, excludeId) {
  const mobiles = [mobile, mobile2].filter(Boolean);
  if (mobiles.length === 0) return null;
  let sql = `SELECT * FROM contacts WHERE role = ?`;
  const args = [role];
  if (excludeId) { sql += ` AND id != ?`; args.push(excludeId); }
  const sameRole = await db.all(sql, args);
  for (const row of sameRole) {
    const rowMobiles = [row.mobile, row.mobile_2].filter(Boolean);
    if (mobiles.some(m => rowMobiles.includes(m))) return row;
  }
  return null;
}

app.post('/api/contacts', async (req, res) => {
  const c = req.body;
  const dup = await findContactDuplicate(c.role, c.mobile, c.mobile_2, null);
  if (dup) {
    return res.status(409).json({
      error: 'duplicate',
      message: `A ${c.role} with this mobile number already exists: ${dup.name} (${dup.mobile}).`,
      existing: dup
    });
  }
  const info = await db.run(`
    INSERT INTO contacts (role, name, mobile, mobile_2, email, location, lead_date, qualification_status, priority,
      source, campaign_name, referred_by_contact_id, cibil_score, profile_type, profile_detail,
      monthly_income, loan_category, loan_subcategory, loan_amount, property_usage, bank_name, additional_info)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `, [
    c.role, c.name, c.mobile || null, c.mobile_2 || null, c.email || null, c.location || null, c.lead_date || null,
    c.qualification_status || null, c.priority || null, c.source || null, c.campaign_name || null,
    c.referred_by_contact_id || null, c.cibil_score || null, c.profile_type || null,
    c.profile_detail || null, c.monthly_income || null, c.loan_category || null,
    c.loan_subcategory || null, c.loan_amount || null, c.property_usage || null, c.bank_name || null, c.additional_info || null
  ]);
  const newContact = await db.get(`SELECT * FROM contacts WHERE id = ?`, [info.lastInsertRowid]);

  // Auto-create a first follow-up task when a new Lead is captured
  if (c.role === 'lead') {
    await db.run(`
      INSERT INTO follow_ups (lead_contact_id, party_type, method, due_date, status, notes)
      VALUES (?,?,?,date('now'),?,?)
    `, [newContact.id, 'Lead', 'WhatsApp', 'Pending', 'Qualify new lead']);
  }

  res.json(newContact);
});

app.put('/api/contacts/:id', async (req, res) => {
  const existing = await db.get(`SELECT * FROM contacts WHERE id = ?`, [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const c = { ...existing, ...req.body };
  const dup = await findContactDuplicate(c.role, c.mobile, c.mobile_2, existing.id);
  if (dup) {
    return res.status(409).json({
      error: 'duplicate',
      message: `A ${c.role} with this mobile number already exists: ${dup.name} (${dup.mobile}).`,
      existing: dup
    });
  }
  await db.run(`
    UPDATE contacts SET role=?, name=?, mobile=?, mobile_2=?, email=?, location=?, lead_date=?,
      qualification_status=?, priority=?, source=?, campaign_name=?,
      referred_by_contact_id=?, cibil_score=?, profile_type=?, profile_detail=?,
      monthly_income=?, loan_category=?, loan_subcategory=?, loan_amount=?, property_usage=?, bank_name=?, additional_info=?
    WHERE id=?
  `, [c.role, c.name, c.mobile, c.mobile_2, c.email, c.location, c.lead_date, c.qualification_status, c.priority,
      c.source, c.campaign_name, c.referred_by_contact_id, c.cibil_score, c.profile_type,
      c.profile_detail, c.monthly_income, c.loan_category, c.loan_subcategory, c.loan_amount,
      c.property_usage, c.bank_name, c.additional_info, c.id]);
  for (const k of Object.keys(req.body)) await auditLog('contacts', c.id, k, existing[k], req.body[k]);
  res.json(await db.get(`SELECT * FROM contacts WHERE id = ?`, [req.params.id]));
});

app.get('/api/contacts/:id/performance', async (req, res) => {
  const connectorId = req.params.id;
  const leads = await db.all(`SELECT * FROM contacts WHERE referred_by_contact_id = ?`, [connectorId]);
  const leadIds = leads.map(l => l.id);
  let files = [];
  if (leadIds.length) {
    const placeholders = leadIds.map(() => '?').join(',');
    files = await db.all(`SELECT * FROM loan_files WHERE lead_contact_id IN (${placeholders})`, leadIds);
  }
  const disbursed = files.filter(f => f.current_stage === 'Disbursed');
  const totalCommission = disbursed.reduce((sum, f) => sum + (f.commission_expected || 0), 0);
  res.json({
    leads_referred: leads.length,
    converted_to_file: files.length,
    disbursed: disbursed.length,
    conversion_rate: leads.length ? Math.round((files.length / leads.length) * 100) : 0,
    total_commission_earned: totalCommission,
    linked_leads: leads
  });
});

// ---------- LOAN FILES ----------

app.get('/api/loan-files', async (req, res) => {
  res.json(await db.all(`
    SELECT lf.*, c.name as lead_name, c.mobile as lead_mobile, b.name as banker_name, b.mobile as banker_mobile
    FROM loan_files lf JOIN contacts c ON c.id = lf.lead_contact_id
    LEFT JOIN contacts b ON b.id = lf.banker_contact_id
    ORDER BY lf.created_at DESC
  `));
});

app.get('/api/loan-files/:id', async (req, res) => {
  const file = await db.get(`
    SELECT lf.*, c.name as lead_name, c.mobile as lead_mobile, c.location, c.cibil_score, c.profile_type, c.profile_detail,
      b.name as banker_name, b.mobile as banker_mobile
    FROM loan_files lf JOIN contacts c ON c.id = lf.lead_contact_id
    LEFT JOIN contacts b ON b.id = lf.banker_contact_id
    WHERE lf.id = ?
  `, [req.params.id]);
  if (!file) return res.status(404).json({ error: 'Not found' });
  file.applicants = await db.all(`SELECT * FROM file_applicants WHERE loan_file_id = ?`, [req.params.id]);
  file.follow_ups = await db.all(`SELECT * FROM follow_ups WHERE loan_file_id = ? ORDER BY due_date`, [req.params.id]);
  file.queries = await db.all(`SELECT * FROM queries WHERE loan_file_id = ? ORDER BY created_at DESC`, [req.params.id]);
  file.communication_log = await db.all(`SELECT * FROM communication_log WHERE loan_file_id = ? ORDER BY log_date DESC`, [req.params.id]);
  res.json(file);
});

app.post('/api/loan-files', async (req, res) => {
  const f = req.body;
  const info = await db.run(`
    INSERT INTO loan_files (lead_contact_id, loan_category, loan_subcategory, loan_amount, property_category,
      property_type, banker_contact_id, bank_name, current_stage, commission_expected, commission_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `, [f.lead_contact_id, f.loan_category, f.loan_subcategory || null, f.loan_amount || null,
      f.property_category || null, f.property_type || null, f.banker_contact_id || null,
      f.bank_name || null, f.current_stage || 'File Prep', f.commission_expected || null,
      f.commission_status || 'Pending']);
  res.json(await db.get(`SELECT * FROM loan_files WHERE id = ?`, [info.lastInsertRowid]));
});

app.put('/api/loan-files/:id', async (req, res) => {
  const existing = await db.get(`SELECT * FROM loan_files WHERE id = ?`, [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const f = { ...existing, ...req.body };
  await db.run(`
    UPDATE loan_files SET loan_category=?, loan_subcategory=?, loan_amount=?,
      property_category=?, property_type=?, banker_contact_id=?,
      bank_name=?, current_stage=?, commission_expected=?, commission_status=?
    WHERE id=?
  `, [f.loan_category, f.loan_subcategory, f.loan_amount, f.property_category, f.property_type,
      f.banker_contact_id, f.bank_name, f.current_stage, f.commission_expected, f.commission_status, f.id]);
  for (const k of Object.keys(req.body)) await auditLog('loan_files', f.id, k, existing[k], req.body[k]);

  // Auto-create a follow-up whenever the stage changes, so nothing falls through
  if (req.body.current_stage && req.body.current_stage !== existing.current_stage) {
    const bankPivotStages = [
      'PF Clearance', 'RCU/FCU', 'Valuation Visit', 'Employment Verification', 'Credit PD',
      'Query Resolution', 'Offer Discussion', 'Sanction Letter', 'T&C Discussion',
      'Property Registration', 'Post-Sanction Docs', 'Agreement Vetting', 'Final PF Payment',
      'OCR Clearance', 'PDC Submission', 'Agreement Signing', 'Disbursement Query', 'Disbursed'
    ];
    const isBankSide = bankPivotStages.includes(req.body.current_stage);
    const dueDate = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
    await db.run(`
      INSERT INTO follow_ups (loan_file_id, party_type, method, due_date, status, notes)
      VALUES (?,?,?,?,?,?)
    `, [f.id, isBankSide ? 'Bank' : 'Lead', 'Call', dueDate, 'Pending', `Follow up: file moved to ${req.body.current_stage}`]);
  }

  res.json(await db.get(`SELECT * FROM loan_files WHERE id = ?`, [req.params.id]));
});

app.post('/api/loan-files/:id/applicants', async (req, res) => {
  const a = req.body;
  const tier = a.applicant_role === 'Co-Applicant' ? (a.document_tier || 'Full Set') : 'Full Set';
  const info = await db.run(`
    INSERT INTO file_applicants (loan_file_id, contact_id, name, mobile, applicant_role, document_tier)
    VALUES (?,?,?,?,?,?)
  `, [req.params.id, a.contact_id || null, a.name, a.mobile || null, a.applicant_role, tier]);
  res.json(await db.get(`SELECT * FROM file_applicants WHERE id = ?`, [info.lastInsertRowid]));
});

app.put('/api/applicants/:id', async (req, res) => {
  await db.run(`UPDATE file_applicants SET document_tier = ? WHERE id = ?`, [req.body.document_tier, req.params.id]);
  res.json(await db.get(`SELECT * FROM file_applicants WHERE id = ?`, [req.params.id]));
});

app.get('/api/loan-files/:id/docs-list', async (req, res) => {
  const file = await db.get(`
    SELECT lf.*, c.profile_type as lead_profile_type
    FROM loan_files lf JOIN contacts c ON c.id = lf.lead_contact_id WHERE lf.id = ?
  `, [req.params.id]);
  if (!file) return res.status(404).json({ error: 'Not found' });
  const applicants = await db.all(`SELECT * FROM file_applicants WHERE loan_file_id = ?`, [req.params.id]);
  const bank = file.bank_name || 'Generic';

  // Additive model: base (property_type/profile_type = NULL) docs always apply,
  // plus any extra docs specifically tagged for this file's property type or
  // (for the Main Applicant) the lead's profile type.
  const getDocsFor = async (tier, isMainApplicant) => {
    let baseBank = bank;
    const hasBankRules = await db.get(`SELECT 1 as x FROM doc_checklist_rules WHERE bank_name = ? LIMIT 1`, [bank]);
    if (!hasBankRules) baseBank = 'Generic';

    const rows = await db.all(`
      SELECT document_name, property_type, profile_type FROM doc_checklist_rules
      WHERE bank_name = ? AND loan_category = ? AND document_tier = ? AND applies_to_common = 0
    `, [baseBank, file.loan_category, tier]);

    const docs = [];
    for (const r of rows) {
      const propertyMatches = !r.property_type || r.property_type === file.property_type;
      const profileMatches = !r.profile_type || (isMainApplicant && r.profile_type === file.lead_profile_type);
      if (propertyMatches && (!r.profile_type || profileMatches)) {
        docs.push(r.document_name);
      }
    }
    return docs;
  };

  const bankHasCommon = await db.get(`SELECT 1 as x FROM doc_checklist_rules WHERE bank_name = ? AND applies_to_common=1 LIMIT 1`, [bank]);
  const effectiveBank = bankHasCommon ? bank : 'Generic';
  const commonRows = await db.all(`
    SELECT document_name, property_type FROM doc_checklist_rules WHERE loan_category = ? AND applies_to_common = 1 AND bank_name = ?
  `, [file.loan_category, effectiveBank]);
  const common = commonRows
    .filter(r => !r.property_type || r.property_type === file.property_type)
    .map(r => r.document_name);

  const applicantsWithDocs = [];
  for (const a of applicants) {
    const isMain = a.applicant_role === 'Main Applicant';
    applicantsWithDocs.push({ ...a, documents: await getDocsFor(a.document_tier, isMain) });
  }

  res.json({ bank, loan_category: file.loan_category, applicants: applicantsWithDocs, common_documents: common });
});

app.get('/api/loan-files/:id/banker-summary', async (req, res) => {
  const file = await db.get(`
    SELECT lf.*, c.name as lead_name, c.location, c.cibil_score, c.profile_type, c.profile_detail, c.monthly_income
    FROM loan_files lf JOIN contacts c ON c.id = lf.lead_contact_id WHERE lf.id = ?
  `, [req.params.id]);
  if (!file) return res.status(404).json({ error: 'Not found' });

  const rules = await db.all(`
    SELECT * FROM eligibility_rules WHERE active = 1 AND (loan_category = ? OR loan_category = 'Any')
  `, [file.loan_category]);

  const flags = [];
  for (const rule of rules) {
    if (rule.condition_type === 'min_cibil' && file.cibil_score != null && file.cibil_score < rule.threshold) {
      flags.push({ type: 'rule', text: `${rule.message} (CIBIL: ${file.cibil_score})` });
    }
    if (rule.condition_type === 'max_loan_to_income_ratio' && file.loan_amount && file.monthly_income) {
      const annualIncome = file.monthly_income * 12;
      const ratio = file.loan_amount / annualIncome;
      if (ratio > rule.threshold) {
        flags.push({ type: 'rule', text: `${rule.message} (ratio: ${ratio.toFixed(1)}x annual income)` });
      }
    }
  }

  const manualNotes = await db.all(`SELECT description FROM queries WHERE loan_file_id = ? AND status='Open'`, [req.params.id]);
  manualNotes.forEach(q => flags.push({ type: 'manual', text: q.description }));

  res.json({ file, flags });
});

// ---------- FOLLOW-UPS ----------
app.get('/api/follow-ups', async (req, res) => {
  const { status } = req.query;
  res.json(status
    ? await db.all(`SELECT * FROM follow_ups WHERE status = ? ORDER BY due_date`, [status])
    : await db.all(`SELECT * FROM follow_ups ORDER BY due_date`));
});
app.post('/api/follow-ups', async (req, res) => {
  const f = req.body;
  const info = await db.run(`
    INSERT INTO follow_ups (loan_file_id, lead_contact_id, party_type, method, due_date, status, notes, priority_tag)
    VALUES (?,?,?,?,?,?,?,?)
  `, [f.loan_file_id || null, f.lead_contact_id || null, f.party_type, f.method, f.due_date, f.status || 'Pending', f.notes || null, f.priority_tag || null]);
  res.json(await db.get(`SELECT * FROM follow_ups WHERE id = ?`, [info.lastInsertRowid]));
});
app.put('/api/follow-ups/:id', async (req, res) => {
  const existing = await db.get(`SELECT * FROM follow_ups WHERE id = ?`, [req.params.id]);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const f = { ...existing, ...req.body };
  await db.run(`
    UPDATE follow_ups SET status = ?, priority_tag = ?, due_date = ?, notes = ?, method = ?, party_type = ?
    WHERE id = ?
  `, [f.status, f.priority_tag, f.due_date, f.notes, f.method, f.party_type, req.params.id]);
  res.json(await db.get(`SELECT * FROM follow_ups WHERE id = ?`, [req.params.id]));
});

// ---------- QUERIES ----------
app.post('/api/queries', async (req, res) => {
  const q = req.body;
  const info = await db.run(`
    INSERT INTO queries (loan_file_id, raised_by, priority, description, status)
    VALUES (?,?,?,?,?)
  `, [q.loan_file_id, q.raised_by, q.priority, q.description, q.status || 'Open']);

  // Auto-create a follow-up task to chase this query
  const partyMap = { Bank: 'Bank', Lead: 'Lead', Connector: 'Source' };
  const dueDate = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  await db.run(`
    INSERT INTO follow_ups (loan_file_id, party_type, method, due_date, status, notes)
    VALUES (?,?,?,?,?,?)
  `, [q.loan_file_id, partyMap[q.raised_by] || 'Bank', 'Call', dueDate, 'Pending', `Resolve query: ${q.description}`]);

  res.json(await db.get(`SELECT * FROM queries WHERE id = ?`, [info.lastInsertRowid]));
});
app.put('/api/queries/:id', async (req, res) => {
  const resolvedAt = ['Closed', 'Rejected', 'Sanctioned', 'Disbursed'].includes(req.body.status) ? new Date().toISOString() : null;
  const existing = await db.get(`SELECT resolved_at FROM queries WHERE id = ?`, [req.params.id]);
  await db.run(`UPDATE queries SET status = ?, resolved_at = ? WHERE id = ?`,
    [req.body.status, resolvedAt || existing.resolved_at, req.params.id]);
  res.json(await db.get(`SELECT * FROM queries WHERE id = ?`, [req.params.id]));
});

// ---------- COMMUNICATION LOG ----------
app.post('/api/communication-log', async (req, res) => {
  const c = req.body;
  const info = await db.run(`
    INSERT INTO communication_log (loan_file_id, party_type, mode, log_date, content)
    VALUES (?,?,?,?,?)
  `, [c.loan_file_id, c.party_type, c.mode, c.log_date, c.content]);
  res.json(await db.get(`SELECT * FROM communication_log WHERE id = ?`, [info.lastInsertRowid]));
});

// ---------- DASHBOARD ----------
app.get('/api/dashboard', async (req, res) => {
  const { from, to } = req.query;
  const dateFilter = (from && to) ? ` AND created_at BETWEEN ? AND ? ` : '';
  const dateArgs = (from && to) ? [from, to] : [];

  const openLeads = (await db.get(`SELECT COUNT(*) c FROM contacts WHERE role='lead' AND qualification_status IN ('Valid','Eligible')${dateFilter}`, dateArgs)).c;
  const activeFiles = (await db.get(`SELECT COUNT(*) c FROM loan_files WHERE current_stage NOT IN ('Disbursed')${dateFilter}`, dateArgs)).c;
  // Overdue/open-queries reflect current backlog right now — not meaningfully scoped to a past/future period
  const overdueFollowUps = (await db.get(`SELECT COUNT(*) c FROM follow_ups WHERE status='Pending' AND due_date < date('now')`)).c;
  const todayFollowUps = await db.all(`SELECT * FROM follow_ups WHERE status='Pending' AND due_date <= date('now') ORDER BY due_date`);
  const openQueries = await db.all(`SELECT * FROM queries WHERE status='Open' ORDER BY priority`);
  const pipeline = await db.all(`SELECT current_stage, COUNT(*) c FROM loan_files GROUP BY current_stage`);

  const bizValueRow = await db.get(`SELECT COALESCE(SUM(loan_amount),0) s FROM loan_files WHERE 1=1${dateFilter}`, dateArgs);

  // NOTE: Logins/Sanctions/Disb. are approximated from each file's CURRENT stage,
  // not the date it actually reached that stage (we don't track stage-transition
  // history yet, only current_stage). A file created in an earlier period but that
  // has since progressed will still count here. Flagging this as a known limitation —
  // a proper fix means recording stage-change timestamps (audit_log already captures
  // this per-change; we can build a precise version from that later if needed).
  const loginStages = ['File Login','PF Clearance','RCU/FCU','Valuation Visit','Employment Verification','Credit PD','Query Resolution','Offer Discussion','Sanction Letter','T&C Discussion','Property Registration','Post-Sanction Docs','Agreement Vetting','Final PF Payment','OCR Clearance','PDC Submission','Agreement Signing','Disbursement Query','Disbursed'];
  const sanctionStages = ['Sanction Letter','T&C Discussion','Property Registration','Post-Sanction Docs','Agreement Vetting','Final PF Payment','OCR Clearance','PDC Submission','Agreement Signing','Disbursement Query','Disbursed'];

  const loginsRow = await db.get(`SELECT COUNT(*) c FROM loan_files WHERE current_stage IN (${loginStages.map(() => '?').join(',')})${dateFilter}`, [...loginStages, ...dateArgs]);
  const sanctionsRow = await db.get(`SELECT COUNT(*) c FROM loan_files WHERE current_stage IN (${sanctionStages.map(() => '?').join(',')})${dateFilter}`, [...sanctionStages, ...dateArgs]);
  const disbRow = await db.get(`SELECT COUNT(*) c FROM loan_files WHERE current_stage = 'Disbursed'${dateFilter}`, dateArgs);

  res.json({
    openLeads, activeFiles, overdueFollowUps, todayFollowUps, openQueries, pipeline,
    bizValue: bizValueRow.s, logins: loginsRow.c, sanctions: sanctionsRow.c, disb: disbRow.c
  });
});

// ---------- REPORTS ----------
app.get('/api/reports/loan-files', async (req, res) => {
  const { category, stage, source, banker, status, from, to, sort_by, sort_dir, group_by_month } = req.query;
  let sql = `
    SELECT lf.*, c.name as lead_name, c.mobile as lead_mobile, c.source, c.qualification_status
    FROM loan_files lf JOIN contacts c ON c.id = lf.lead_contact_id WHERE 1=1
  `;
  const args = [];
  if (category) { sql += ` AND lf.loan_category = ?`; args.push(category); }
  if (stage) { sql += ` AND lf.current_stage = ?`; args.push(stage); }
  if (source) { sql += ` AND c.source = ?`; args.push(source); }
  if (banker) { sql += ` AND lf.bank_name = ?`; args.push(banker); }
  if (status) { sql += ` AND c.qualification_status = ?`; args.push(status); }
  if (from) { sql += ` AND lf.created_at >= ?`; args.push(from); }
  if (to) { sql += ` AND lf.created_at <= ?`; args.push(to); }

  const sortableFields = { date: 'lf.created_at', amount: 'lf.loan_amount', stage: 'lf.current_stage', name: 'c.name' };
  const sortField = sortableFields[sort_by] || 'lf.created_at';
  const sortDirection = sort_dir === 'asc' ? 'ASC' : 'DESC';
  sql += ` ORDER BY ${sortField} ${sortDirection}`;

  const rows = await db.all(sql, args);

  if (group_by_month === 'true') {
    const grouped = {};
    for (const r of rows) {
      const month = (r.created_at || '').slice(0, 7); // YYYY-MM
      if (!grouped[month]) grouped[month] = [];
      grouped[month].push(r);
    }
    return res.json({ grouped: true, months: grouped });
  }

  res.json(rows);
});

// ---------- AUDIT LOG ----------
app.get('/api/audit-log', async (req, res) => {
  const { table_name, record_id } = req.query;
  let sql = `SELECT * FROM audit_log WHERE 1=1`;
  const args = [];
  if (table_name) { sql += ` AND table_name = ?`; args.push(table_name); }
  if (record_id) { sql += ` AND record_id = ?`; args.push(record_id); }
  sql += ` ORDER BY changed_at DESC LIMIT 200`;
  res.json(await db.all(sql, args));
});

// ---------- DOCUMENT CHECKLIST RULES ----------
app.get('/api/doc-checklist-rules', async (req, res) => {
  const { bank_name, loan_category } = req.query;
  let sql = `SELECT * FROM doc_checklist_rules WHERE 1=1`;
  const args = [];
  if (bank_name) { sql += ` AND bank_name = ?`; args.push(bank_name); }
  if (loan_category) { sql += ` AND loan_category = ?`; args.push(loan_category); }
  sql += ` ORDER BY bank_name, loan_category, document_tier`;
  res.json(await db.all(sql, args));
});

app.get('/api/doc-checklist-rules/banks', async (req, res) => {
  const rows = await db.all(`SELECT DISTINCT bank_name FROM doc_checklist_rules ORDER BY bank_name`);
  res.json(rows.map(r => r.bank_name));
});

app.post('/api/doc-checklist-rules', async (req, res) => {
  const r = req.body;
  const info = await db.run(`
    INSERT INTO doc_checklist_rules (bank_name, loan_category, loan_subcategory, document_tier, document_name, applies_to_common, property_type, profile_type)
    VALUES (?,?,?,?,?,?,?,?)
  `, [r.bank_name, r.loan_category, r.loan_subcategory || null, r.document_tier, r.document_name,
      r.applies_to_common ? 1 : 0, r.property_type || null, r.profile_type || null]);
  res.json(await db.get(`SELECT * FROM doc_checklist_rules WHERE id = ?`, [info.lastInsertRowid]));
});

app.delete('/api/doc-checklist-rules/:id', async (req, res) => {
  await db.run(`DELETE FROM doc_checklist_rules WHERE id = ?`, [req.params.id]);
  res.json({ deleted: true });
});

app.post('/api/doc-checklist-rules/copy-bank', async (req, res) => {
  // Duplicate all "Generic" rules under a new bank name, as a starting point to customize
  const { new_bank_name, from_bank_name } = req.body;
  const source = await db.all(`SELECT * FROM doc_checklist_rules WHERE bank_name = ?`, [from_bank_name || 'Generic']);
  for (const r of source) {
    await db.run(`
      INSERT INTO doc_checklist_rules (bank_name, loan_category, loan_subcategory, document_tier, document_name, applies_to_common, property_type, profile_type)
      VALUES (?,?,?,?,?,?,?,?)
    `, [new_bank_name, r.loan_category, r.loan_subcategory, r.document_tier, r.document_name, r.applies_to_common, r.property_type, r.profile_type]);
  }
  res.json({ copied: source.length });
});

// ---------- ELIGIBILITY RULES ----------
app.get('/api/eligibility-rules', async (req, res) => {
  res.json(await db.all(`SELECT * FROM eligibility_rules ORDER BY loan_category, condition_type`));
});
app.post('/api/eligibility-rules', async (req, res) => {
  const r = req.body;
  const info = await db.run(`
    INSERT INTO eligibility_rules (loan_category, condition_type, threshold, message, active)
    VALUES (?,?,?,?,?)
  `, [r.loan_category, r.condition_type, r.threshold, r.message, r.active === false ? 0 : 1]);
  res.json(await db.get(`SELECT * FROM eligibility_rules WHERE id = ?`, [info.lastInsertRowid]));
});
app.put('/api/eligibility-rules/:id', async (req, res) => {
  await db.run(`UPDATE eligibility_rules SET active = ? WHERE id = ?`, [req.body.active ? 1 : 0, req.params.id]);
  res.json(await db.get(`SELECT * FROM eligibility_rules WHERE id = ?`, [req.params.id]));
});
app.delete('/api/eligibility-rules/:id', async (req, res) => {
  await db.run(`DELETE FROM eligibility_rules WHERE id = ?`, [req.params.id]);
  res.json({ deleted: true });
});

// ---------- UNIVERSAL SEARCH ----------
app.get('/api/search', async (req, res) => {
  const { q, scope } = req.query;
  if (!q || q.length < 2) return res.json({ leads: [], files: [], contacts: [], tasks: [] });
  const like = `%${q}%`;
  const results = { leads: [], files: [], contacts: [], tasks: [] };

  if (!scope || scope === 'all' || scope === 'leads') {
    results.leads = await db.all(
      `SELECT * FROM contacts WHERE role='lead' AND (name LIKE ? OR mobile LIKE ?) LIMIT 8`, [like, like]
    );
  }
  if (!scope || scope === 'all' || scope === 'files') {
    results.files = await db.all(`
      SELECT lf.*, c.name as lead_name FROM loan_files lf JOIN contacts c ON c.id = lf.lead_contact_id
      WHERE c.name LIKE ? OR lf.bank_name LIKE ? LIMIT 8
    `, [like, like]);
  }
  if (!scope || scope === 'all' || scope === 'contacts') {
    results.contacts = await db.all(
      `SELECT * FROM contacts WHERE role IN ('connector','banker') AND (name LIKE ? OR mobile LIKE ?) LIMIT 8`, [like, like]
    );
  }
  if (!scope || scope === 'all' || scope === 'tasks') {
    results.tasks = await db.all(
      `SELECT * FROM follow_ups WHERE notes LIKE ? LIMIT 8`, [like]
    );
  }
  res.json(results);
});

const PORT = process.env.PORT || 4000;

// ---------- RESET & LOAD SAMPLE DATA ----------
// Wipes every RECORD (contacts, loan files, applicants, tasks, queries, communication log,
// change history) and loads a fresh, realistic sample set. Settings-type data
// (Checklist Rules, Eligibility Rules) is deliberately KEPT — those are configuration,
// not records. Sample dates are relative to today so tasks always look "live".
const isoDaysFromToday = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function wipeAllRecords() {
  // One atomic batch: either everything is cleared or nothing is. Children first,
  // contacts last (loan files / tasks point at contacts).
  await db.batch([
    `DELETE FROM communication_log`,
    `DELETE FROM queries`,
    `DELETE FROM file_applicants`,
    `DELETE FROM follow_ups`,
    `DELETE FROM loan_files`,
    `DELETE FROM contacts`,
    `DELETE FROM audit_log`,
    // restart ids from 1 so the sample data is tidy
    `DELETE FROM sqlite_sequence WHERE name IN ('communication_log','queries','file_applicants','follow_ups','loan_files','contacts','audit_log')`,
  ]);
}

async function loadSampleData() {
  const mkContact = async (d) => {
    const info = await db.run(`
      INSERT INTO contacts (role, name, mobile, mobile_2, email, location, bank_name, lead_date, qualification_status, priority,
        source, campaign_name, referred_by_contact_id, cibil_score, profile_type, profile_detail,
        monthly_income, loan_category, loan_subcategory, loan_amount, property_usage, additional_info)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `, [d.role, d.name, d.mobile || null, d.mobile_2 || null, d.email || null, d.location || null, d.bank_name || null,
        d.lead_date || null, d.qualification_status || null, d.priority || null, d.source || null, d.campaign_name || null,
        d.referred_by_contact_id || null, d.cibil_score || null, d.profile_type || null, d.profile_detail || null,
        d.monthly_income || null, d.loan_category || null, d.loan_subcategory || null, d.loan_amount || null,
        d.property_usage || null, d.additional_info || null]);
    return info.lastInsertRowid;
  };

  // Connectors
  const conn1 = await mkContact({ role: 'connector', name: 'Suresh Shah', mobile: '9833000001' });
  const conn2 = await mkContact({ role: 'connector', name: 'Meena Joshi', mobile: '9833000002' });
  // Bankers
  const banker1 = await mkContact({ role: 'banker', name: 'Anil Kumar (HDFC)', mobile: '9900000001', bank_name: 'HDFC' });
  const banker2 = await mkContact({ role: 'banker', name: 'Rekha Nair (ICICI)', mobile: '9900000002', bank_name: 'ICICI' });

  // Leads — varied statuses, sources, priorities
  const lead1 = await mkContact({ role: 'lead', name: 'Ramesh Patil', mobile: '9820000001', email: 'ramesh.patil@example.com', location: 'Thane',
    lead_date: isoDaysFromToday(-20), qualification_status: 'Eligible', priority: 'High', source: 'FB Ads',
    campaign_name: 'Home Loan August', cibil_score: 742, profile_type: 'Salaried', profile_detail: 'IT sector, 6 yrs',
    monthly_income: 95000, loan_category: 'Home Loan', property_usage: 'Residential', loan_amount: 3500000 });
  const lead2 = await mkContact({ role: 'lead', name: 'Priya Sharma', mobile: '9820000002', mobile_2: '9820000022', location: 'Mumbai',
    lead_date: isoDaysFromToday(-18), qualification_status: 'Eligible', priority: 'Low', source: 'Referral',
    referred_by_contact_id: conn1, cibil_score: 655, profile_type: 'Self-employed', profile_detail: 'Boutique owner, 4 yrs',
    monthly_income: 70000, loan_category: 'Home Loan', property_usage: 'Commercial', loan_amount: 4500000 });
  const lead3 = await mkContact({ role: 'lead', name: 'Vikas Deshmukh', mobile: '9820000003', location: 'Pune',
    lead_date: isoDaysFromToday(-15), qualification_status: 'Valid', priority: 'Medium', source: 'Direct',
    loan_category: 'Personal Loan', loan_amount: 800000 });
  await mkContact({ role: 'lead', name: 'Sunita Rane', mobile: '9820000004', location: 'Thane',
    lead_date: isoDaysFromToday(-12), qualification_status: 'Not Eligible', priority: 'Low', source: 'FB Ads',
    campaign_name: 'Personal Loan July', loan_category: 'Personal Loan' });
  await mkContact({ role: 'lead', name: 'Anita Kulkarni', mobile: '9820000005', location: 'Nashik',
    lead_date: isoDaysFromToday(-10), qualification_status: 'No Response', priority: 'Low', source: 'Referral',
    referred_by_contact_id: conn2, loan_category: 'Home Loan', property_usage: 'Residential' });
  const lead6 = await mkContact({ role: 'lead', name: 'Rajesh Iyer', mobile: '9820000006', location: 'Mumbai',
    lead_date: isoDaysFromToday(-8), qualification_status: 'Eligible', priority: 'High', source: 'Direct',
    cibil_score: 780, profile_type: 'Business', profile_detail: 'Trading business, 10 yrs', monthly_income: 150000,
    loan_category: 'Business Loan', loan_amount: 6000000 });

  // Loan Files
  const mkFile = async (d) => {
    const info = await db.run(`
      INSERT INTO loan_files (lead_contact_id, loan_category, loan_subcategory, loan_amount, property_category,
        property_type, banker_contact_id, bank_name, current_stage, commission_expected, commission_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `, [d.lead_contact_id, d.loan_category, d.loan_subcategory || null, d.loan_amount || null,
        d.property_category || null, d.property_type || null, d.banker_contact_id || null,
        d.bank_name || null, d.current_stage || 'File Prep', d.commission_expected || null,
        d.commission_status || 'Pending']);
    return info.lastInsertRowid;
  };
  const file1 = await mkFile({ lead_contact_id: lead1, loan_category: 'Home Loan', loan_subcategory: 'Fresh',
    loan_amount: 3500000, property_category: 'Corporation', property_type: 'Residential Flat',
    banker_contact_id: banker1, bank_name: 'HDFC', current_stage: 'Credit PD', commission_expected: 35000, commission_status: 'Pending' });
  const file2 = await mkFile({ lead_contact_id: lead2, loan_category: 'Home Loan', loan_subcategory: 'Resell',
    loan_amount: 4500000, property_category: 'Corporation', property_type: 'Residential Flat',
    banker_contact_id: banker2, bank_name: 'ICICI', current_stage: 'File Login', commission_expected: 45000, commission_status: 'Pending' });
  const file3 = await mkFile({ lead_contact_id: lead3, loan_category: 'Personal Loan',
    loan_amount: 800000, banker_contact_id: banker1, bank_name: 'HDFC', current_stage: 'Docs Prep',
    commission_expected: 8000, commission_status: 'Pending' });
  const file4 = await mkFile({ lead_contact_id: lead6, loan_category: 'Business Loan',
    loan_amount: 6000000, banker_contact_id: banker2, bank_name: 'ICICI', current_stage: 'Sanction Letter',
    commission_expected: 60000, commission_status: 'Partially Received' });

  // Applicants
  const ap = (fid, name, mobile, role, tier) => db.run(
    `INSERT INTO file_applicants (loan_file_id, name, mobile, applicant_role, document_tier) VALUES (?,?,?,?,?)`,
    [fid, name, mobile, role, tier]);
  await ap(file1, 'Ramesh Patil', '9820000001', 'Main Applicant', 'Full Set');
  await ap(file1, 'Sunita Patil', '9820000011', 'Co-Applicant', 'KYC Only');
  await ap(file2, 'Priya Sharma', '9820000002', 'Main Applicant', 'Full Set');
  await ap(file2, 'Ramesh Sharma', '9820000012', 'Co-Applicant', 'Full Set');
  await ap(file2, 'Deepak Mehta', '9820000013', 'Guarantor', 'Full Set');
  await ap(file3, 'Vikas Deshmukh', '9820000003', 'Main Applicant', 'Full Set');
  await ap(file4, 'Rajesh Iyer', '9820000006', 'Main Applicant', 'Full Set');

  // Tasks — a spread across every group (Overdue / Today / Upcoming / Rest / Done),
  // every method, and each priority tag, with dates relative to today.
  const fu = (fileId, leadId, party, method, days, status, notes, tag) => db.run(
    `INSERT INTO follow_ups (loan_file_id, lead_contact_id, party_type, method, due_date, status, notes, priority_tag) VALUES (?,?,?,?,?,?,?,?)`,
    [fileId, leadId, party, method, isoDaysFromToday(days), status, notes, tag || null]);
  await fu(file3, lead3, 'Lead', 'Call', -4, 'Pending', 'Follow up on file login status');
  await fu(file4, lead6, 'Bank', 'Backend', -2, 'Pending', 'Prepare property valuation file', 'Urgent');
  await fu(file1, lead1, 'Lead', 'WhatsApp', 0, 'Pending', 'Share updated salary slip');
  await fu(file1, lead1, 'Lead', 'Call', 5, 'Pending', 'Discuss loan restructuring options', 'Important');
  await fu(file2, lead2, 'Lead', 'Visit', 3, 'Pending', 'Property document pickup');
  await fu(null, null, 'Source', 'Call', 1, 'Pending', "Review connector's new referral", 'Top Priority');
  await fu(null, null, 'Bank', 'Call', 12, 'Pending', 'Confirm bank meeting time');
  await fu(file1, lead1, 'Bank', 'Call', -3, 'Done', 'Confirmed PD scheduled');
  await fu(file4, lead6, 'Bank', 'Visit', -1, 'Done', 'Collect signed agreement');

  // Queries (mix open/closed)
  const q = (fid, by, pr, desc, st) => db.run(
    `INSERT INTO queries (loan_file_id, raised_by, priority, description, status) VALUES (?,?,?,?,?)`, [fid, by, pr, desc, st]);
  await q(file1, 'Bank', 'High', 'Latest 3 months salary slip required', 'Open');
  await q(file2, 'Bank', 'Medium', 'Property chain documents incomplete', 'Open');
  await q(file3, 'Lead', 'Low', 'Lead requested revised EMI schedule', 'Closed');

  // Communication log
  const cl = (fid, party, mode, days, content) => db.run(
    `INSERT INTO communication_log (loan_file_id, party_type, mode, log_date, content) VALUES (?,?,?,?,?)`,
    [fid, party, mode, isoDaysFromToday(days), content]);
  await cl(file1, 'Bank', 'Call', -3, 'Discussed PD requirements, scheduled for next week');
  await cl(file1, 'Lead', 'WhatsApp', -4, 'Confirmed availability for property visit');
  await cl(file2, 'Source', 'Call', -6, 'Connector confirmed lead is genuine, pre-qualified');

  // HDFC bank-specific checklist (only created if missing — Checklist Rules are kept across resets)
  const existingHdfc = await db.get(`SELECT 1 as x FROM doc_checklist_rules WHERE bank_name = 'HDFC' LIMIT 1`);
  if (!existingHdfc) {
    const generic = await db.all(`SELECT * FROM doc_checklist_rules WHERE bank_name = 'Generic'`);
    for (const r of generic) {
      await db.run(`
        INSERT INTO doc_checklist_rules (bank_name, loan_category, loan_subcategory, document_tier, document_name, applies_to_common, property_type, profile_type)
        VALUES (?,?,?,?,?,?,?,?)
      `, ['HDFC', r.loan_category, r.loan_subcategory, r.document_tier, r.document_name, r.applies_to_common, r.property_type, r.profile_type]);
    }
    await db.run(`
      INSERT INTO doc_checklist_rules (bank_name, loan_category, document_tier, document_name, applies_to_common, property_type)
      VALUES (?,?,?,?,?,?)
    `, ['HDFC', 'Home Loan', 'Full Set', 'Society NOC / Share Certificate', 0, 'Residential Flat']);
  }

  return { leads: 6, connectors: 2, bankers: 2, loanFiles: 4, tasks: 9, queries: 3, communicationLogs: 3 };
}

// Requires an explicit confirm word in the request body, so it can never fire by accident
// (e.g. a stray request). The app's own button sends it only after its confirmation pop-up.
app.post('/api/reset-and-seed', async (req, res) => {
  if (!req.body || req.body.confirm !== 'RESET') {
    return res.status(400).json({ error: 'confirm_required', message: 'Reset not confirmed.' });
  }
  try {
    await wipeAllRecords();
    const summary = await loadSampleData();
    res.json({ reset: true, ...summary });
  } catch (err) {
    console.error('Reset error:', err);
    res.status(500).json({ error: err.message });
  }
});

db.init().then(() => {
  app.listen(PORT, () => console.log(`Loan CRM backend running on http://localhost:${PORT}`));
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
