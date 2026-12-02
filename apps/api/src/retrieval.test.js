import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.js';
import { RetrievalService, chunks } from './retrieval/service.js';
test('vector and hybrid retrieval execute SQL, isolate owners and exclude deleted sources',async()=>{
  await fixture(async({db})=>{
    const provider={model:'synthetic-test-vectors',embed:async texts=>texts.map(t=>t.includes('heart')?[1,0]:[0,1])};
    const service=new RetrievalService(db,provider),a=randomUUID(),b=randomUUID();
    for(const [id,owner,text] of [[a,'alice','heart documented synthetic record'],[b,'bob','heart private other user']]){
      await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id,ocr_text) VALUES ($1,'synthetic','/tmp','completed',$2,$3)",[id,owner,text]);await service.index(owner,id);
    }
    await service.index('alice',a);assert.equal((await db.query('SELECT * FROM document_chunks WHERE owner_id=$1',['alice'])).rows.length,1);
    const found=await service.search('alice',{query:'heart',mode:'hybrid'});assert.equal(found.results.length,1);assert.equal(found.results[0].source.documentId,a);
    assert.equal((await service.search('alice',{query:'heart',mode:'keyword'})).results.length,1);
    await assert.rejects(service.index('bob',a),/not found/);
    await db.query("INSERT INTO prescriptions(id,owner_id,document_id,deleted_at) VALUES ($1,'alice',$2,now())",[randomUUID(),a]);
    assert.equal((await service.search('alice',{query:'heart',mode:'semantic'})).results.length,0);
    assert.ok(chunks('x'.repeat(3000)).length>1);
  });
});
