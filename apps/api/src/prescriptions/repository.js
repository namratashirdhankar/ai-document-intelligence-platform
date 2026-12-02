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
}
