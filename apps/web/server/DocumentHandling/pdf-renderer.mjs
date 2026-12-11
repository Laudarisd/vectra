import { createCanvas } from '@napi-rs/canvas';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { MAX_VISION_IMAGE_EDGE, MAX_VISION_IMAGE_PIXELS } from './config.mjs';

// ---------------------------------------------------------------------------
// PDF inspection and selective rendering
// ---------------------------------------------------------------------------

/** Inspect every allowed page, but render only pages whose text cannot be read natively. */
export async function renderPdfForVision(bytes,{dpi=200,maxPages=60,renderImages=true}={}){
  const task=getDocument({data:new Uint8Array(bytes),disableWorker:true,useSystemFonts:true,verbosity:0});
  const document=await task.promise;
  try{
    const metadata=await readMetadata(document);
    const pageLimit=Math.min(document.numPages,Math.max(1,maxPages));
    const selectedPages=selectPdfPages(document.numPages,pageLimit);
    const pages=[];
    const pageAnalysis=[];
    const nativePages=[];

    // Sequential page inspection keeps memory stable for long or drawing-heavy PDFs.
    for(const pageNumber of selectedPages){
      const page=await document.getPage(pageNumber);
      const analysis=await inspectPage(page,pageNumber);
      pageAnalysis.push(analysis);
      if(analysis.nativeText)nativePages.push(`[PAGE ${pageNumber}]\n${analysis.nativeText}`);

      // Native text is cheaper and more exact; vision is reserved for raster or outlined text.
      if(analysis.needsVlm&&renderImages){
        pages.push(await renderPage(page,analysis,dpi));
      }
      page.cleanup();
    }
    return{
      metadata,
      totalPages:document.numPages,
      processedPages:pageLimit,
      selectedPages,
      visualPages:pageAnalysis.filter(page=>page.needsVlm).length,
      truncated:pageLimit<document.numPages,
      nativeText:nativePages.join('\n\n'),
      pageAnalysis,
      pages
    };
  }finally{await task.destroy()}
}

/**
 * Cover the beginning, middle, and end of oversized PDFs instead of silently
 * inspecting only the first pages. The returned numbers stay sorted and are
 * deterministic, which keeps OCR caches and tests stable.
 */
export function selectPdfPages(totalPages,maxPages){
  const total=Math.max(0,Math.floor(Number(totalPages)||0));
  const limit=Math.max(0,Math.min(total,Math.floor(Number(maxPages)||0)));
  if(!limit)return[];
  if(limit>=total)return Array.from({length:total},(_,index)=>index+1);
  if(limit===1)return[1];
  const selected=new Set([1,total]);
  for(let index=1;selected.size<limit;index++){
    selected.add(1+Math.round(index*(total-1)/(limit-1)));
  }
  return[...selected].sort((left,right)=>left-right).slice(0,limit);
}

/** Render one specific page (1-based) on demand, regardless of its native-text classification.
 * Used by the show_image tool so any PDF page can appear in the split viewer. */
export async function renderPdfPageImage(bytes,{pageNumber=1,dpi=200}={}){
  const task=getDocument({data:new Uint8Array(bytes),disableWorker:true,useSystemFonts:true,verbosity:0});
  const document=await task.promise;
  try{
    if(pageNumber<1||pageNumber>document.numPages)throw new Error(`Page ${pageNumber} is out of range; this PDF has ${document.numPages} page(s).`);
    const page=await document.getPage(pageNumber);
    try{
      const analysis=await inspectPage(page,pageNumber);
      return await renderPage(page,analysis,dpi);
    }finally{page.cleanup()}
  }finally{await task.destroy()}
}

// Determine whether a page contains usable PDF text, raster scans, or vector outlines.
async function inspectPage(page,pageNumber){
  const [textContent,operatorList]=await Promise.all([page.getTextContent(),page.getOperatorList()]);
  const nativeText=textContent.items.map(item=>typeof item.str==='string'?item.str:'').join(' ').replace(/[ \t]+/g,' ').trim();
  const nativeCharacters=(nativeText.match(/[\p{L}\p{N}]/gu)||[]).length;
  let rasterImages=0;
  let vectorOperations=0;
  for(const operation of operatorList.fnArray){
    if(RASTER_OPERATIONS.has(operation))rasterImages++;
    if(VECTOR_OPERATIONS.has(operation))vectorOperations++;
  }

  // A small text overlay on top of a scan is not enough to skip visual OCR.
  const usableNative=nativeCharacters>=24;
  const sparseOverlay=rasterImages>0&&nativeCharacters<120;
  const needsVlm=!usableNative||sparseOverlay;
  const classification=usableNative
    ? (rasterImages>0?(sparseOverlay?'mixed-needs-vision':'mixed-native'):'native-vector')
    : (rasterImages>0?'scanned-raster':vectorOperations>0?'vector-outlines':'unknown');
  return{pageNumber,classification,nativeCharacters,rasterImages,vectorOperations,needsVlm,nativeText};
}

// Render one complete page and cap both edge length and pixel area for predictable VLM cost.
async function renderPage(page,analysis,dpi){
  const base=page.getViewport({scale:dpi/72});
  const edgeScale=Math.min(1,MAX_VISION_IMAGE_EDGE/Math.max(base.width,base.height));
  const pixelScale=Math.min(1,Math.sqrt(MAX_VISION_IMAGE_PIXELS/(base.width*base.height)));
  const viewport=page.getViewport({scale:(dpi/72)*Math.min(edgeScale,pixelScale)});
  const width=Math.max(1,Math.ceil(viewport.width));
  const height=Math.max(1,Math.ceil(viewport.height));
  const canvas=createCanvas(width,height);
  const context=canvas.getContext('2d');
  context.fillStyle='#fff';
  context.fillRect(0,0,width,height);
  await page.render({canvasContext:context,viewport}).promise;
  const image=canvas.toBuffer('image/png');
  return{
    pageNumber:analysis.pageNumber,
    pageClassification:analysis.classification,
    width,
    height,
    widthPoints:page.view[2]-page.view[0],
    heightPoints:page.view[3]-page.view[1],
    mime:'image/png',
    size:image.length,
    base64:image.toString('base64')
  };
}

// ---------------------------------------------------------------------------
// Classification constants and metadata
// ---------------------------------------------------------------------------

// PDF drawing commands that paint a picture; many of these suggest a scanned page.
const RASTER_OPERATIONS=new Set([
  OPS.paintImageXObject,
  OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject,
  OPS.paintSolidColorImageMask
]);

// PDF drawing commands that draw lines and shapes; text converted to outlines shows up as these.
const VECTOR_OPERATIONS=new Set([
  OPS.constructPath,
  OPS.stroke,
  OPS.fill,
  OPS.eoFill,
  OPS.fillStroke,
  OPS.eoFillStroke,
  OPS.shadingFill
]);

// Reads the PDF's title, author, dates and similar details; returns an empty object if unavailable.
async function readMetadata(document){
  try{
    const result=await document.getMetadata();
    const info=result?.info||{};
    return Object.fromEntries(['Title','Author','Subject','Keywords','Creator','Producer','CreationDate','ModDate'].flatMap(key=>info[key]!==undefined&&info[key]!==''?[[key,String(info[key])]]:[]));
  }catch{return{}}
}
