export function invalid(message) { return Object.assign(new Error(message), { status: 400 }); }
export function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw invalid('invalid record ID');
  return value;
}
export function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw invalid('date must be a valid YYYY-MM-DD date');
  return value;
}
function text(value, field, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) throw invalid(`invalid ${field}`);
  return value.trim();
}
export function prescription(body, partial = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('invalid prescription');
  const allowed = ['documentId', 'prescriptionDate', 'doctorName', 'diagnosis', 'notes', 'medicines', 'verificationStatus', 'version'];
  if (Object.keys(body).some(k => !allowed.includes(k))) throw invalid('unknown prescription field');
  const out = {};
  if (!partial || 'documentId' in body) out.document_id = uuid(body.documentId);
  if (partial && 'documentId' in body) throw invalid('documentId cannot be changed');
  for (const [key, column] of [['doctorName','doctor_name'], ['diagnosis','diagnosis'], ['notes','notes']]) {
    if (!partial || key in body) out[column] = text(body[key], key);
  }
  if (!partial || 'prescriptionDate' in body) out.prescription_date = body.prescriptionDate == null ? null : date(body.prescriptionDate);
  if (!partial || 'verificationStatus' in body) {
    const status = body.verificationStatus ?? 'pending';
    if (!['pending','verified','rejected'].includes(status)) throw invalid('invalid verification status');
    out.verification_status = status;
  }
  if (!partial || 'medicines' in body) {
    if (!Array.isArray(body.medicines) || !body.medicines.length || body.medicines.length > 100) throw invalid('medicines must contain 1-100 items');
    out.medicines = body.medicines.map(m => {
      if (!m || typeof m !== 'object' || Object.keys(m).some(k => !['name','dosage','frequency','duration','instructions'].includes(k))) throw invalid('invalid medicine');
      return Object.fromEntries(['name','dosage','frequency','duration','instructions'].map(k => [k, text(m[k], k, k === 'name')]));
    });
    if (new Set(out.medicines.map(m => m.name.toLowerCase())).size !== out.medicines.length) throw invalid('duplicate medicine names');
  }
  if (partial) {
    if (!Number.isSafeInteger(body.version) || body.version < 1) throw invalid('current version is required');
    if (!Object.keys(out).length) throw invalid('no changes supplied');
  } else if ('version' in body) throw invalid('version is managed by the server');
  return out;
}
export function filters(query) {
  if (Object.keys(query).some(k => !['medicine','doctor','fromDate','toDate','limit','offset'].includes(k))) throw invalid('unknown search filter');
  const output = {};
  for (const key of ['medicine','doctor']) if (key in query) output[key] = text(query[key], key, true);
  for (const key of ['fromDate','toDate']) if (key in query) output[key] = date(query[key]);
  if (output.fromDate && output.toDate && output.fromDate > output.toDate) throw invalid('fromDate must precede toDate');
  for (const [key, fallback, max] of [['limit', 20, 100], ['offset', 0, 100000]]) {
    const value = query[key] ?? String(fallback);
    if (typeof value !== 'string' || !/^\d+$/.test(value) || +value > max || (key === 'limit' && +value === 0)) throw invalid(`invalid ${key}`);
    output[key] = +value;
  }
  return output;
}
