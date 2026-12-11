import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDocx, buildPdf, extractDocxText, extractPdfText, artifactForRequest } from '../server/DocumentHandling/documents.mjs';
import { renderPdfForVision, selectPdfPages } from '../server/DocumentHandling/pdf-renderer.mjs';

test('web document codec round-trips DOCX text', () => {
  const bytes=buildDocx('Hello Vectra DOCX\nSecond line','Demo');
  assert.equal(bytes.subarray(0,2).toString('hex'),'504b');
  assert.match(extractDocxText(bytes),/Hello Vectra DOCX/);
});

test('web document codec extracts generated PDF text', async () => {
  const bytes=buildPdf('Hello Vectra PDF\nSecond line','Demo');
  assert.match(bytes.subarray(0,8).toString('latin1'),/^%PDF-/);
  assert.match(await extractPdfText(bytes),/Hello Vectra PDF/);
});

test('large PDF visual sampling covers beginning, middle, and end', () => {
  assert.deepEqual(selectPdfPages(100,6),[1,21,41,60,80,100]);
});

test('portable PDF inspector skips vision rendering when native text is usable', async () => {
  const bytes=buildPdf('Table A\tTable B\nValue 1\tValue 2','Vision');
  const rendered=await renderPdfForVision(bytes,{dpi:96,maxPages:2});
  assert.equal(rendered.totalPages,1);
  assert.equal(rendered.processedPages,1);
  assert.equal(rendered.visualPages,0);
  assert.equal(rendered.pages.length,0);
  assert.equal(rendered.pageAnalysis[0].classification,'native-vector');
  assert.equal(rendered.pageAnalysis[0].needsVlm,false);
  assert.match(rendered.nativeText,/Table A/);
});

test('web can create downloadable requested documents', () => {
  const artifacts=artifactForRequest('Create report.docx and a PDF','Generated report body');
  assert.equal(artifacts.length,2);
  assert.ok(artifacts.every(a=>a.base64.length>20));
  assert.ok(artifacts.every(a=>a.previewText==='Generated report body'));
});


test('web can generate a requested code file artifact', () => {
  const artifacts=artifactForRequest('Create hello.py','```python\nprint(\"hello\")\n```');
  assert.equal(artifacts.length,1);
  assert.equal(artifacts[0].name,'hello.py');
  assert.equal(Buffer.from(artifacts[0].base64,'base64').toString('utf8'),'print(\"hello\")');
  assert.equal(artifacts[0].previewText,'print(\"hello\")');
});

import { attachmentContextForPrompt } from '../server/DocumentHandling/evidence.mjs';
import { prepareVisualOcrEvidence } from '../server/DocumentHandling/ocr-orchestrator.mjs';

test('whole-image OCR preserves literal text and source order',async()=>{
  const calls=[];
  const attachments=[
    {name:'drawing.pdf · page 1',kind:'image',mime:'image/png',base64:'cGFnZTE=',pageNumber:1,pageClassification:'scanned-raster',ocrRequired:true},
    {name:'drawing.pdf · page 2',kind:'image',mime:'image/png',base64:'cGFnZTI=',pageNumber:2,pageClassification:'vector-outlines',ocrRequired:true}
  ];
  const prepared=await prepareVisualOcrEvidence({
    attachments,
    cacheNamespace:`test-${Date.now()}`,
    readImage:async({attachment,instruction})=>{calls.push({attachment,instruction});return attachment.pageNumber===1?'  PART NO.    QTY\n\n  A-001       02\n':'SECOND PAGE';}
  });
  assert.equal(calls.length,2);
  assert.match(calls[0].instruction,/complete document image/i);
  assert.doesNotMatch(calls[0].instruction,/likely part/i);
  assert.match(calls[0].instruction,/Do not summarize/);
  const evidence=prepared.attachments.find(file=>/visual OCR$/.test(file.name));
  assert.ok(evidence);
  assert.ok(evidence.text.indexOf('page 1')<evidence.text.indexOf('page 2'));
  assert.match(evidence.text,/  PART NO\.    QTY\n\n  A-001       02/);
  assert.ok(prepared.attachments.filter(file=>file.kind==='image').every(file=>file.base64===''&&!file.ocrRequired));
});

test('image metadata does not steal the parsed-document text budget',()=>{
  const nativeText=`NATIVE_START\n${'native exact row\n'.repeat(400)}NATIVE_END`;
  const ocrText=`[VISUAL SOURCE: drawing.pdf · page 1]\nOCR_START\n${'ocr exact row\n'.repeat(400)}OCR_END`;
  const images=Array.from({length:20},(_,index)=>({name:`drawing.pdf · page ${index+1}`,kind:'image',mime:'image/png',text:'Page dimensions only',base64:''}));
  const attachments=[
    {name:'drawing.pdf',kind:'pdf',mime:'application/pdf',text:nativeText},
    ...images,
    {name:'drawing.pdf · visual OCR',kind:'document',mime:'text/plain',text:ocrText}
  ];
  const selected=attachmentContextForPrompt('',attachments,12000,2);
  const native=selected.find(file=>file.name==='drawing.pdf');
  const ocr=selected.find(file=>/visual OCR$/.test(file.name));
  assert.ok(native.text.length>4000);
  assert.ok(ocr.text.length>4000);
  assert.match(native.text,/NATIVE_START/);
  assert.match(ocr.text,/OCR_START/);
});
