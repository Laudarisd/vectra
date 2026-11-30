// Beginner guide: Checks that p ro vi de rs.t es t behavior stays correct as the project changes.
const test=require('node:test');const assert=require('node:assert/strict');const http=require('node:http');
const{OpenAIProvider}=require('../build/providers/OpenAIProvider.js');const{AnthropicProvider}=require('../build/providers/AnthropicProvider.js');const{GeminiProvider}=require('../build/providers/GeminiProvider.js');const{OllamaProvider}=require('../build/providers/OllamaProvider.js');const{OpenAICompatibleProvider}=require('../build/providers/OpenAICompatibleProvider.js');
const{LlamaCppProvider}=require('../build/providers/LlamaCppProvider.js');
const{ChatGPTProvider,preferredChatGPTModel}=require('../build/providers/ChatGPTProvider.js');
async function withServer(handler,run){const server=http.createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;const payload=body?JSON.parse(body):undefined;const result=await handler(req,payload);res.statusCode=result.status||200;res.setHeader('content-type','application/json');res.end(JSON.stringify(result.body))});await new Promise(r=>server.listen(0,'127.0.0.1',r));const{port}=server.address();try{await run(`http://127.0.0.1:${port}`)}finally{await new Promise(r=>server.close(r))}}
const request={systemPrompt:'system',userPrompt:'user',model:'model-x',attachments:[{id:'1',name:'a.txt',mime:'text/plain',size:3,kind:'text',text:'abc'}]};
test('ChatGPT provider uses plan OAuth, required Responses privacy flags, streaming, and account models',async()=>{
  const original=global.fetch;const calls=[];
  global.fetch=async(url,init={})=>{calls.push({url:String(url),init});if(String(url).endsWith('/models'))return new Response(JSON.stringify({models:[{slug:'gpt-plan',display_name:'GPT Plan',visibility:'list'},{slug:'hidden',visibility:'hidden'}]}),{status:200,headers:{'content-type':'application/json'}});const body=JSON.parse(init.body);assert.equal(body.store,false);assert.equal(body.stream,true);assert.equal(body.model,'model-x');assert.equal(init.headers.Authorization,'Bearer plan-token');const payload=['data: '+JSON.stringify({type:'response.output_text.delta',delta:'chat'}),'data: '+JSON.stringify({type:'response.output_text.delta',delta:'gpt'}),'data: [DONE]'].join('\n\n');return new Response(payload,{status:200,headers:{'content-type':'text/event-stream'}})};
  try{const deltas=[];const provider=new ChatGPTProvider({accessToken:async()=>'plan-token'});assert.equal(await provider.complete({...request,onDelta:(value)=>deltas.push(value)}),'chatgpt');assert.deepEqual(deltas,['chat','gpt']);assert.deepEqual(await provider.listModels(),[{id:'gpt-plan',label:'GPT Plan'}]);assert.equal(calls.length,2)}finally{global.fetch=original}
});
test('ChatGPT automatically prefers an efficient account model',()=>{
  const models=[{id:'gpt-6-astra'},{id:'gpt-6.1-sol'},{id:'gpt-6-luna'}];
  assert.equal(preferredChatGPTModel(models).id,'gpt-6-luna');
  assert.equal(preferredChatGPTModel([{id:'account-default'}]).id,'account-default');
  assert.equal(preferredChatGPTModel([]),undefined);
});
test('ChatGPT stream accepts CRLF, split chunks, and multiline SSE data',async()=>{
  const original=global.fetch;
  const encoder=new TextEncoder();
  const pieces=['data: {"type":\r\n','data: "response.output_text.delta", "delta":"safe"}\r\n\r\n','data: {"type":"response.completed"}\r\n\r\n'];
  global.fetch=async()=>new Response(new ReadableStream({start(controller){for(const piece of pieces)controller.enqueue(encoder.encode(piece));controller.close()}}),{status:200,headers:{'content-type':'text/event-stream'}});
  try{const provider=new ChatGPTProvider({accessToken:async()=>'plan-token'});assert.equal(await provider.complete(request),'safe')}finally{global.fetch=original}
});
test('ChatGPT stream rejects partial output when completion never arrives',async()=>{
  const original=global.fetch;
  global.fetch=async()=>new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n',{status:200,headers:{'content-type':'text/event-stream'}});
  try{const provider=new ChatGPTProvider({accessToken:async()=>'plan-token'});await assert.rejects(()=>provider.complete(request),/ended before the response completed/)}finally{global.fetch=original}
});
test('OpenAI provider sends Responses multimodal content and parses models',async()=>{await withServer((req,body)=>{if(req.url==='/v1/responses'){assert.equal(req.headers.authorization,'Bearer secret');assert.equal(body.model,'model-x');assert.equal(body.input[0].content[0].type,'input_text');assert.equal(body.input[0].content[1].type,'input_text');return{body:{output:[{content:[{type:'output_text',text:'openai-ok'}]}]}}}if(req.url==='/v1/models')return{body:{data:[{id:'gpt-test',owned_by:'openai'}]}};return{status:404,body:{}}},async(base)=>{const p=new OpenAIProvider('secret',`${base}/v1`);assert.equal(await p.complete(request),'openai-ok');assert.equal((await p.listModels())[0].id,'gpt-test')})});
test('Anthropic provider sends content blocks',async()=>{await withServer((req,body)=>{assert.equal(req.headers['x-api-key'],'secret');if(req.url==='/v1/messages'){assert.equal(body.messages[0].content[0].type,'text');return{body:{content:[{type:'text',text:'anthropic-ok'}]}}}if(req.url==='/v1/models')return{body:{data:[{id:'claude-test',display_name:'Claude Test'}]}};return{status:404,body:{}}},async(base)=>{const p=new AnthropicProvider('secret',`${base}/v1`);assert.equal(await p.complete(request),'anthropic-ok');assert.equal((await p.listModels())[0].id,'claude-test')})});
test('Gemini provider uses generateContent and lists models',async()=>{await withServer((req,body)=>{assert.equal(req.headers['x-goog-api-key'],'secret');if(req.url==='/v1/models/model-x:generateContent'){assert.equal(body.contents[0].parts[0].text,'user');return{body:{candidates:[{content:{parts:[{text:'gemini-ok'}]}}]}}}if(req.url==='/v1/models')return{body:{models:[{name:'models/gemini-test',displayName:'Gemini Test'}]}};return{status:404,body:{}}},async(base)=>{const p=new GeminiProvider('secret',`${base}/v1`);assert.equal(await p.complete(request),'gemini-ok');assert.equal((await p.listModels())[0].id,'gemini-test')})});
test('Ollama provider parses local chat and tags',async()=>{await withServer((req,body)=>{if(req.url==='/api/chat'){assert.equal(body.stream,false);return{body:{message:{content:'ollama-ok'}}}}if(req.url==='/api/tags')return{body:{models:[{name:'qwen-test',size:1024}]}};return{status:404,body:{}}},async(base)=>{const p=new OllamaProvider(base);assert.equal(await p.complete({systemPrompt:'system',userPrompt:'user',model:'model-x'}),'ollama-ok');assert.equal((await p.listModels())[0].id,'qwen-test')})});
test('OpenAI-compatible provider sends content array',async()=>{await withServer((req,body)=>{if(req.url==='/v1/chat/completions'){assert.equal(body.model,'model-x');assert.equal(body.messages[1].content[0].type,'text');return{body:{choices:[{message:{content:'compatible-ok'}}]}}}if(req.url==='/v1/models')return{body:{data:[{id:'local-model'}]}};return{status:404,body:{}}},async(base)=>{const p=new OpenAICompatibleProvider(`${base}/v1`);assert.equal(await p.complete(request),'compatible-ok');assert.equal((await p.listModels())[0].id,'local-model')})});

test('llama.cpp compatible mode requests schema-constrained JSON', async () => {
  await withServer((req, body) => {
    if (req.url === '/v1/chat/completions') {
      assert.equal(body.response_format.type, 'json_object');
      assert.ok(body.response_format.schema.properties.actions);
      assert.equal(body.cache_prompt, true);
      return { body: { choices: [{ message: { content: '{"message":"ok","actions":[],"done":true}' } }] } };
    }
    return { body: { data: [] } };
  }, async (base) => {
    const provider = new OpenAICompatibleProvider(`${base}/v1`, undefined, true);
    assert.match(await provider.complete({ systemPrompt: 's', userPrompt: 'u', model: 'm' }), /"done":true/);
  });
});

test('llama.cpp provider sends native functions and parses tool calls', async () => {
  await withServer((req, body) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.cache_prompt, true);
    assert.equal(body.tools[0].function.name, 'create_directory');
    return { body: { choices: [{ message: { content: 'Creating it', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'create_directory', arguments: '{"path":"education"}' } }] } }] } };
  }, async (base) => {
    const provider = new LlamaCppProvider(`${base}/v1`);
    const result = await provider.completeWithTools({
      model: 'local',
      messages: [{ role: 'user', content: 'Create education' }],
      tools: [{ name: 'create_directory', description: 'Create a folder', parameters: { type: 'object' } }]
    });
    assert.deepEqual(result.toolCalls[0], { id: 'call-1', name: 'create_directory', args: { path: 'education' } });
  });
});

test('a conversational turn asks local providers to skip extended thinking', async () => {
  await withServer((req, body) => {
    if (req.url === '/v1/chat/completions') {
      assert.equal(body.chat_template_kwargs.enable_thinking, false);
      assert.equal(body.reasoning_effort, 'low');
      assert.ok(body.max_tokens > 0 && body.max_tokens <= 1024);
      return { body: { choices: [{ message: { content: 'hi there' } }] } };
    }
    return { body: { data: [] } };
  }, async (base) => {
    const provider = new OpenAICompatibleProvider(`${base}/v1`, undefined, true);
    assert.equal(
      await provider.complete({ systemPrompt: 's', userPrompt: 'hello', model: 'm', structured: false, reasoning: 'minimal' }),
      'hi there'
    );
  });
});

test('a working turn keeps full reasoning and no output cap', async () => {
  await withServer((req, body) => {
    if (req.url === '/v1/chat/completions') {
      assert.equal(body.chat_template_kwargs, undefined);
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.max_tokens, undefined);
      return { body: { choices: [{ message: { content: '{"message":"ok","actions":[],"done":true}' } }] } };
    }
    return { body: { data: [] } };
  }, async (base) => {
    const provider = new OpenAICompatibleProvider(`${base}/v1`, undefined, true);
    assert.match(await provider.complete({ systemPrompt: 's', userPrompt: 'u', model: 'm' }), /"done":true/);
  });
});

// A gateway that rejects unknown fields must still answer a greeting: the
// thinking hints are an optimization, never a hard requirement.
test('thinking-suppression hints are dropped when the endpoint rejects them', async () => {
  let attempts = 0;
  await withServer((req, body) => {
    if (req.url !== '/v1/chat/completions') return { body: { data: [] } };
    attempts++;
    if (body.chat_template_kwargs) return { status: 400, body: { error: 'unknown field chat_template_kwargs' } };
    return { body: { choices: [{ message: { content: 'hi there' } }] } };
  }, async (base) => {
    const provider = new OpenAICompatibleProvider(`${base}/v1`, undefined, true);
    assert.equal(
      await provider.complete({ systemPrompt: 's', userPrompt: 'hello', model: 'm', structured: false, reasoning: 'minimal' }),
      'hi there'
    );
    assert.equal(attempts, 2);
  });
});

test('Ollama turns its own thinking switch off for small talk', async () => {
  await withServer((req, body) => {
    if (req.url === '/api/chat') {
      assert.equal(body.think, false);
      assert.ok(body.options.num_predict > 0);
      return { body: { message: { content: 'ollama-ok' } } };
    }
    return { status: 404, body: {} };
  }, async (base) => {
    const provider = new OllamaProvider(base);
    assert.equal(
      await provider.complete({ systemPrompt: 's', userPrompt: 'hello', model: 'm', structured: false, reasoning: 'minimal' }),
      'ollama-ok'
    );
  });
});
