// Run: node test-harness.cjs
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const canvas = '00000000-0000-4000-8000-000000000001';
const node = (id,x,y) => ({id,type:'text',data:{type:'pure',title:id,text:'original'},position:{x,y},width:250,height:250});
const state = {nodes:[node('a',100,200),node('b',500,600)],edges:[]};
let calls=0;
state.onNodesChange = changes => {
  calls++;
  for (const c of changes) {
    if(c.type==='add') state.nodes.splice(c.index??state.nodes.length,0,c.item);
    if(c.type==='replace') state.nodes=state.nodes.map(n=>n.id===c.id?c.item:n);
    if(c.type==='remove') state.nodes=state.nodes.filter(n=>n.id!==c.id);
  }
};
state.onEdgesChange = changes => {
  for (const c of changes) {
    if(c.type==='add') state.edges.push(c.item);
    if(c.type==='remove') state.edges=state.edges.filter(e=>e.id!==c.id);
  }
};
const fiber = {memoizedProps:{value:{getState:()=>state}},return:null};
const element = {'__reactFiber$test':fiber};
const storage = new Map();
const sandbox = {window:{},location:{hostname:'app.tapnow.media',href:`https://app.tapnow.media/canvas/${canvas}`,pathname:`/canvas/${canvas}`},
  document:{querySelector:()=>element,querySelectorAll:()=>[]},performance:{getEntriesByType:()=>[]},
  sessionStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
  crypto:{randomUUID},console:{log(){}},setTimeout,AbortController,URL};
// Inject a read-only server stub into the VM, leaving the shipped adapter unchanged.
const source=fs.readFileSync(__dirname+'/page-harness.js','utf8')
  .replace('async function nativeReadApi() {','async function nativeReadApi() { if (globalThis.testApi) return globalThis.testApi;')
  .replace('const module=await import(url), policy=', 'const module=globalThis.testCanvasModule, policy=');
vm.runInNewContext(source,sandbox);
const harness=sandbox.window.tapHarness;
const run = (op,args={}) => harness.execute({op,canvas,...args});
(async()=>{
  const original=JSON.stringify(state.nodes);
  for (const request of [
    {op:'agent'}, {op:'eval',code:'alert(1)'},
    {op:'move',canvas:'wrong',node:'a',x:1,y:2},
    {op:'move',node:'missing',x:1,y:2}, {op:'move',node:'a',x:NaN,y:2},
    {op:'layout',positions:[{node:'a',x:1,y:2},{node:'a',x:3,y:4}]},
  ]) await assert.rejects(harness.execute({canvas,...request}));
  assert.equal(calls,0); assert.equal(JSON.stringify(state.nodes),original);
  fiber.memoizedProps.isReadonly=true;
  await assert.rejects(run('rename',{node:'a',title:'blocked'}),/Read-only/);
  delete fiber.memoizedProps.isReadonly;
  await run('rename',{node:'a',title:'新标题'});
  assert.equal(state.nodes[0].data.text,'original'); assert.equal(state.nodes[0].data.title,'新标题');
  const renameCalls = calls;
  await assert.rejects(run('rename',{titles:[{node:'a',title:'x'},{node:'b',title:'y',expectedTitle:'changed'}]}),/conflict/);
  await assert.rejects(run('rename',{titles:[{node:'a',title:'x'},{node:'a',title:'y'}]}),/Duplicate/);
  assert.equal(calls,renameCalls);
  await run('rename',{titles:[{node:'a',title:'标题甲',expectedTitle:'新标题'},{node:'b',title:'标题乙',expectedTitle:'b'}]});
  assert.equal(state.nodes[0].data.title,'标题甲'); assert.equal(state.nodes[1].data.title,'标题乙');
  assert.equal(state.nodes[0].data.text,'original');
  sandbox.testApi={listCanvasNodes:async()=>({nodes:state.nodes.map(n=>({...n,
    position:{x:Math.round(n.position.x*100)/100,y:Math.round(n.position.y*100)/100},
    parent_id:n.parentId,measured:{width:n.width,height:n.height}})),has_more:false})};
  const fractional=await run('move',{node:'a',x:123.456789,y:789.999});
  assert.equal(fractional.persisted,true,'Server coordinate rounding must not reject a saved edit');
  delete sandbox.testApi;
  state.nodes[0].data.text='concurrent edit';
  await assert.rejects(run('undo'),/conflict/);
  assert.equal(state.nodes[0].data.text,'concurrent edit');
  await run('layout',{positions:[{node:'a',x:120,y:220},{node:'b',x:520,y:620}]});
  assert.equal(state.nodes[1].position.y,620);
  const before=new Map(state.nodes.map(n=>[n.id,{...n.position}]));
  const grouped=await run('group',{nodes:['a','b'],title:'组'});
  const parent=state.nodes.find(n=>n.id===grouped.created);
  for(const n of state.nodes.filter(n=>n.parentId)) {
    assert.equal(n.position.x+parent.position.x,before.get(n.id).x);
    assert.equal(n.position.y+parent.position.y,before.get(n.id).y);
  }
  await assert.rejects(run('group',{nodes:['a','b'],title:'again'}),/root nodes/);
  state.edges=[{id:'ab',source:'a',target:'b'}];
  const edges=JSON.stringify(state.edges), groupedNodes=JSON.stringify(state.nodes);
  await assert.rejects(run('ungroup',{group:'a'}),/root group/);
  parent.parentId='outer';
  await assert.rejects(run('ungroup',{group:parent.id}),/root group/);
  delete parent.parentId;
  state.edges.push({id:'group-edge',source:parent.id,target:'a'});
  await assert.rejects(run('ungroup',{group:parent.id}),/connections/);
  state.edges.pop();
  await run('ungroup',{group:parent.id});
  assert.equal(state.nodes.length,2);
  for(const n of state.nodes) {
    assert.equal(n.parentId,undefined); assert.equal(n.extent,undefined);
    assert.equal(n.position.x,before.get(n.id).x); assert.equal(n.position.y,before.get(n.id).y);
  }
  assert.equal(JSON.stringify(state.edges),edges);
  state.nodes.push({...parent});
  await assert.rejects(run('undo'),/reused/);
  state.nodes.pop();
  await run('undo');
  assert.equal(JSON.stringify(state.nodes),groupedNodes);
  await run('ungroup',{group:parent.id});
  assert.equal(state.nodes.length,2); assert.equal(state.nodes[0].parentId,undefined);
  const created=await run('create_text',{title:'x',text:'安全文本',x:0,y:0});
  assert.equal(state.nodes.find(n=>n.id===created.created).data.type,'pure');
  const beforeQuota=calls; sandbox.sessionStorage.setItem=()=>{throw new Error('quota');};
  await assert.rejects(run('rename',{node:'a',title:'lost'}),/quota/);
  assert.equal(calls,beforeQuota);
  sandbox.sessionStorage.setItem=(k,v)=>storage.set(k,v);
  await assert.rejects(run('layout',{positions:[{node:'a',x:0,y:0,expectedPosition:{x:999,y:999}}]}),/conflict/);
  await assert.rejects(run('layout',{positions:[{node:'a',x:0,y:0,width:500,height:500}]}),/Only groups/);
  state.nodes.push({id:'sizing',type:'group',data:{title:'Original'},position:{x:0,y:0},width:500,height:500});
  await run('layout',{positions:[{node:'sizing',x:10,y:20,width:800,height:900}]});
  assert.equal(state.nodes.find(n=>n.id==='sizing').width,800);
  await run('undo');
  assert.equal(state.nodes.find(n=>n.id==='sizing').width,500);
  sandbox.performance.getEntriesByType=()=>[{name:'https://fe-assets.tapnow.media/assets/vendor-pkg-canvas-TEST.js'}];
  const policy={};
  sandbox.testCanvasModule={policy:{getState:()=>({mergedPolicy:policy})}};
  sandbox.testApi={
    listCanvasNodes:async()=>({nodes:state.nodes.map(n=>({...n,parent_id:n.parentId,measured:{width:n.width,height:n.height}})),has_more:false}),
    listCanvasConnections:async()=>({connections:state.edges,has_more:false})
  };
  state.onEdgesChange=changes=>{for(const c of changes) {
    if(c.type==='add') state.edges.push(c.item);
    if(c.type==='remove') state.edges=state.edges.filter(e=>e.id!==c.id);
  }};
  const copy=JSON.parse(JSON.stringify({transaction:'copy-test',beforeNodes:state.nodes,beforeEdges:state.edges,
    nodes:[{...node('copy-group',1000,1000),type:'group'}, {...node('copy-child',20,40),parentId:'copy-group'}],
    edges:[{id:'copy-edge',source:'copy-group',target:'copy-child',sourceHandle:'right',targetHandle:'left',data:{order:11}}]}));
  const beforeImport=JSON.stringify(state);
  await assert.rejects(run('import_graph',{...copy,edges:[{...copy.edges[0],target:'missing'}]}),/endpoint/);
  await assert.rejects(run('import_graph',{...copy,nodes:[copy.nodes[1],copy.nodes[0]]}),/parents/);
  policy.copyPaste=false;
  await assert.rejects(run('import_graph',copy),/policy/);
  delete policy.copyPaste;
  assert.equal(JSON.stringify(state),beforeImport);
  const imported=await run('import_graph',copy);
  assert.equal(imported.persisted,true);
  assert.equal(JSON.stringify(state.nodes.slice(0,copy.beforeNodes.length)),JSON.stringify(copy.beforeNodes));
  assert.equal(JSON.stringify(state.nodes.slice(-2)),JSON.stringify(copy.nodes));
  assert.equal(JSON.stringify(state.edges.slice(-1)),JSON.stringify(copy.edges));
  assert.equal((await run('verify',{edges:true})).edges.length,state.edges.length);
  await assert.rejects(run('import_graph',copy),/conflict/);
  const linked=await run('connect',{edges:[{source:'a',target:'b',data:{reason:'evidence'}}]});
  assert.equal(linked.persisted,true);
  const duplicate={...node('duplicate',900,900),data:{...state.nodes.find(n=>n.id==='a').data}};
  const cNode=node('c',1200,1200);
  state.nodes.push(duplicate,cNode);
  state.edges.push({id:'dup-in',source:'b',target:'duplicate',data:{kind:'input'}},{id:'dup-out',source:'duplicate',target:'c',data:{kind:'result'}});
  await assert.rejects(run('dedupe',{sourceCanvas:canvas,keep:'a',remove:'c'}),/different source canvas/);
  await assert.rejects(run('dedupe',{sourceCanvas:'source-canvas',keep:'a',remove:'c'}),/expected node-data snapshots/);
  await assert.rejects(run('dedupe',{sourceCanvas:'source-canvas',keep:'a',remove:'c',expectedKeepData:state.nodes.find(n=>n.id==='a').data,expectedRemoveData:cNode.data}),/exact content or media match/);
  const deduped=await run('dedupe',{sourceCanvas:'source-canvas',keep:'a',remove:'duplicate',expectedKeepData:state.nodes.find(n=>n.id==='a').data,expectedRemoveData:duplicate.data});
  assert.equal(deduped.persisted,true);
  assert.equal(state.nodes.some(n=>n.id==='duplicate'),false);
  assert.equal(state.edges.some(e=>e.source==='duplicate'||e.target==='duplicate'),false);
  assert.equal(state.edges.some(e=>e.source==='b'&&e.target==='a'),true);
  assert.equal(state.edges.some(e=>e.source==='a'&&e.target==='c'),true);
  let submissions=0;
  const gen={...node('generate-one',0,0),type:'image',data:{type:'generate',src:'',prompt:'glass whale',params:{model:'test',times:1}}};
  state.nodes.push(gen);
  const bar={nodeId:gen.id,prompt:gen.data.prompt,visible:true,canGenerate:true,isReadonly:false,onPromptChange(){},
    onGenerate:async()=>{submissions++;gen.data.taskInfo={taskId:'test-task',status:'pending'};return true;}};
  const footer={nodeId:gen.id,times:1,canGenerate:true,disabled:false,sending:false,isGenerating:false,priceLoading:false,estimatedPrice:'2',onGenerate:bar.onGenerate,onTimesChange(){}};
  fiber.child={memoizedProps:bar,sibling:{memoizedProps:footer}};
  let settingCalls=0;
  bar.onPromptChange=value=>{settingCalls++;bar.prompt=gen.data.prompt=value;};
  bar.children=[{props:{availableRatios:['9:16'],onAspectRatioChange:value=>{settingCalls++;gen.data.params.aspectRatio=value;}}}];
  assert.equal((await run('configure_generation',{node:gen.id,field:'prompt',value:'glass whale'})).persisted,true);
  assert.equal((await run('configure_generation',{node:gen.id,field:'aspectRatio',value:'9:16'})).persisted,true);
  await assert.rejects(run('configure_generation',{node:gen.id,field:'aspectRatio',value:'made-up'}),/unavailable/);
  await assert.rejects(run('configure_generation',{node:gen.id,field:'model',value:'made-up'}),/unavailable/);
  gen.data.src='existing.png';
  await assert.rejects(run('configure_generation',{node:gen.id,field:'prompt',value:'rewrite history'}),/idle empty/);
  gen.data.src='';
  assert.equal(settingCalls,2,'Only valid native callbacks may change generation settings');
  const genRequest={node:gen.id,transaction:'single-generation',expectedPrompt:gen.data.prompt,expectedParams:{...gen.data.params}};
  assert.equal((await run('generation_info',{node:gen.id})).ready,true);
  await assert.rejects(run('generate',{...genRequest,expectedPrompt:'stale'}),/conflict/);
  footer.disabled=true;
  await assert.rejects(run('generate',genRequest),/not ready/);
  footer.disabled=false;footer.times=2;
  await assert.rejects(run('generate',genRequest),/one result/);
  footer.times=1;gen.data.src='already-generated.png';
  await assert.rejects(run('generate',genRequest),/existing image/);
  gen.data.src='';
  assert.equal(submissions,0);
  assert.equal((await run('generate',genRequest)).nativeAccepted,true);
  assert.equal(submissions,1);
  delete gen.data.taskInfo;
  await assert.rejects(run('generate',genRequest),/already attempted/);
  assert.equal(submissions,1);
  const video={...node('generate-video',0,0),type:'video',data:{type:'generate',src:'',prompt:'slow camera move',params:{model:'doubao-seedance-pro',provider:'bytedance',modelType:'text_to_video',aspectRatio:'16:9',duration:5,resolution:'1080p'}}};
  state.nodes.push(video);
  let videoSubmissions=0;
  const videoGenerate=async()=>{videoSubmissions++;video.data.taskInfo={taskId:'video-task',status:'pending'};};
  const videoBar={nodeId:video.id,prompt:video.data.prompt,visible:true,canGenerate:true,isReadonly:false,onPromptChange(){},onGenerate:videoGenerate};
  const videoFooter={nodeId:video.id,times:1,canGenerate:true,disabled:false,sending:false,isGenerating:false,priceLoading:false,estimatedPrice:'5',onGenerate:videoGenerate,onTimesChange(){}};
  fiber.child={memoizedProps:videoBar,sibling:{memoizedProps:videoFooter}};
  const videoRequest={node:video.id,transaction:'video-generation',expectedPrompt:video.data.prompt,expectedParams:{...video.data.params}};
  assert.equal((await run('generation_info',videoRequest)).type,'video');
  assert.equal((await run('generation_info',videoRequest)).ready,true);
  const videoResult=await run('generate',videoRequest);
  assert.equal(videoResult.status,'generation_requested');
  assert.equal(videoResult.nativeAccepted,null);
  assert.equal(videoSubmissions,1);
  assert.equal(videoResult.taskInfo.taskId,'video-task');
  await assert.rejects(run('generate',videoRequest),/already attempted/);
  sandbox.location.pathname='/tapflow/view/3172def6';
  assert.equal((await run('info')).canvas,'tapflow:3172def6');
  assert.equal((await run('info')).readonly,true);
  await assert.rejects(run('rename',{canvas:'tapflow:3172def6',node:'a',title:'x'}),/Read-only/);
  console.log('PASS: command guards, content preservation, layout, grouping, undo, graph import, server edges, image/video native generation/readiness/conflict/replay guards, public read-only canvas');
})().catch(e=>{console.error(e);process.exitCode=1;});
