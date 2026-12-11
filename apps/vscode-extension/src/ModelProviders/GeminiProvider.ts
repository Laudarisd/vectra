import { Attachment, ModelInfo, ProviderRequest, TextProvider } from '../SharedUtilities/types';
import { fetchJson } from '../SharedUtilities/http';
/** The part of Gemini's reply we read: answer candidates, each made of text parts. */
interface GeminiResponse { candidates?:Array<{content?:{parts?:Array<{text?:string}>}}>; output_text?:string }
/** The shape of Gemini's "list models" reply. */
interface GeminiModelsResponse { models?:Array<{name:string;displayName?:string;description?:string;supportedGenerationMethods?:string[]}> }
/** Sends prompts to Google's Gemini models using an API key. */
export class GeminiProvider implements TextProvider{
  /** Name Vectra uses to recognise this provider. */
  readonly id='gemini' as const;
  /** Remembers the API key and the server address to send requests to. */
  constructor(private readonly apiKey:string,private readonly baseUrl:string){}
  /** Sends one prompt (plus any attachments) and returns the model's text answer. */
  async complete(request:ProviderRequest):Promise<string>{
    // Start the message with the prompt text, then add each attachment after it.
    const parts:Array<Record<string,unknown>>=[{text:request.userPrompt}]; for(const f of request.attachments??[])append(parts,f);
    // Drop a trailing slash so the address joins cleanly with the path below.
    const root=this.baseUrl.replace(/\/$/,'');
    // Post the request; quick replies are kept short and are told not to spend time thinking.
    const data=await fetchJson<GeminiResponse>(`${root}/models/${encodeURIComponent(request.model)}:generateContent`,{method:'POST',headers:{'x-goog-api-key':this.apiKey,'Content-Type':'application/json'},body:JSON.stringify({system_instruction:{parts:[{text:request.systemPrompt}]},contents:[{role:'user',parts}],...(request.reasoning==='minimal'?{generationConfig:{maxOutputTokens:1024,thinkingConfig:{thinkingBudget:0}}}:{})}),signal:request.signal});
    // Use the ready-made text if present, otherwise join the text parts; fail clearly if empty.
    const text=data.output_text?.trim()||(data.candidates??[]).flatMap(c=>c.content?.parts??[]).map(p=>p.text??'').join('\n').trim(); if(!text)throw new Error('Gemini returned no text output.');return text;
  }
  /** Lists usable models; if a `/v1` address fails, tries the same address with `/v1beta`. */
  async listModels(signal?:AbortSignal):Promise<ModelInfo[]>{try{return await this.listAt(`${this.baseUrl}/models`,signal)}catch(e){if(!this.baseUrl.endsWith('/v1'))throw e;return this.listAt(`${this.baseUrl.replace(/\/v1$/,'/v1beta')}/models`,signal)}}
  /** Checks the key and address work by listing models, without generating a reply. */
  async testConnection(signal?:AbortSignal):Promise<string>{const m=await this.listModels(signal);return`Connected to Gemini. ${m.length} model(s) available.`}
  /** Fetches the model list from one address, keeping only models that can generate content. */
  private async listAt(url:string,signal?:AbortSignal):Promise<ModelInfo[]>{const d=await fetchJson<GeminiModelsResponse>(url,{headers:{'x-goog-api-key':this.apiKey},signal});return(d.models??[]).filter(m=>!m.supportedGenerationMethods||m.supportedGenerationMethods.some(x=>x.toLowerCase().includes('generate'))).map(m=>({id:m.name.replace(/^models\//,''),label:m.displayName,detail:m.description}))}
}
/** Adds one attachment to the message: text as text, images and PDFs as inline file data. */
function append(parts:Array<Record<string,unknown>>,f:Attachment):void{if((f.kind==='text'||f.kind==='document')&&f.text)parts.push({text:`\n[Attachment: ${f.name}]\n${f.text}`});else if((f.kind==='image'||f.kind==='pdf')&&f.base64)parts.push({inline_data:{mime_type:f.mime,data:f.base64}});else if(f.text)parts.push({text:`\n[Attachment: ${f.name}]\n${f.text}`});}
