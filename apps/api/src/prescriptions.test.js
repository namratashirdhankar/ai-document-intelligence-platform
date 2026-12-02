import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.js';

test('prescription lifecycle, filters, isolation, duplicate prevention, optimistic updates and audit', async () => {
  await fixture(async ({ db, base, alice, bob }) => {
    const doc = randomUUID(), otherDoc = randomUUID();
    for (const id of [doc,otherDoc]) await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp/synthetic','completed','alice')", [id]);
    const request = (path,method='GET',body,token=alice) => fetch(base+'/api/v1'+path, {
      method, headers: { 'content-type':'application/json', ...(token ? { authorization:`Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const payload = { documentId:doc, prescriptionDate:'2026-12-01',doctorName:'Dr Synthetic',medicines:[{name:'Example',dosage:'documented dose'}],verificationStatus:'verified' };
    assert.equal((await request('/prescriptions','POST',payload,null)).status,401);
    assert.equal((await request('/prescriptions','POST',payload,bob)).status,409);
    assert.equal((await request('/prescriptions','POST',{...payload, ownerId:'bob'})).status,400);
    assert.equal((await request('/prescriptions','POST',{...payload, prescriptionDate:'2026-02-30'})).status,400);
    const created = await request('/prescriptions','POST',payload); assert.equal(created.status,201);
    const record = await created.json(); assert.equal(record.owner_id,'alice'); assert.equal(record.medicines[0].frequency,null);
    assert.equal((await request('/prescriptions','POST',payload)).status,200);
    assert.equal((await request('/prescriptions','POST',{...payload,notes:'different'})).status,409);
    assert.equal((await request(`/prescriptions/${record.id}`,'GET',undefined,bob)).status,404);
    assert.equal((await request(`/prescriptions/${record.id}`,'PATCH',{version:1,notes:'stolen'},bob)).status,404);
    for (const query of ['medicine=example','doctor=synthetic','fromDate=2026-12-01&toDate=2026-12-01']) {
      const found = await (await request('/prescriptions?'+query)).json(); assert.equal(found.records.length,1);
    }
    for (const query of ['medicine=%25','medicine=%27%20OR%201=1--','doctor=unknown']) {
      assert.equal((await (await request('/prescriptions?'+query)).json()).records.length,0);
    }
    assert.equal((await request('/prescriptions?limit=-1')).status,400);
    assert.equal((await request('/prescriptions?fromDate=2026-12-02&toDate=2026-12-01')).status,400);
    assert.equal((await request('/prescriptions?medicine[x]=example')).status,400);
    const updated = await request(`/prescriptions/${record.id}`,'PATCH',{version:1,notes:'corrected'});
    assert.equal(updated.status,200); assert.equal((await updated.json()).version,2);
    assert.equal((await request(`/prescriptions/${record.id}`,'PATCH',{version:1,notes:'stale'})).status,409);
    const second = await (await request('/prescriptions','POST',{...payload,documentId:otherDoc,medicines:[{name:'Example',dosage:'changed documented dose'},{name:'Other'}]})).json();
    const compared = await (await request('/prescriptions/compare','POST',{ids:[record.id,second.id]})).json();
    assert.equal(compared.changed.length,1); assert.equal(compared.added.length,1); assert.equal(compared.sources.length,2);
    assert.equal((await request('/medical-history')).status,200);
    assert.equal((await request(`/prescriptions/${record.id}`,'DELETE',{version:2})).status,400);
    assert.equal((await request(`/prescriptions/${record.id}`,'DELETE',{version:2,confirm:true},bob)).status,404);
    assert.equal((await request(`/prescriptions/${record.id}`,'DELETE',{version:2,confirm:true})).status,204);
    assert.equal((await request(`/prescriptions/${record.id}`)).status,404);
    assert.equal((await request('/prescriptions','POST',payload)).status,409);
    const logs = await db.query('SELECT action FROM medical_audit_logs WHERE record_id=$1 ORDER BY id',[record.id]);
    assert.deepEqual(logs.rows.map(r=>r.action),['create','update','delete']);
    const foreignDoc = randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp','completed','bob')",[foreignDoc]);
    await assert.rejects(db.query('INSERT INTO prescriptions(id,owner_id,document_id) VALUES ($1,$2,$3)',[randomUUID(),'alice',foreignDoc]), /foreign key/);
  });
});
