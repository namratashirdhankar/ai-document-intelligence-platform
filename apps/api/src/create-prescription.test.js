import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.js';
test('create validates identity, document ownership and duplicate payloads', async () => {
  await fixture(async ({ db,base,alice,bob }) => {
    const id=randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp/synthetic','completed','alice')",[id]);
    const body={documentId:id,medicines:[{name:'Example'}]};
    const create=(data,token=alice)=>fetch(base+'/api/v1/prescriptions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify(data)});
    assert.equal((await create(body,bob)).status,409);
    assert.equal((await create({...body,ownerId:'bob'})).status,400);
    assert.equal((await create({...body,prescriptionDate:'2026-02-30'})).status,400);
    assert.equal((await create(body)).status,201);
    assert.equal((await create(body)).status,200);
    assert.equal((await create({...body,notes:'different'})).status,409);
    assert.equal((await db.query('SELECT * FROM medical_audit_logs')).rows.length,1);
  });
});
