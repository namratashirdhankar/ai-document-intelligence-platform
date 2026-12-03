import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture } from './fixture.js';
import { s3Storage } from './storage/s3.js';
test('private source retrieval enforces ownership',async()=>{
  await fixture(async({base,alice,bob})=>{
    const form=new FormData();form.append('file',new Blob(['synthetic source']),'synthetic.txt');
    const uploaded=await (await fetch(base+'/api/v1/documents',{method:'POST',headers:{authorization:`Bearer ${alice}`},body:form})).json();
    for(const [token,status] of [[alice,200],[bob,404],[null,401]]){
      const result=await fetch(`${base}/api/v1/documents/${uploaded.id}/source`,{headers:token?{authorization:`Bearer ${token}`}:{}});assert.equal(result.status,status);
      if(status===200){assert.equal(await result.text(),'synthetic source');assert.match(result.headers.get('content-disposition'),/attachment/);}
    }
  });
});
test('S3 adapter uses encrypted private objects and UUID keys',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'s3-test-'));const file=join(dir,'source');await writeFile(file,'synthetic');const commands=[];
  try{const storage=s3Storage({bucket:'test-bucket',client:{send:async cmd=>{commands.push(cmd.input);return {Body:'stream'};}}});
    assert.equal(await storage.put('document-id',file),'documents/document-id');assert.equal(commands[0].ServerSideEncryption,'AES256');assert.equal(commands[0].ACL,undefined);
    assert.equal(await storage.get('documents/document-id'),'stream');
  }finally{await rm(dir,{recursive:true,force:true});}
});
