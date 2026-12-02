import { invalid, uuid } from '../prescriptions/validation.js';
export function chunks(text, size=1200, overlap=160) {
  if (!text.trim()) return [];
  const result=[];
  for(let start=0;start<Math.min(text.length,100000);start+=size-overlap) result.push(text.slice(start,start+size));
  return result;
}
export function openAIEmbeddings({key=process.env.OPENAI_API_KEY,model=process.env.EMBEDDING_MODEL||'text-embedding-3-small',fetchFn=fetch}={}) {
  const embed=async texts=>{
    if(!key) throw Object.assign(new Error('Semantic retrieval requires an embedding provider'),{status:503});
    const response=await fetchFn('https://api.openai.com/v1/embeddings',{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},
      body:JSON.stringify({model,input:texts}),signal:AbortSignal.timeout(45000)});
    if(!response.ok) throw Object.assign(new Error('Embedding service unavailable'),{status:502});
    const data=await response.json();
    const vectors=data.data?.sort((a,b)=>a.index-b.index).map(d=>d.embedding);
    if(!Array.isArray(vectors)||vectors.length!==texts.length||vectors.some(v=>!Array.isArray(v)||v.length<2||v.length>3072||v.some(n=>!Number.isFinite(n)))) throw Object.assign(new Error('Invalid embedding response'),{status:502});
    return vectors;
  };
  return {embed,model};
}
export class RetrievalService {
  constructor(pool,provider=openAIEmbeddings()){this.pool=pool;this.provider=provider;}
  async index(owner,documentId){
    uuid(documentId);
    const {rows}=await this.pool.query("SELECT ocr_text FROM documents WHERE id=$1 AND owner_id=$2 AND status='completed'",[documentId,owner]);
    if(!rows.length)throw Object.assign(new Error('owned processed document not found'),{status:404});
    const parts=chunks(rows[0].ocr_text||'');if(!parts.length)throw invalid('document has no OCR text');
    const vectors=await this.provider.embed(parts);
    // One statement atomically replaces all chunks; retries cannot duplicate chunks.
    const entries=parts.map((content,i)=>({chunk_index:i,content,embedding:vectors[i]}));
    await this.pool.query(`WITH removed AS (DELETE FROM document_chunks WHERE document_id=$1 AND owner_id=$2 AND chunk_index >= jsonb_array_length($3::jsonb)),
      inserted AS (INSERT INTO document_chunks(document_id,owner_id,chunk_index,content,embedding,embedding_model)
        SELECT $1,$2,e.chunk_index,e.content,e.embedding,$4 FROM jsonb_to_recordset($3::jsonb)
        AS e(chunk_index integer,content text,embedding double precision[])
        ON CONFLICT(document_id,chunk_index) DO UPDATE SET content=EXCLUDED.content,
          embedding=EXCLUDED.embedding, embedding_model=EXCLUDED.embedding_model, created_at=now()
        RETURNING document_id)
      SELECT count(*) FROM inserted`,[documentId,owner,JSON.stringify(entries),this.provider.model]);
    return {documentId,chunks:parts.length,model:this.provider.model};
  }
  async search(owner,{query,limit=5,mode='hybrid'}){
    if(typeof query!=='string'||!query.trim()||query.length>2000||!Number.isInteger(limit)||limit<1||limit>20||!['semantic','hybrid','keyword'].includes(mode))throw invalid('invalid retrieval query');
    let vector=null;
    if(mode!=='keyword') vector=(await this.provider.embed([query]))[0];
    const {rows}=await this.pool.query(`WITH candidates AS (
      SELECT c.*,ts_rank_cd(to_tsvector('simple',c.content),plainto_tsquery('simple',$2)) AS lexical,
      CASE WHEN $3::double precision[] IS NULL THEN 0 ELSE (
        SELECT COALESCE(sum(v.a*v.b)/NULLIF(sqrt(sum(v.a*v.a))*sqrt(sum(v.b*v.b)),0),0)
        FROM unnest(c.embedding,$3::double precision[]) AS v(a,b)) END AS cosine
      FROM document_chunks c WHERE c.owner_id=$1
      AND ($3::double precision[] IS NULL OR (c.embedding_model=$4 AND cardinality(c.embedding)=cardinality($3::double precision[])))
      AND NOT EXISTS(SELECT 1 FROM prescriptions p WHERE p.document_id=c.document_id AND p.deleted_at IS NOT NULL)
    ), ranked AS (
      SELECT *,row_number() OVER(ORDER BY cosine DESC,document_id,chunk_index) AS semantic_rank,
      row_number() OVER(ORDER BY lexical DESC,document_id,chunk_index) AS keyword_rank FROM candidates
    ) SELECT document_id,chunk_index,content,cosine,lexical,
      CASE WHEN $5='keyword' THEN lexical WHEN $5='semantic' THEN cosine
        ELSE 1.0/(60+semantic_rank)+CASE WHEN lexical>0 THEN 1.0/(60+keyword_rank) ELSE 0 END END AS score
      FROM ranked WHERE ($5!='keyword' OR lexical>0) ORDER BY score DESC,document_id,chunk_index LIMIT $6`,[owner,query,vector,this.provider.model,mode,limit]);
    return {mode,results:rows.map(r=>({text:r.content,score:Number(r.score),source:{documentId:r.document_id,chunkIndex:r.chunk_index}}))};
  }
}
