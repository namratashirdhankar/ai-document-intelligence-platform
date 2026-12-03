import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './fixture.js';
test('get prescription is scoped to authenticated owner', async () => {
  await fixture(async ({db,base,alice,bob}) => {
    const doc=randomUUID(),id=randomUUID();
    await db.query("INSERT INTO documents(id,original_name,file_path,status,owner_id) VALUES ($1,'synthetic','/tmp','completed','alice')",[doc]);
    await db.query('INSERT INTO prescriptions(id,owner_id,document_id) VALUES ($1,$2,$3)',[id,'alice',doc]);
    for (const [token,status] of [[alice,200],[bob,404],[null,401]]) {
      assert.equal((await fetch(`${base}/api/v1/prescriptions/${id}`,{headers:token?{authorization:`Bearer ${token}`}:{}})).status,status);
    }
    assert.equal((await fetch(`${base}/api/v1/prescriptions/not-a-uuid`,{headers:{authorization:`Bearer ${alice}`}})).status,400);
  });
});
