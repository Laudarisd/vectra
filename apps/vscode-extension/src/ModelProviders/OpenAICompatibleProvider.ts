import { Attachment, ModelInfo, ProviderRequest, TextProvider } from '../SharedUtilities/types';
import { fetchJson, streamSse } from '../SharedUtilities/http';
import { AGENT_ENVELOPE_SCHEMA } from '../AgentManagement/protocol';
/** The part of a chat reply we read: the first choice's message text. */
interface ChatResponse{choices?:Array<{message?:{content?:string}}>}
/** The shape of the "list models" reply. */
interface ModelsResponse{data?:Array<{id:string;owned_by?:string}>}
/** Talks to any server that copies OpenAI's chat API, such as llama.cpp, LM Studio, or a private gateway. */
export class OpenAICompatibleProvider implements TextProvider{
  /** Name Vectra uses to recognise this provider. */
  readonly id='openaiCompatible' as const;
  /** Takes the server address, an optional key, whether to request the agent's JSON format, and timeouts. */
  constructor(private readonly baseUrl:string,private readonly apiKey?:string,private readonly structuredAgentJson=false,private readonly timeoutMs=3_600_000,private readonly allowInsecureTls=false){}
  /** Sends one prompt and returns the answer, retrying in a simpler form if the server rejects extras. */
  async complete(request:ProviderRequest):Promise<string>{
    // Start the user message with the prompt text, then add each attachment after it.
    const userContent:Array<Record<string,unknown>>=[{type:'text',text:request.userPrompt}];
    for(const f of request.attachments??[]) append(userContent,f);
    // True when the reply must follow the agent's JSON format rather than be free text.
    const wantsEnvelope=this.structuredAgentJson&&request.structured!==false;
    // llama.cpp has supported this schema-bearing json_object form across more
    // releases than the OpenAI-style json_schema wrapper. The latter changed
    // shape between server versions and can be silently accepted but ignored.
    const body:Record<string,unknown>={model:request.model,messages:[{role:'system',content:request.systemPrompt},{role:'user',content:userContent}],temperature:request.structured===false?0.6:0.2,...(this.structuredAgentJson?{cache_prompt:true}:{}),...(wantsEnvelope?{response_format:{type:'json_object',schema:AGENT_ENVELOPE_SCHEMA}}:{}),...briefReplyOptions(request)};
    // Free-form conversational replies stream token-by-token so a slow local
    // model shows visible progress instead of an unresponsive wait. The
    // schema-constrained tool-loop JSON stays non-streaming: partial JSON is
    // not useful to render and cannot be parsed until it is complete.
    const send=async(payload:Record<string,unknown>):Promise<string>=>{
      if(request.structured===false&&request.onDelta){
        const streamed=await streamSse(`${this.baseUrl}/chat/completions`,{method:'POST',headers:this.headers(true),body:JSON.stringify({...payload,stream:true}),signal:request.signal},{onDelta:request.onDelta,onThinking:request.onThinking,idleTimeoutMs:this.timeoutMs,signal:request.signal,allowInsecureTls:this.allowInsecureTls});
        if(!streamed.trim())throw new Error('The model server returned an empty reply. The answer was probably cut off or was only hidden reasoning; try again, or raise the model server context size.');
        return streamed.trim();
      }
      // Otherwise wait for the whole reply and take its text.
      const data=await fetchJson<ChatResponse>(`${this.baseUrl}/chat/completions`,{method:'POST',headers:this.headers(true),body:JSON.stringify(payload),signal:request.signal},this.timeoutMs,this.allowInsecureTls);
      const text=data.choices?.[0]?.message?.content?.trim();if(!text)throw new Error('The model server returned an empty reply. The answer was probably cut off or was only hidden reasoning; try again, or raise the model server context size.');return text;
    };
    // Try the full request first; the two fallbacks below each retry once with fewer options.
    try{
      return await send(body);
    }catch(error){
      // Some llama.cpp builds crash their grammar interpreter mid-string on
      // particular tokens (observed with a literal "|", e.g. a markdown table
      // in the free-form message field) and return 400 instead of degrading.
      // The schema is a decoding aid, not a correctness requirement — the
      // system prompt already spells out the JSON envelope shape, so retrying
      // once unconstrained keeps the turn alive instead of surfacing a crash.
      if(wantsEnvelope&&isGrammarInitError(error)){
        const{response_format:_dropped,...unconstrained}=body;
        return send(unconstrained);
      }
      // The thinking-suppression hints are an optimization, not a requirement.
      // A stricter gateway rejects unknown fields outright, so drop them and
      // answer normally instead of failing a greeting. A rejected request
      // fails before any token is streamed, so this cannot duplicate output.
      if(hasBriefReplyHints(body)&&isRejectedParameterError(error))return send(stripBriefReplyHints(body));
      throw error;
    }
  }
  /** Asks the server which models it offers. */
  async listModels(signal?:AbortSignal):Promise<ModelInfo[]>{const d=await fetchJson<ModelsResponse>(`${this.baseUrl}/models`,{headers:this.headers(false),signal},this.timeoutMs,this.allowInsecureTls);return(d.data??[]).map(m=>({id:m.id,detail:m.owned_by}))}
  /** Checks the server is reachable by listing its models. */
  async testConnection(signal?:AbortSignal):Promise<string>{const m=await this.listModels(signal);return`Connected to OpenAI-compatible endpoint. ${m.length} model(s) available.`}
  /** Builds the HTTP headers: a JSON content type when `ct` is true, and the key if one was given. */
  private headers(ct:boolean):Record<string,string>{return{...(ct?{'Content-Type':'application/json'}:{}),...(this.apiKey?{Authorization:`Bearer ${this.apiKey}`}:{})}}
}
/**
 * A greeting must not cost a full reasoning pass. Routed as an ordinary
 * completion, a thinking-capable local model (Qwen3, gpt-oss, DeepSeek-R1)
 * spends a long hidden deliberation on "hello" and then answers at essay
 * length. `chat_template_kwargs` reaches the chat template because Vectra
 * starts llama.cpp with --jinja whenever the build supports it; the token cap
 * is the fallback for servers whose template has no thinking switch at all.
 */
const BRIEF_REPLY_MAX_TOKENS=512;
/** Extra request fields that keep a quick reply short and switch off the model's thinking. */
function briefReplyOptions(request:ProviderRequest):Record<string,unknown>{
  if(request.reasoning!=='minimal')return{};
  return{max_tokens:request.maxTokens??BRIEF_REPLY_MAX_TOKENS,reasoning_effort:'low',chat_template_kwargs:{enable_thinking:false,thinking:false,reasoning_effort:'low'}};
}
/** True when the request carries the optional "do not think" fields. */
function hasBriefReplyHints(body:Record<string,unknown>):boolean{
  return 'chat_template_kwargs' in body||'reasoning_effort' in body;
}
/** Returns a copy of the request without the "do not think" fields, for servers that reject them. */
function stripBriefReplyHints(body:Record<string,unknown>):Record<string,unknown>{
  const{chat_template_kwargs:_kwargs,reasoning_effort:_effort,...rest}=body;
  return rest;
}
/** True when the server answered with "bad request" (HTTP 400 or 422). */
function isRejectedParameterError(error:unknown):boolean{
  return /HTTP (?:400|422)/.test(error instanceof Error?error.message:String(error));
}
/** True when llama.cpp failed while setting up the rules that force JSON-shaped output. */
function isGrammarInitError(error:unknown):boolean{
  const message=error instanceof Error?error.message:String(error);
  return /HTTP 400/.test(message)&&/grammar|initialize samplers/i.test(message);
}
/** Adds one attachment to the message: documents as extracted text, images as inline data. */
function append(content:Array<Record<string,unknown>>,f:Attachment):void{
  if((f.kind==='text'||f.kind==='pdf'||f.kind==='document')&&f.text)content.push({type:'text',text:`\n[Attachment: ${f.name}]\n${f.text}`});
  if(f.kind==='image'&&f.base64)content.push({type:'image_url',image_url:{url:`data:${f.mime};base64,${f.base64}`}});
}
