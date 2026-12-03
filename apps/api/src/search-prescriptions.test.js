import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.js';
import { randomUUID } from 'node:crypto';
test('prescription filters are literal, paginated and owner scoped',async()=>{
  await fixture(async({db,base,alice,bob})=>{
    for(let i=0;i<3;i++){
      const doc=randomUUID();
      await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp','completed','alice')",[doc]);
      await db.query("INSERT INTO prescriptions(id,owner_id,document_id,prescription_date,doctor_name,medicines) VALUES ($1,'alice',$2,'2026-12-01','Dr Example',$3)",[randomUUID(),doc,JSON.stringify([{name:'Synthetic medicine'}])]);
    }
    const search=(q,token=alice)=>fetch(`${base}/api/v1/prescriptions?${q}`,{headers:{authorization:`Bearer ${token}`}});
    for(const q of ['medicine=synthetic','doctor=example','fromDate=2026-12-01&toDate=2026-12-01']) assert.equal((await (await search(q)).json()).records.length,3);
    assert.equal((await (await search('medicine=%25')).json()).records.length,0);
    assert.equal((await (await search('doctor=example',bob)).json()).records.length,0);
    const page=await (await search('limit=2&offset=0')).json();assert.equal(page.records.length,2);assert.equal(page.hasMore,true);
    assert.equal((await (await search('limit=2&offset=2')).json()).hasMore,false);
    assert.equal((await search('limit=-1')).status,400);
    assert.equal((await search('fromDate=2026-12-02&toDate=2026-12-01')).status,400);
  });
});
