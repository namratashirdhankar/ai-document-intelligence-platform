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

const draft=(medicines,uncertainFields=[])=>({draft:{prescriptionDate:null,doctorName:null,diagnosis:null,notes:null,medicines,uncertainFields},provider:'test'});
async function withDocument(fetchFn,fn){
  await fixture(async({db,base,alice})=>{
    const id=randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id,ocr_text,result) VALUES ($1,'synthetic','/tmp','completed','alice','Medicine: Synthetic','{}')",[id]);
    const post=(route,body)=>fetch(`${base}/api/v1/documents/${id}/${route}`,{method:'POST',headers:{authorization:`Bearer ${alice}`,'content-type':'application/json'},body:JSON.stringify(body??{})});
    await fn({post,id});
  },{fetchFn,llmUrl:'http://llm.invalid'});
}

test('extraction keeps unreadable-medicine warnings, also when no medicine remains',async()=>{
  const warning='A medicine name could not be read (dosage 5 mg); enter it from the source document.';
  let next=draft([],[warning]);
  await withDocument(async()=>Response.json(next),async({post})=>{
    let data=await (await post('extract')).json();
    assert.equal(data.draft,null);
    assert.deepEqual(data.warnings,[warning,'No medicines could be reliably extracted. Enter details from the source document.']);
    next=draft([{name:'Synthetic',dosage:null,frequency:null,duration:null,instructions:null}],[warning]);
    data=await (await post('extract')).json();
    assert.deepEqual(data.warnings,[warning]);
    assert.equal(data.draft.medicines.length,1);
  });
});

test('upstream timeouts map to 504, llm-service 503 passes through, other failures 502',async()=>{
  let mode='timeout';
  const fetchFn=async(url,init)=>{
    assert.ok(init.signal,'every llm-service call has a deadline');
    if(mode==='timeout') throw new DOMException('The operation was aborted due to timeout','TimeoutError');
    if(mode==='abort') throw new DOMException('aborted','AbortError');
    if(mode==='offline') throw new TypeError('fetch failed');
    if(mode==='504') return Response.json({detail:'OpenRouter request timed out'},{status:504});
    if(mode==='503') return Response.json({detail:'OpenRouter model busy or quota exhausted; retry later'},{status:503});
    if(mode==='503-opaque') return new Response('<html>busy</html>',{status:503});
    if(mode==='500') return Response.json({detail:'secret upstream detail'},{status:500});
    if(mode==='bad-json') return new Response('not json',{status:200});
    return Response.json({answer:'ok',provider:'test'});
  };
  await withDocument(fetchFn,async({post})=>{
    for(const route of ['extract','chat']){
      const body={question:'total?'};
      for(const [m,status,error] of [
        ['timeout',504,'AI service timed out'],['abort',504,'AI service timed out'],['504',504,'AI service timed out'],
        ['503',503,'OpenRouter model busy or quota exhausted; retry later'],['503-opaque',503,'AI service busy or not configured; retry later'],
        ['offline',502,null],['500',502,null],['bad-json',502,null]]){
        mode=m;
        const r=await post(route,body);
        assert.equal(r.status,status,`${route} ${m}`);
        const data=await r.json();
        if(error) assert.equal(data.error,error,`${route} ${m}`);
        else assert.match(data.error,/unavailable/,`${route} ${m}`);
        assert.ok(!JSON.stringify(data).includes('secret'));
      }
    }
    mode='ok';
    const chat=await post('chat',{question:'total?'});
    assert.equal(chat.status,200);assert.deepEqual(await chat.json(),{answer:'ok',provider:'test'});
  });
});
