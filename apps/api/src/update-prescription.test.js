import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.js';
import { randomUUID } from 'node:crypto';
test('updates require current version and owner, and audit atomically',async()=>{
  await fixture(async({db,base,alice,bob})=>{
    const doc=randomUUID(),id=randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp','completed','alice')",[doc]);
    await db.query("INSERT INTO prescriptions(id,owner_id,document_id) VALUES ($1,'alice',$2)",[id,doc]);
    const update=(body,token=alice)=>fetch(`${base}/api/v1/prescriptions/${id}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await update({version:1,notes:'stolen'},bob)).status,404);
    assert.equal((await update({notes:'missing version'})).status,400);
    assert.equal((await update({version:1,documentId:doc})).status,400);
    const result=await update({version:1,notes:'corrected'});assert.equal(result.status,200);assert.equal((await result.json()).version,2);
    assert.equal((await update({version:1,notes:'stale'})).status,409);
    const logs=await db.query('SELECT action,version FROM medical_audit_logs WHERE record_id=$1',[id]);assert.deepEqual(logs.rows,[{action:'update',version:2}]);
  });
});
