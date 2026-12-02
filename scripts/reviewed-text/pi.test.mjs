import test from 'node:test';
import assert from 'node:assert/strict';
import {runReviewed} from './pi.mjs';

const endpoint = 'http://127.0.0.1:12345/v1/chat/completions';
const body = {model:'fixture',messages:[{role:'user',content:'fixture input'}],stream:true,
  max_tokens:1024,tools:[],store:false,cache_prompt:false};
const plan = {adapter:'pi',model:'fixture',destination:endpoint+'?autoload=false',payload:JSON.stringify(body)};
function complete(url = endpoint, proposed = body, repeat = false) {
  return async (_model, _ctx, options) => {
    const post = () => options.fetch(url,{method:'POST',body:JSON.stringify(proposed),headers:{authorization:'synthetic'}});
    await post();
    if (repeat) await post().catch(()=>{});
    return {stopReason:'stop',content:[{type:'text',text:'fixture output'}]};
  };
}
function response(model = 'fixture', reason = 'stop', done = true) {
  const data = JSON.stringify({model,choices:[{index:0,delta:{},finish_reason:reason}]});
  return new Response('data: '+data+'\n\n'+(done?'data: [DONE]\n\n':''),{headers:{'content-type':'text/event-stream'}});
}
test('one literal receiver gets the exact approved bytes and no credentials',async()=>{
  let posts = 0;
  const text = await runReviewed(plan,complete(),async(url,init)=>{
    posts++;
    assert.equal(url,plan.destination);
    assert.equal(init.body,plan.payload);
    assert.equal(init.redirect,'error');
    assert.equal(new Headers(init.headers).get('authorization'),null);
    return response();
  });
  assert.equal(text,'fixture output');
  assert.equal(posts,1);
});
test('different destination, model, SDK body or tools cannot dispatch',async()=>{
  let posts=0;
  const send=()=>{posts++;return response()};
  for (const [receipt,sdk] of [
    [{...plan,destination:'http://example.invalid/v1/chat/completions?autoload=false'},complete()],
    [plan,complete(endpoint+'/other')], [plan,complete(endpoint,{...body,model:'other'})],
    [{...plan,payload:JSON.stringify({...body,tools:[{}]})},complete()]
  ]) await assert.rejects(runReviewed(receipt,sdk,send));
  assert.equal(posts,0);
});
test('retries, model drift, tool completion and truncated streams fail',async()=>{
  for (const reply of [response('other'),response('fixture','tool_calls'),response('fixture','stop',false)])
    await assert.rejects(runReviewed(plan,complete(),async()=>reply));
  let posts=0;
  await assert.rejects(runReviewed(plan,complete(endpoint,body,true),async()=>{posts++;return response()}));
  assert.equal(posts,1);
});
