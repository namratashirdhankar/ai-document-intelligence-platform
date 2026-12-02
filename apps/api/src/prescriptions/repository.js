import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
const fields = ['document_id','prescription_date','doctor_name','diagnosis','notes','medicines','verification_status'];
const literal = value => value.replace(/[\\%_]/g, '\\$&');
const failure = (status, message) => Object.assign(new Error(message), { status });
export class PrescriptionRepository {
  constructor(pool) { this.pool = pool; }
  async create(owner, data) {
    const doc = await this.pool.query('SELECT id FROM documents WHERE id=$1 AND owner_id=$2 AND status=$3', [data.document_id, owner, 'completed']);
    if (!doc.rows.length) throw failure(409, 'document must be owned by you and fully processed');
    const values = [randomUUID(), owner, ...fields.map(f => f === 'medicines' ? JSON.stringify(data[f]) : data[f])];
    const { rows } = await this.pool.query(`WITH changed AS (
      INSERT INTO prescriptions(id,owner_id,${fields.join(',')}) VALUES (${values.map((_,i) => '$'+(i+1)).join(',')})
      ON CONFLICT(owner_id,document_id) DO NOTHING RETURNING *
    ), audit AS (INSERT INTO medical_audit_logs(owner_id,record_id,action,version)
      SELECT owner_id,id,'create',version FROM changed)
    SELECT * FROM changed`, values);
    if (rows.length) return { created: true, record: rows[0] };
    const existing = await this.pool.query('SELECT * FROM prescriptions WHERE owner_id=$1 AND document_id=$2 AND deleted_at IS NULL', [owner, data.document_id]);
    const record = existing.rows[0];
    if (!record || fields.some(f => {
      const actual = f === 'prescription_date' && record[f] instanceof Date ? record[f].toISOString().slice(0,10) : record[f];
      return !isDeepStrictEqual(actual, data[f]);
    })) throw failure(409, 'a different prescription already exists for this document');
    return { created: false, record };
  }
  async get(owner, id) {
    const { rows } = await this.pool.query('SELECT * FROM prescriptions WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL', [id, owner]);
    if (!rows.length) throw failure(404, 'prescription not found');
    return rows[0];
  }
  async search(owner, f) {
    const values = [owner], where = ['p.owner_id=$1', 'p.deleted_at IS NULL'];
    const add = (sql, value) => { values.push(value); where.push(sql.replace('?', '$'+values.length)); };
    if (f.medicine) add("EXISTS (SELECT 1 FROM jsonb_array_elements(p.medicines) m WHERE m->>'name' ILIKE ?)", '%'+literal(f.medicine)+'%');
    if (f.doctor) add('p.doctor_name ILIKE ?', '%'+literal(f.doctor)+'%');
    if (f.fromDate) add('p.prescription_date >= ?', f.fromDate);
    if (f.toDate) add('p.prescription_date <= ?', f.toDate);
    values.push(f.limit + 1, f.offset);
    const { rows } = await this.pool.query(`SELECT p.* FROM prescriptions p WHERE ${where.join(' AND ')}
      ORDER BY p.prescription_date DESC NULLS LAST, p.created_at DESC, p.id LIMIT $${values.length-1} OFFSET $${values.length}`, values);
    return { records: rows.slice(0, f.limit), limit: f.limit, offset: f.offset, hasMore: rows.length > f.limit };
  }
  async update(owner, id, version, data) {
    const values = [id, owner, version];
    const sets = Object.entries(data).map(([key,value]) => {
      values.push(key === 'medicines' ? JSON.stringify(value) : value);
      return `${key}=$${values.length}`;
    });
    const { rows } = await this.pool.query(`WITH changed AS (
      UPDATE prescriptions SET ${sets.join(',')}, version=version+1, updated_at=now()
      WHERE id=$1 AND owner_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING *
    ), audit AS (INSERT INTO medical_audit_logs(owner_id,record_id,action,version)
      SELECT owner_id,id,'update',version FROM changed) SELECT * FROM changed`, values);
    if (!rows.length) { await this.get(owner, id); throw failure(409, 'prescription has changed; reload and retry'); }
    return rows[0];
  }
  async delete(owner, id, version) {
    const { rows } = await this.pool.query(`WITH changed AS (
      UPDATE prescriptions SET deleted_at=now(), updated_at=now(), version=version+1
      WHERE id=$1 AND owner_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING *
    ), audit AS (INSERT INTO medical_audit_logs(owner_id,record_id,action,version)
      SELECT owner_id,id,'delete',version FROM changed) SELECT id FROM changed`, [id,owner,version]);
    if (!rows.length) { await this.get(owner,id); throw failure(409, 'prescription has changed; reload and retry'); }
  }
}
