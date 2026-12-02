// No Agent profile or API key is loaded. The installed Pi SDK serializes a
// text-only request. The transport checks the proposed body before any POST.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export async function runReviewed(plan, complete, transport) {
  const target = new URL(plan.destination);
  if (plan.adapter !== 'pi' || target.protocol !== 'http:' || target.hostname !== '127.0.0.1' ||
      target.username || target.password || target.hash ||
      target.pathname + target.search !== '/v1/chat/completions?autoload=false') throw Error('receiver');
  const body = JSON.parse(plan.payload);
  const message = body.messages?.[0];
  if (typeof message?.content !== 'string' || !message.content.trim() || !isDeepStrictEqual(body, {
    model:plan.model, messages:[{role:'user',content:message.content}], stream:true, max_tokens:1024,
    tools:[], store:false, cache_prompt:false
  })) throw Error('invalid reviewed payload');
  const model = { id:plan.model, name:plan.model, api:'openai-completions', provider:'companion-loopback',
    baseUrl:target.origin+'/v1', reasoning:false, input:['text'], contextWindow:8192, maxTokens:1024,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0} };
  let seen=false, checked=false, violation=false;
  const guarded = async (input, init) => {
    const req = new Request(input,init);
    // The SDK can omit the autoload flag. Only send to the approved URL, with the flag.
    if (seen || req.method!=='POST' || req.url !== target.origin+target.pathname ||
        !isDeepStrictEqual(JSON.parse(await req.text()),body)) {
      violation=true;
      throw Error('unapproved request');
    }
    seen=true;
    const response=await transport(target.href,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
      headers:{'content-type':'application/json',accept:'text/event-stream'},body:plan.payload});
    if (!response.ok || response.redirected || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw Error('result');
    const chunks=[]; let size=0;
    for await (const part of response.body) {
      size+=part.byteLength;
      if (size>262144) throw Error('response size');
      chunks.push(Buffer.from(part));
    }
    const raw=Buffer.concat(chunks);
    let stopped=false, done=false;
    for(const line of raw.toString('utf8').split(/\r?\n/)){
      if(!line.startsWith('data:'))continue;
      const data=line.slice(5).trim();
      if(done)throw Error('extra event');
      if(data==='[DONE]'){done=true;continue;}
      const row=JSON.parse(data);
      if(row.model!==plan.model || !Array.isArray(row.choices) || row.choices.length>1)throw Error('response model');
      for(const c of row.choices){
        if(stopped || c.index!==0 || c.delta?.tool_calls || c.delta?.function_call || (c.finish_reason && c.finish_reason!=='stop'))throw Error('unexpected output');
        if(c.finish_reason==='stop')stopped=true;
      }
    }
    if(!stopped || !done)throw Error('incomplete');
    checked=true;
    return new Response(raw,{status:200,headers:{'content-type':'text/event-stream'}});
  };
  const reply=await complete(model,{messages:[{role:'user',content:body.messages[0].content,timestamp:0}]},
    {apiKey:'local-placeholder',onPayload:()=>body,fetch:guarded,maxRetries:0,timeoutMs:90000});
  if(violation || !checked || reply.stopReason!=='stop' || !reply.content?.length || reply.content.some(p=>p.type!=='text'))throw Error('result');
  const text=reply.content.map(p=>p.text).join('');
  if(!text.trim()||Buffer.byteLength(text)>65536)throw Error('empty or oversized');
  return text;
}

if (process.argv[1] && import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href) {
  const timer=setTimeout(()=>process.exit(1),100000);
  try {
    const chunks=[]; let length=0;
    for await(const part of process.stdin){length+=part.length;if(length>262144)throw Error('input');chunks.push(part);}
    const nativeFetch=globalThis.fetch;
    globalThis.fetch=()=>{throw Error('unapproved fetch')};
    const {stream}=await import(pathToFileURL(process.argv[2]).href);
    const complete=(model,context,options)=>stream(model,context,options).result();
    process.stdout.write(await runReviewed(JSON.parse(Buffer.concat(chunks)),complete,nativeFetch));
  }catch{process.exitCode=1;}finally{clearTimeout(timer);}
}
