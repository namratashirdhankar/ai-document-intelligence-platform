import { invalid, uuid } from '../prescriptions/validation.js';
export function chunks(text, size=1200, overlap=160) {
  if (!text.trim()) return [];
  const result=[];
  for(let start=0;start<Math.min(text.length,100000);start+=size-overlap) result.push(text.slice(start,start+size));
  return result;
}
export const OPENAI_EMBEDDINGS_URL='https://api.openai.com/v1';
export const KEYWORD_ONLY_MODEL='keyword-only';
// OpenAI-compatible embeddings. EMBEDDING_API_KEY/EMBEDDING_BASE_URL select any compatible
// endpoint. OPENAI_API_KEY is only used as a fallback for OpenAI's own endpoint, so an OpenAI
// key is never sent to a different host just because EMBEDDING_BASE_URL was set.
export function embeddingConfig(env=process.env){
  const baseUrl=(env.EMBEDDING_BASE_URL||OPENAI_EMBEDDINGS_URL).trim().replace(/\/+$/,'');
  if(!/^https?:\/\/[^\s/]+/i.test(baseUrl)) throw new Error('EMBEDDING_BASE_URL must be an http(s) URL');
  // Whitespace-only keys count as unset, so a blank `EMBEDDING_API_KEY= ` never enables embeddings.
  const clean=v=>(typeof v==='string'?v.trim():'');
  const key=clean(env.EMBEDDING_API_KEY)||(baseUrl===OPENAI_EMBEDDINGS_URL?clean(env.OPENAI_API_KEY):'');
  return {baseUrl,key,model:env.EMBEDDING_MODEL||'text-embedding-3-small'};
}
export function openAIEmbeddings({env=process.env,fetchFn=fetch,...overrides}={}) {
  const {key,baseUrl,model}={...embeddingConfig(env),...Object.fromEntries(Object.entries(overrides).filter(([,v])=>v!==undefined))};
  const embed=async texts=>{
    if(!key) throw Object.assign(new Error('Semantic retrieval requires an embedding provider'),{status:503,code:'EMBEDDINGS_UNAVAILABLE'});
    let response;
    try{
      response=await fetchFn(`${baseUrl}/embeddings`,{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},
        body:JSON.stringify({model,input:texts}),signal:AbortSignal.timeout(45000)});
    }catch{throw Object.assign(new Error('Embedding service unavailable'),{status:502});}
    if(response.status===429) throw Object.assign(new Error('Embedding service busy or quota exhausted'),{status:503});
    if(!response.ok) throw Object.assign(new Error('Embedding service unavailable'),{status:502});
    const data=await response.json().catch(()=>null);
    const vectors=data?.data?.sort((a,b)=>a.index-b.index).map(d=>d.embedding);
    if(!Array.isArray(vectors)||vectors.length!==texts.length||vectors.some(v=>!Array.isArray(v)||v.length<2||v.length>3072||v.some(n=>!Number.isFinite(n)))) throw Object.assign(new Error('Invalid embedding response'),{status:502});
    return vectors;
  };
  return {embed,model,available:Boolean(key)};
}
export class RetrievalService {
  constructor(pool,provider=openAIEmbeddings()){this.pool=pool;this.provider=provider;}
  async index(owner,documentId){
    uuid(documentId);
    const {rows}=await this.pool.query("SELECT ocr_text FROM documents WHERE id=$1 AND owner_id=$2 AND status='completed'",[documentId,owner]);
    if(!rows.length)throw Object.assign(new Error('owned processed document not found'),{status:404});
    const parts=chunks(rows[0].ocr_text||'');if(!parts.length)throw invalid('document has no OCR text');
    // Without an embedding provider, chunks are still stored (vector NULL) so keyword search works.
    const embedded=this.provider.available!==false;
    const vectors=embedded?await this.provider.embed(parts):parts.map(()=>null);
    const model=embedded?this.provider.model:KEYWORD_ONLY_MODEL;
    // One statement atomically replaces all chunks; retries cannot duplicate chunks.
    const entries=parts.map((content,i)=>({chunk_index:i,content,embedding:vectors[i]}));
    await this.pool.query(`WITH removed AS (DELETE FROM document_chunks WHERE document_id=$1 AND owner_id=$2 AND chunk_index >= jsonb_array_length($3::jsonb)),
      inserted AS (INSERT INTO document_chunks(document_id,owner_id,chunk_index,content,embedding,embedding_model)
        SELECT $1,$2,e.chunk_index,e.content,e.embedding,$4 FROM jsonb_to_recordset($3::jsonb)
        AS e(chunk_index integer,content text,embedding double precision[])
        ON CONFLICT(document_id,chunk_index) DO UPDATE SET content=EXCLUDED.content,
          embedding=EXCLUDED.embedding, embedding_model=EXCLUDED.embedding_model, created_at=now()
        RETURNING document_id)
      SELECT count(*) FROM inserted`,[documentId,owner,JSON.stringify(entries),model]);
    if(!embedded) return {documentId,chunks:parts.length,model:null,embeddings:false,
      warning:'No embedding provider configured; indexed for keyword search only. Reindex after configuring embeddings.'};
    return {documentId,chunks:parts.length,model,embeddings:true};
  }
  async search(owner,{query,limit=5,mode='hybrid'}){
    if(typeof query!=='string'||!query.trim()||query.length>2000||!Number.isInteger(limit)||limit<1||limit>20||!['semantic','hybrid','keyword'].includes(mode))throw invalid('invalid retrieval query');
    const requestedMode=mode;let vector=null,fallback;
    if(mode!=='keyword'){
      if(this.provider.available===false) fallback='embeddings_unavailable';
      else try{vector=(await this.provider.embed([query]))[0];}
      catch(err){if(err.status===502||err.status===503) fallback='embeddings_error'; else throw err;}
      if(fallback) mode='keyword';
    }
    // Keyword-only chunks (embedding NULL) stay hybrid candidates: they score on the lexical
    // part only (vector similarity 0, no semantic rank). Semantic mode excludes them and says so.
    const {rows}=await this.pool.query(`WITH candidates AS (
      SELECT c.*,ts_rank_cd(to_tsvector('simple',c.content),plainto_tsquery('simple',$2)) AS lexical,
      ($3::double precision[] IS NOT NULL AND c.embedding IS NOT NULL) AS has_vector,
      CASE WHEN $3::double precision[] IS NULL OR c.embedding IS NULL THEN 0 ELSE (
        SELECT COALESCE(sum(v.a*v.b)/NULLIF(sqrt(sum(v.a*v.a))*sqrt(sum(v.b*v.b)),0),0)
        FROM unnest(c.embedding,$3::double precision[]) AS v(a,b)) END AS cosine
      FROM document_chunks c WHERE c.owner_id=$1
      AND ($3::double precision[] IS NULL OR ($5='hybrid' AND c.embedding IS NULL)
        OR (c.embedding_model=$4 AND cardinality(c.embedding)=cardinality($3::double precision[])))
      AND NOT EXISTS(SELECT 1 FROM prescriptions p WHERE p.document_id=c.document_id AND p.deleted_at IS NOT NULL)
    ), ranked AS (
      SELECT *,row_number() OVER(PARTITION BY has_vector ORDER BY cosine DESC,document_id,chunk_index) AS semantic_rank,
      row_number() OVER(ORDER BY lexical DESC,document_id,chunk_index) AS keyword_rank FROM candidates
    ) SELECT document_id,chunk_index,content,cosine,lexical,
      CASE WHEN $5='keyword' THEN lexical WHEN $5='semantic' THEN cosine
        ELSE CASE WHEN has_vector THEN 1.0/(60+semantic_rank) ELSE 0 END
          +CASE WHEN lexical>0 THEN 1.0/(60+keyword_rank) ELSE 0 END END AS score
      FROM ranked WHERE CASE WHEN $5='keyword' THEN lexical>0 WHEN $5='hybrid' THEN has_vector OR lexical>0 ELSE true END
      ORDER BY score DESC,document_id,chunk_index LIMIT $6`,[owner,query,vector,this.provider.model,mode,limit]);
    let skipped;
    if(mode==='semantic'){
      const {rows:[{n}]}=await this.pool.query(`SELECT count(*)::int AS n FROM document_chunks c WHERE c.owner_id=$1 AND c.embedding IS NULL
        AND NOT EXISTS(SELECT 1 FROM prescriptions p WHERE p.document_id=c.document_id AND p.deleted_at IS NOT NULL)`,[owner]);
      if(n>0) skipped={keywordOnlyChunks:n,note:'Keyword-only chunks were excluded from semantic search; use hybrid or keyword mode, or reindex them with embeddings.'};
    }
    const results=rows.map(r=>({text:r.content,score:Number(r.score),source:{documentId:r.document_id,chunkIndex:r.chunk_index}}));
    return {mode,...(fallback?{requestedMode,fallback}:{}),...(skipped?{skipped}:{}),results};
  }
}
