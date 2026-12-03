const $ = id => document.getElementById(id);
let documents = [], selectedDocument = null, selectedFile = null, uploading = false;
let documentRequest = 0, chatRequest = 0, listRequest = 0, pollTimer, toastTimer;
const statusLabels = { completed: 'Ready', processing: 'Processing', queued: 'Queued', failed: 'Needs attention' };
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const badge = status => `<span class="badge ${Object.hasOwn(statusLabels,status) ? status : ''}">${icon(status === 'completed' ? 'check' : status === 'failed' ? 'help' : 'clock')}${escapeHTML(statusLabels[status] || status)}</span>`;
const dateFormat = value => { const d = new Date(value); return Number.isNaN(d.getTime()) ? 'Date unavailable' : d.toLocaleDateString(undefined, {day:'numeric',month:'short',year:'numeric'}); };
function amount(result) {
  if(result?.total == null) return '—';
  const total = Number(result.total);
  if(!Number.isFinite(total)) return String(result.total);
  try { return result.currency ? new Intl.NumberFormat(undefined,{style:'currency',currency:result.currency}).format(total) : new Intl.NumberFormat(undefined,{minimumFractionDigits:2,maximumFractionDigits:2}).format(total); }
  catch { return String(result.total); }
}
async function jsonResponse(url, options) {
  let response;
  try { response = await fetch(url, options); }
  catch { throw new Error('Can’t connect to the app. Check your connection and try again.'); }
  let data;
  try { data = await response.json(); } catch { throw new Error('The app returned an unexpected response. Please try again.'); }
  if(!response.ok) throw new Error(data.error || data.detail || 'Something went wrong. Please try again.');
  return data;
}
function toast(text) { $('toast').textContent = text; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4500); }

// Save the chosen appearance and follow OS changes when System is selected.
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let theme = 'system';
try { theme = localStorage.getItem('aidoc-theme') || 'system'; } catch {}
if(!['system','light','dark'].includes(theme)) theme = 'system';
$('theme').value = theme;
function applyTheme() { document.documentElement.dataset.theme = theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : theme; }
applyTheme();
$('theme').addEventListener('change', () => { theme = $('theme').value; try { localStorage.setItem('aidoc-theme', theme); } catch {} applyTheme(); });
systemTheme.addEventListener('change', applyTheme);
function closeMenu() { $('sidebar').classList.remove('open'); $('sidebar-backdrop').hidden = true; $('menu').setAttribute('aria-expanded','false'); }
$('menu').addEventListener('click', () => { const open = !$('sidebar').classList.contains('open'); $('sidebar').classList.toggle('open',open); $('sidebar-backdrop').hidden = !open; $('menu').setAttribute('aria-expanded',String(open)); });
$('sidebar-backdrop').addEventListener('click', closeMenu);
document.addEventListener('keydown', e => { if(e.key === 'Escape') closeMenu(); });

function statsHTML() {
  const ready = documents.filter(d => d.status === 'completed').length;
  const pending = documents.filter(d => ['processing','queued'].includes(d.status)).length;
  return [ ['doc','', 'Total documents',documents.length,'In your document library'], ['check','green','Ready to explore',ready,'Extracted and ready for questions'], ['clock','amber','In progress',pending,'Queued or being processed'] ].map(([i,c,label,n,caption]) => `<article class="stat"><span class="stat-icon ${c}">${icon(i)}</span><div><div class="stat-label">${label}</div><div class="stat-number">${n}</div><div class="stat-caption">${caption}</div></div></article>`).join('');
}
function renderLibrary() {
  $('document-stats').innerHTML = statsHTML(); $('overview-stats').innerHTML = statsHTML();
  $('nav-count').textContent = documents.length; $('library-count').textContent = documents.length;
  const query = $('search').value.toLocaleLowerCase().trim(), filter = $('filter').value;
  const visible = documents.filter(d => (!query || d.original_name.toLocaleLowerCase().includes(query)) && (filter === 'all' || d.status === filter));
  $('document-rows').innerHTML = visible.map(d => {
    const ext = d.original_name.split('.').pop().toUpperCase();
    return `<tr><td><div class="document-cell"><span class="file-icon">${icon('doc')}</span><div><button class="document-name" data-document="${escapeHTML(d.id)}" title="${escapeHTML(d.original_name)}">${escapeHTML(d.original_name)}</button><div class="file-type">${escapeHTML(ext)} document</div></div></div></td><td>${badge(d.status)}</td><td>${escapeHTML(dateFormat(d.created_at))}</td><td class="amount">${escapeHTML(d.status === 'completed' ? amount(d.result) : '—')}</td><td><button class="open-button" data-document="${escapeHTML(d.id)}" aria-label="Open ${escapeHTML(d.original_name)}">Open</button></td></tr>`;
  }).join('');
  $('library-empty').hidden = visible.length > 0;
  const filtered = !!query || filter !== 'all';
  $('empty-title').textContent = filtered ? 'No matching documents' : 'Your first document starts here';
  $('empty-copy').textContent = filtered ? 'Try a different name or choose “All statuses” to see more documents.' : 'Upload an invoice or receipt. We’ll extract the details so you can skip the manual entry.';
  $('library-empty').querySelector('button').hidden = filtered;
  $('visible-count').textContent = `Showing ${visible.length} of ${documents.length} documents · Latest 100`;
}
async function loadDocuments() {
  const request = ++listRequest;
  $('refresh').disabled = true;
  try {
    const data = await jsonResponse('/api/documents');
    if(request !== listRequest) return;
    documents = data; renderLibrary(); $('library-message').hidden = true;
  } catch(e) {
    if(request !== listRequest) return;
    $('library-message').textContent = e.message + ' Use Refresh to try again.'; $('library-message').hidden = false;
    if(!documents.length) { $('visible-count').textContent = 'Documents unavailable'; $('library-empty').hidden = true; }
  } finally { if(request === listRequest) $('refresh').disabled = false; }
}
$('refresh').addEventListener('click', loadDocuments);
$('search').addEventListener('input', renderLibrary); $('filter').addEventListener('change',renderLibrary);
$('document-rows').addEventListener('click', e => { const b = e.target.closest('[data-document]'); if(b) location.hash = 'document/' + encodeURIComponent(b.dataset.document); });
function route() {
  closeMenu(); clearTimeout(pollTimer); documentRequest++; chatRequest++;
  const hash = location.hash.slice(1) || 'documents';
  const detail = hash.startsWith('document/');
  const view = detail ? 'detail' : ['documents','overview','help'].includes(hash) ? hash : 'documents';
  document.querySelectorAll('.view').forEach(el => el.hidden = el.id !== view+'-view');
  document.querySelectorAll('[data-nav]').forEach(el => { const active = el.dataset.nav === (detail ? 'documents' : view); el.classList.toggle('active',active); if(active) el.setAttribute('aria-current','page'); else el.removeAttribute('aria-current'); });
  const title = detail ? 'Document details' : {documents:'Documents',overview:'Overview',help:'How it works'}[view];
  $('breadcrumb').textContent = title; document.title = `Invoice Intelligence · ${title}`;
  if(detail) {
    let id; try { id = decodeURIComponent(hash.slice(9)); } catch { id = ''; }
    selectedDocument = null; $('detail-name').textContent = 'Loading document…'; $('detail-meta').textContent = ''; $('detail-status').replaceChildren(); $('fields').replaceChildren(); $('summary-section').hidden = true; $('detail-notice').hidden = true; $('raw-result').textContent = 'Loading…'; $('copy').disabled = true;
    $('chat').replaceChildren(); message('assistant','Getting your document ready…'); setChatEnabled(false);
    loadDetail(id, true);
  } else { selectedDocument = null; loadDocuments(); }
  window.scrollTo(0,0);
}
window.addEventListener('hashchange',route); $('back').addEventListener('click',() => location.hash = 'documents');
function setChatEnabled(enabled) { $('question').disabled = !enabled; $('send').disabled = !enabled; document.querySelectorAll('[data-question]').forEach(b => b.disabled = !enabled); }
function message(role,text) { const el = document.createElement('div'); el.className = 'bubble '+role; el.textContent = text; $('chat').append(el); $('chat').scrollTop = $('chat').scrollHeight; return el; }
function renderDetail(doc, resetChat) {
  selectedDocument = doc; const ready = doc.status === 'completed';
  $('detail-name').textContent = doc.original_name; $('detail-meta').textContent = 'Added ' + dateFormat(doc.created_at); $('detail-status').innerHTML = badge(doc.status);
  $('detail-notice').hidden = ready; $('detail-notice').classList.toggle('error',doc.status === 'failed');
  $('detail-notice').textContent = doc.status === 'failed' ? 'We couldn’t process this document. Check that the file is a readable PDF or image, then upload it again. Details: ' + (doc.error || 'Processing failed.') : 'Your document is being processed. This page will update automatically when it’s ready.';
  const result = doc.result || {};
  const fields = [['invoiceNumber','Invoice number'],['vendor','Vendor / supplier'],['invoiceDate','Invoice date'],['documentType','Document type'],['subtotal','Subtotal'],['tax','Tax'],['currency','Currency'],['total','Total amount']];
  $('fields').innerHTML = fields.map(([key,label]) => { let value = result[key]; if(key === 'total' && value != null) value = amount(result); return `<div class="field ${key === 'total' ? 'highlight' : ''}"><dt>${label}</dt><dd>${value == null || value === '' ? `<span class="missing">${ready ? 'Not found' : 'Waiting for extraction'}</span>` : escapeHTML(value)}</dd></div>`; }).join('');
  $('summary-section').hidden = !result.summary; $('summary').textContent = result.summary || '';
  $('raw-result').textContent = JSON.stringify(doc.result || {status:doc.status},null,2); $('copy').disabled = !ready;
  if(resetChat) { $('chat').replaceChildren(); message('assistant',ready ? 'Your document is ready. Ask me about the total, invoice number, or a summary. You can also choose a question below.' : doc.status === 'failed' ? 'This document needs to be processed successfully before you can ask questions.' : 'I’ll be ready to answer questions as soon as processing finishes.'); $('question').value = ''; }
  setChatEnabled(ready);
}
async function loadDetail(id, resetChat = false) {
  const request = documentRequest;
  try {
    const doc = await jsonResponse('/api/documents/'+encodeURIComponent(id));
    if(request !== documentRequest) return;
    const becameReady = selectedDocument?.status !== 'completed' && doc.status === 'completed';
    renderDetail(doc,resetChat || becameReady);
    if(['queued','processing'].includes(doc.status)) pollTimer = setTimeout(() => loadDetail(id),2000);
  } catch(e) { if(request !== documentRequest) return; $('detail-name').textContent = 'Document unavailable'; $('detail-notice').textContent = e.message + ' Return to Documents and try opening it again.'; $('detail-notice').hidden = false; $('detail-notice').classList.add('error'); $('chat').replaceChildren(); message('assistant','Open a processed document to ask questions.'); }
}
$('copy').addEventListener('click',async () => { try { await navigator.clipboard.writeText(JSON.stringify(selectedDocument.result,null,2)); toast('Extracted details copied to clipboard'); } catch { toast('Copy is unavailable. You can select the text under “View extracted JSON”.'); } });
async function ask(event) {
  event.preventDefault(); if(!selectedDocument || $('send').disabled) return;
  const question = $('question').value.trim(); if(!question) return;
  const id = selectedDocument.id, request = ++chatRequest;
  $('question').value = ''; message('user',question); setChatEnabled(false); const pending = message('assistant','Looking through your document…');
  try { const data = await jsonResponse('/api/documents/'+encodeURIComponent(id)+'/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question}),signal:AbortSignal.timeout(45000)}); if(request !== chatRequest) return; pending.textContent = data.answer; }
  catch(e) { if(request !== chatRequest) return; pending.textContent = 'Unable to answer: '+e.message; }
  finally { if(request === chatRequest) { setChatEnabled(selectedDocument?.status === 'completed'); $('chat').scrollTop = $('chat').scrollHeight; $('question').focus(); } }
}
$('ask-form').addEventListener('submit',ask);
document.querySelectorAll('[data-question]').forEach(button => button.addEventListener('click', () => { $('question').value = button.dataset.question; $('ask-form').requestSubmit(); }));

function openUpload() { closeMenu(); if(!$('upload-dialog').open) $('upload-dialog').showModal(); }
document.querySelectorAll('[data-upload]').forEach(b => b.addEventListener('click',openUpload));
function closeUpload() { if(!uploading) $('upload-dialog').close(); }
$('close-upload').addEventListener('click',closeUpload); $('cancel-upload').addEventListener('click',closeUpload);
$('upload-dialog').addEventListener('cancel',e => { if(uploading) e.preventDefault(); });
$('upload-dialog').addEventListener('click',e => { if(e.target === $('upload-dialog')) { const r = e.target.getBoundingClientRect(); if(e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeUpload(); } });
function selectFile(file) {
  if(uploading) return;
  selectedFile = null; $('upload').disabled = true; $('selected-file').hidden = true; $('upload-status').classList.remove('error'); $('upload-status').textContent = '';
  if(!file) return;
  let error = '';
  if(!/\.(pdf|png|jpe?g)$/i.test(file.name)) error = 'Choose a PDF, PNG, or JPG file.';
  else if(file.size > 10*1024*1024) error = 'This file is too large. Please choose a file smaller than 10 MB.';
  else if(!file.size) error = 'This file is empty. Please choose another file.';
  if(error) { $('upload-status').textContent = error; $('upload-status').classList.add('error'); $('file').value = ''; return; }
  selectedFile = file; $('selected-file').hidden = false; $('selected-name').textContent = file.name; $('selected-size').textContent = file.size < 1024*1024 ? (file.size/1024).toFixed(1)+' KB · Ready to upload' : (file.size/1024/1024).toFixed(1)+' MB · Ready to upload'; $('upload').disabled = false;
}
$('file').addEventListener('change',() => selectFile($('file').files[0])); $('change-file').addEventListener('click',() => $('file').click());
for(const event of ['dragenter','dragover']) $('dropzone').addEventListener(event,e => { e.preventDefault(); if(!uploading) $('dropzone').classList.add('dragging'); });
for(const event of ['dragleave','drop']) $('dropzone').addEventListener(event,e => { e.preventDefault(); $('dropzone').classList.remove('dragging'); });
$('dropzone').addEventListener('drop',e => { if(e.dataTransfer.files.length > 1) { $('upload-status').textContent = 'Please upload one document at a time.'; $('upload-status').classList.add('error'); return; } selectFile(e.dataTransfer.files[0]); });
$('upload').addEventListener('click',async () => {
  if(!selectedFile || uploading) return;
  uploading = true; $('upload-status').classList.remove('error'); $('upload-status').textContent = 'Uploading your document…';
  for(const id of ['upload','close-upload','cancel-upload','file','change-file']) $(id).disabled = true;
  try {
    const fd = new FormData(); fd.append('file',selectedFile);
    const data = await jsonResponse('/api/documents',{method:'POST',body:fd,signal:AbortSignal.timeout(60000)});
    $('upload-dialog').close(); selectedFile = null; $('file').value = ''; $('selected-file').hidden = true; $('upload-status').textContent = '';
    toast('Document uploaded. We’re extracting the details.');
    location.hash = 'document/'+encodeURIComponent(data.id); loadDocuments();
  } catch(e) { $('upload-status').textContent = 'Upload failed. '+e.message; $('upload-status').classList.add('error'); }
  finally { uploading = false; for(const id of ['close-upload','cancel-upload','file','change-file']) $(id).disabled = false; $('upload').disabled = !selectedFile; }
});
// Update queued documents in the library without interrupting searches or dialogs.
setInterval(() => { if(!document.hidden && !location.hash.startsWith('#document/') && documents.some(d => ['queued','processing'].includes(d.status))) loadDocuments(); },5000);
route();

function prescriptionMessage(role,text){
  const chat=$('prescription-chat');
  const bubble=document.createElement('div');
  bubble.className='bubble '+role;
  bubble.textContent=text;
  chat.append(bubble);
  chat.scrollTop=chat.scrollHeight;
  return bubble;
}
$('prescription-compose').addEventListener('submit', async event=>{
  event.preventDefault();
  const input=$('prescription-question'), send=$('prescription-send');
  if(send.disabled)return;
  const question=input.value.trim();
  if(!question)return;
  input.value='';
  send.disabled=true;
  prescriptionMessage('user',question);
  const reply=prescriptionMessage('assistant','Checking fictional records…');
  try{
    const {answer,sourceRecordIds}=await jsonResponse('/api/prescription-demo/chat',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question})
    });
    reply.textContent=answer+'\n\nSource records: '+(sourceRecordIds.join(', ')||'none');
  }catch(e){
    reply.textContent='Unable to answer: '+e.message;
  }finally{
    $('prescription-chat').scrollTop=$('prescription-chat').scrollHeight;
    send.disabled=false;
    input.focus();
  }
});
jsonResponse('/api/prescription-demo/status').then(({enabled})=>{
  if(enabled!==true)return;
  $('prescription-demo').hidden=false;
  $('prescription-question').disabled=false;
  $('prescription-send').disabled=false;
}).catch(()=>{});
