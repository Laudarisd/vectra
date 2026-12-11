import { Attachment, ModelInfo, ProviderRequest, TextProvider } from '../SharedUtilities/types';
import { fetchJson } from '../SharedUtilities/http';
/** The part of Anthropic's reply we read: a list of content blocks, some of them text. */
interface AnthropicMessageResponse { content?: Array<{ type?: string; text?: string }> }
/** The shape of Anthropic's "list models" reply. */
interface AnthropicModelsResponse { data?: Array<{ id: string; display_name?: string; created_at?: string }> }
/** Sends prompts to Anthropic's Claude models using an API key. */
export class AnthropicProvider implements TextProvider {
  /** Name Vectra uses to recognise this provider. */
  readonly id='anthropic' as const;
  /** Remembers the API key and the server address to send requests to. */
  constructor(private readonly apiKey:string, private readonly baseUrl:string){}
  /** Sends one prompt (plus any attachments) and returns the model's text answer. */
  async complete(request:ProviderRequest):Promise<string>{
    // Start the user message with the prompt text, then add each attachment after it.
    const content:Array<Record<string,unknown>>=[{type:'text',text:request.userPrompt}];
    for(const f of request.attachments??[]) append(content,f);
    // Post the request; quick replies get a smaller answer limit than normal ones.
    const data=await fetchJson<AnthropicMessageResponse>(`${this.baseUrl}/messages`,{method:'POST',headers:this.headers(),body:JSON.stringify({model:request.model,max_tokens:request.maxTokens??(request.reasoning==='minimal'?1024:8192),...quickReplyOptions(request),system:request.systemPrompt,messages:[{role:'user',content}]}),signal:request.signal});
    // Join the text blocks of the reply and fail clearly if there were none.
    const text=(data.content??[]).filter(p=>p.type==='text'&&p.text).map(p=>p.text).join('\n').trim(); if(!text)throw new Error('Anthropic returned no text output.'); return text;
  }
  /** Asks Anthropic which models this API key can use. */
  async listModels(signal?:AbortSignal):Promise<ModelInfo[]>{const d=await fetchJson<AnthropicModelsResponse>(`${this.baseUrl}/models`,{headers:this.headers(false),signal});return(d.data??[]).map(m=>({id:m.id,label:m.display_name,detail:m.created_at}));}
  /** Checks the key and address work by listing models, without generating a reply. */
  async testConnection(signal?:AbortSignal):Promise<string>{const m=await this.listModels(signal);return`Connected to Anthropic. ${m.length} model(s) available.`}
  /** Builds the HTTP headers Anthropic requires; `ct` adds the JSON content type for requests with a body. */
  private headers(ct=true):Record<string,string>{return{'x-api-key':this.apiKey,'anthropic-version':'2023-06-01',...(ct?{'Content-Type':'application/json'}:{})}}
}
/**
 * Haiku models think before answering unless told not to, which costs a quick
 * reply most of its speed. Other Claude models reject this setting, so it is
 * sent to Haiku only, and only for requests that asked for a minimal answer.
 */
function quickReplyOptions(request:ProviderRequest):Record<string,unknown>{
  return request.reasoning==='minimal'&&/haiku/i.test(request.model)?{thinking:{type:'disabled'}}:{};
}
/** Adds one attachment to the message in the form Anthropic expects: text, image, or PDF. */
function append(content:Array<Record<string,unknown>>,f:Attachment):void{
  if((f.kind==='text'||f.kind==='document')&&f.text)content.push({type:'text',text:`\n[Attachment: ${f.name}]\n${f.text}`});
  else if(f.kind==='image'&&f.base64)content.push({type:'image',source:{type:'base64',media_type:f.mime,data:f.base64}});
  else if(f.kind==='pdf'&&f.base64)content.push({type:'document',source:{type:'base64',media_type:'application/pdf',data:f.base64}});
  else if(f.text)content.push({type:'text',text:`\n[Attachment: ${f.name}]\n${f.text}`});
}
