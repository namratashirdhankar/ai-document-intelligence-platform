import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.js';
import { randomUUID } from 'node:crypto';
test('delete requires confirmation, owner and current version and retains audit',async()=>{
  await fixture(async({db,base,alice,bob})=>{
    const doc=randomUUID(),id=randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp','completed','alice')",[doc]);
    await db.query("INSERT INTO prescriptions(id,owner_id,document_id) VALUES ($1,'alice',$2)",[id,doc]);
    const del=(body,token=alice)=>fetch(`${base}/api/v1/prescriptions/${id}`,{method:'DELETE',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await del({version:1})).status,400);
    assert.equal((await del({version:1,confirm:true},bob)).status,404);
    assert.equal((await del({version:2,confirm:true})).status,409);
    assert.equal((await del({version:1,confirm:true})).status,204);
    assert.equal((await del({version:1,confirm:true})).status,404);
    const logs=await db.query('SELECT action,version FROM medical_audit_logs WHERE record_id=$1',[id]);assert.deepEqual(logs.rows,[{action:'delete',version:2}]);
    assert.ok((await db.query('SELECT deleted_at FROM prescriptions WHERE id=$1',[id])).rows[0].deleted_at);
  });
});
