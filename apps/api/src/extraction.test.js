import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.js';
test('extraction requires owned completed document and returns unverified draft without saving',async()=>{
  let calls=0;
  const fetchFn=async()=>{calls++;return Response.json({draft:{prescriptionDate:null,doctorName:null,diagnosis:null,notes:null,medicines:[{name:'Synthetic',dosage:null,frequency:null,duration:null,instructions:null}],uncertainFields:['dosage']},provider:'test'});};
  await fixture(async({db,base,alice,bob})=>{
    const id=randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id,ocr_text) VALUES ($1,'synthetic','/tmp','completed','alice','Medicine: Synthetic')",[id]);
    const extract=token=>fetch(`${base}/api/v1/documents/${id}/extract`,{method:'POST',headers:token?{authorization:`Bearer ${token}`}:{}});
    assert.equal((await extract(bob)).status,404);assert.equal((await extract()).status,401);assert.equal(calls,0);
    const response=await extract(alice);assert.equal(response.status,200);const data=await response.json();
    assert.equal(data.draft.verificationStatus,'pending');assert.equal(data.requiresVerification,true);assert.equal(data.draft.medicines[0].dosage,null);
    assert.equal((await db.query('SELECT * FROM prescriptions')).rows.length,0);
  },{fetchFn});
});
