/* TapNow page adapter. Native canvas edits/generation; no mouse automation or built-in Agent. */
(() => {
  'use strict';
  const VERSION = '0.5.0';
  const hosts = ['app.tapnow.media', 'app.tapnow.ai'];
  const clone = value => JSON.parse(JSON.stringify(value));
  const fail = message => { throw new Error(message); };
  const text = (value, name, max = 100000) => {
    if (typeof value !== 'string' || value.length > max) fail(`Invalid ${name}`);
    return value;
  };
  const coordinate = value => {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e7) fail('Invalid coordinate');
    return value;
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const persistent = n => ({id:n.id, type:n.type, data:n.data, position:n.position,
    parentId:n.parentId ?? null, extent:n.extent ?? null, width:n.width, height:n.height});
  const stable = v => JSON.stringify(v, function (key, value) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value;
  });
  const signature = n => stable(persistent(n));

  function context() {
    if (!hosts.includes(location.hostname)) fail('Only the TapNow application is supported');
    const privateCanvas = location.pathname.match(/^\/canvas\/([a-f\d-]{36})\/?$/i)?.[1] ?? null;
    const sharedFlow = location.pathname.match(/^\/tapflow\/view\/([a-z\d-]+)\/?$/i)?.[1];
    const canvas = privateCanvas ?? (sharedFlow ? `tapflow:${sharedFlow}` : null);
    const element = document.querySelector('.react-flow__pane') ?? document.querySelector('.react-flow__node');
    if (!element) fail('Canvas not loaded: React Flow pane missing');
    let fiber = element[Object.keys(element).find(k => k.startsWith('__reactFiber$'))];
    let store, readonly = !privateCanvas, host;
    // ponytail: this adapter targets React Flow's current provider shape; fail closed after incompatible updates.
    for (let depth = 0; fiber && depth < 100; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps, value = props?.value;
      if (props?.isReadonly === true) readonly = true;
      if (value?.host?.canvasId) host = value.host;
      if (typeof value?.getState === 'function') {
        const state = value.getState();
        if (Array.isArray(state.nodes) && Array.isArray(state.edges) && typeof state.onNodesChange === 'function') store = value;
      }
    }
    if (!store) fail('Unsupported page: React Flow store not found');
    if (host && privateCanvas && privateCanvas !== host.canvasId) fail('Canvas identity mismatch');
    return {canvas, readonly, store, state:store.getState()};
  }

  function info() {
    const c = context();
    return {version:VERSION, url:location.href, canvas:c.canvas, readonly:c.readonly,
      nodes:c.state.nodes.length, edges:c.state.edges.length, builtinAgent:false};
  }

  function read() {
    const c = context();
    return {...info(), capturedAt:new Date().toISOString(), nodes:clone(c.state.nodes), edges:clone(c.state.edges)};
  }

  function prepare(request) {
    const c = context();
    if (!request || request.canvas !== c.canvas || !c.canvas) fail('An exact current canvas ID is required');
    if (c.readonly) fail('Read-only canvas');
    const nodes = c.state.nodes, byId = new Map(nodes.map(n => [n.id,n]));
    const get = id => {
      const n = byId.get(text(id,'node ID',200));
      if (!n) fail(`Node not found: ${id}`);
      if (n.type === 'command' || n.draggable === false) fail(`Node is not editable: ${id}`);
      return n;
    };
    const changes = [], originals = [], removed = [];
    const replace = (n, item) => {originals.push(clone(n)); changes.push({type:'replace',id:n.id,item});};
    let created;
    switch (request.op) {
      case 'rename': {
        const titles = request.titles ?? [{node:request.node,title:request.title,expectedTitle:request.expectedTitle}];
        if (!Array.isArray(titles) || !titles.length || titles.length > 50) fail('Provide 1–50 titles');
        const seen = new Set();
        for (const item of titles) {
          if (seen.has(item.node)) fail('Duplicate node in rename');
          seen.add(item.node); const n = get(item.node);
          if (item.expectedTitle !== undefined && item.expectedTitle !== (n.data.title ?? null)) fail(`Rename conflict: ${n.id}`);
          replace(n,{...n,data:{...n.data,title:text(item.title,'title',500)}});
        }
        break;
      }
      case 'text': {
        const n = get(request.node);
        if (n.type !== 'text' || n.data?.type !== 'pure') fail('Text editing is restricted to pure text nodes');
        replace(n,{...n,data:{...n.data,text:text(request.text,'text')}}); break;
      }
      case 'move':
      case 'layout': {
        const positions = request.op === 'move' ? [{node:request.node,x:request.x,y:request.y}] : request.positions;
        if (!Array.isArray(positions) || !positions.length || positions.length > 200) fail('Provide 1–200 positions');
        const seen = new Set();
        for (const p of positions) {
          if (seen.has(p.node)) fail('Duplicate node in layout');
          seen.add(p.node); const n = get(p.node);
          if (p.expectedPosition && stable(p.expectedPosition) !== stable(n.position)) fail(`Layout conflict: ${p.node} moved since planning`);
          const item = {...n,position:{x:coordinate(p.x),y:coordinate(p.y)}};
          if (p.width !== undefined || p.height !== undefined) {
            if (n.type !== 'group' || coordinate(p.width)<100 || coordinate(p.height)<100) fail('Only groups can be resized; minimum size is 100');
            item.width=p.width; item.height=p.height;
            item.measured={...n.measured,width:p.width,height:p.height};
          }
          replace(n,item);
        }
        break;
      }
      case 'create_text': {
        created = `text-${crypto.randomUUID()}`;
        changes.push({type:'add',item:{id:created,type:'text',position:{x:coordinate(request.x),y:coordinate(request.y)},
          width:250,height:250,data:{type:'pure',title:text(request.title,'title',500),text:text(request.text,'text')},selected:false}});
        break;
      }
      case 'group': {
        if (!Array.isArray(request.nodes) || request.nodes.length < 2 || request.nodes.length > 200 || new Set(request.nodes).size !== request.nodes.length) fail('Provide 2–200 distinct nodes');
        const children = request.nodes.map(get);
        // ponytail: grouping currently accepts root nodes only; nested reparenting needs absolute-coordinate conversion.
        if (children.some(n => n.parentId || n.type === 'group')) fail('Grouping currently requires ungrouped root nodes');
        const x = Math.min(...children.map(n => n.position.x))-40, y = Math.min(...children.map(n => n.position.y))-60;
        const width = Math.max(...children.map(n => n.position.x+(n.measured?.width ?? n.width ?? 250)))-x+40;
        const height = Math.max(...children.map(n => n.position.y+(n.measured?.height ?? n.height ?? 250)))-y+40;
        created = `group-${crypto.randomUUID()}`;
        changes.push({type:'add',index:0,item:{id:created,type:'group',data:{title:text(request.title,'title',500),createdBy:'client'},position:{x,y},width,height,measured:{width,height},selected:false}});
        for (const n of children) replace(n,{...n,parentId:created,position:{x:n.position.x-x,y:n.position.y-y},selected:false});
        break;
      }
      case 'ungroup': {
        const group = get(request.group);
        // ponytail: root groups only; nested groups require an explicit reparenting policy.
        if (group.type !== 'group' || group.parentId) fail('Ungroup requires a root group');
        if (c.state.edges.some(e => e.source === group.id || e.target === group.id)) fail('Group container has connections; ungroup would lose them');
        const children = nodes.filter(n => n.parentId === group.id).map(n => get(n.id));
        originals.push(clone(group)); removed.push(group.id);
        for (const n of children) replace(n,{...n,parentId:undefined,extent:undefined,position:{
          x:coordinate(n.position.x+group.position.x),y:coordinate(n.position.y+group.position.y)}});
        changes.push({type:'remove',id:group.id});
        break;
      }
      default: fail(`Unsupported command: ${request.op}`);
    }
    return {c,changes,originals,created,removed};
  }

  async function apply(request) {
    const {c,changes,originals,created,removed} = prepare(request);
    const tx = {id:crypto.randomUUID(),canvas:c.canvas,op:request.op,at:new Date().toISOString(),originals,created,removed,
      expected:changes.filter(change => change.item).map(change => clone(change.item))};
    const key = `tapnow-harness:${c.canvas}:last`;
    sessionStorage.setItem(key,JSON.stringify(tx)); // Must succeed before making any change.
    c.state.onNodesChange(changes); // The application's real edit/persistence pipeline, never setState/DOM styling.
    let ok = false;
    for (let i=0;i<20;i++) {
      await wait(100);
      const now = new Map(context().state.nodes.map(n => [n.id,n]));
      ok = tx.expected.every(n => now.has(n.id) && stable(n.data) === stable(now.get(n.id).data) &&
        JSON.stringify(n.position) === JSON.stringify(now.get(n.id).position) && (n.parentId ?? null) === (now.get(n.id).parentId ?? null)) &&
        removed.every(id => !now.has(id));
      if (ok) break;
    }
    if (!ok) fail('Application did not apply the command; checkpoint retained. Do not blindly retry.');
    tx.after = tx.expected.map(n => clone(context().state.nodes.find(v => v.id === n.id)));
    sessionStorage.setItem(key,JSON.stringify(tx));
    const saved = await confirmSaved(c.canvas,tx.expected,removed);
    return {status:saved.persisted?'saved':'applied',...saved,transaction:tx.id,created,removed,changed:tx.after.map(persistent)};
  }

  async function undo(request) {
    const c = context();
    if (c.readonly || request.canvas !== c.canvas) fail('An editable current canvas ID is required');
    const tx = JSON.parse(sessionStorage.getItem(`tapnow-harness:${c.canvas}:last`) ?? 'null');
    if (!tx?.after || (request.transaction && request.transaction !== tx.id)) fail('No matching completed transaction to undo');
    const now = new Map(c.state.nodes.map(n => [n.id,n]));
    const removed = tx.removed ?? [];
    if (removed.some(id => now.has(id) || c.state.nodes.some(n => n.parentId === id) || c.state.edges.some(e => e.source === id || e.target === id))) fail('Undo conflict: removed group ID has been reused');
    if (!tx.after.every(n => now.has(n.id) && signature(now.get(n.id)) === signature(n))) fail('Undo conflict: affected nodes changed since the operation');
    if (tx.created && c.state.edges.some(e => e.source === tx.created || e.target === tx.created)) fail('Undo conflict: new node now has connections');
    if (tx.created && c.state.nodes.some(n => n.parentId === tx.created && !tx.originals.some(o => o.id === n.id))) fail('Undo conflict: group has new members');
    const changes = tx.originals.map(n => removed.includes(n.id)
      ? {type:'add',index:0,item:n} : {type:'replace',id:n.id,item:n});
    if (tx.created) changes.push({type:'remove',id:tx.created});
    c.state.onNodesChange(changes);
    await wait(250);
    const saved = await confirmSaved(c.canvas,tx.originals,tx.created?[tx.created]:[]);
    if (saved.persisted) sessionStorage.removeItem(`tapnow-harness:${c.canvas}:last`);
    return {status:saved.persisted?'undo_saved':'undo_applied',...saved,transaction:tx.id};
  }

  let apiPromise;
  let packagePromise;
  async function nativePackagesModule() {
    const urls = [...performance.getEntriesByType('resource').map(r => r.name),
      ...[...document.querySelectorAll('link[rel="modulepreload"]')].map(e => e.href)];
    const url = urls.find(u => /\/vendor-packages-[^/]+\.js$/.test(u));
    if (!url || new URL(url).hostname !== 'fe-assets.tapnow.media') fail('Loaded application upload module unavailable');
    return (packagePromise ??= import(url));
  }
  async function nativeReadApi() {
    const urls = [...performance.getEntriesByType('resource').map(r=>r.name),
      ...[...document.querySelectorAll('link[rel="modulepreload"]')].map(e=>e.href)];
    const url = urls.find(u => /\/vendor-packages-[^/]+\.js$/.test(u));
    if (!url || new URL(url).hostname !== 'fe-assets.tapnow.media') fail('Loaded application API module unavailable; refresh-and-read verification required');
    const module = await (apiPromise ??= nativePackagesModule());
    const api = Object.values(module).find(v => v && typeof v.listCanvasNodes === 'function' && typeof v.listCanvasConnections === 'function');
    if (!api) fail('Application read API shape changed');
    return api;
  }

  async function createCanvas(request) {
    const c = context();
    if (c.readonly) fail('An editable private canvas is required to create a canvas');
    const api = await nativeReadApi();
    if (typeof api.createCanvas !== 'function') fail('Native createCanvas unavailable; do not claim creation');
    const name = text(request.name ?? '方法蒸馏｜未命名主题', 'canvas name', 200).trim();
    if (!name) fail('Canvas name cannot be empty');
    const description = text(request.description ?? name, 'canvas description', 1000);
    const response = await api.createCanvas({name, description, is_public:false});
    const created = response?.data?.canvas ?? response?.canvas ?? response?.data;
    const id = created?.id;
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)) fail('Native createCanvas returned no canvas ID');
    return {status:'canvas_created', persisted:true, canvas_id:id, name, description,
      serverResponse:response, next:`/canvas/${id}`, createdAt:new Date().toISOString()};
  }

  async function serverNodes(canvas, ids) {
    const api = await nativeReadApi(), nodes = [], cursors = new Set();
    let cursor;
    do {
      const page = await api.listCanvasNodes({canvas_id:canvas,limit:100,cursor,...ids?{node_ids:ids}:{}});
      if (!Array.isArray(page.nodes)) fail('Unexpected server node response');
      nodes.push(...page.nodes);
      if (!page.has_more) {
        if (new Set(nodes.map(n=>n.id)).size !== nodes.length) fail('Duplicate nodes across pages; canvas changed while reading');
        nodes.pages = cursors.size+1;
        return nodes;
      }
      if (!page.next_cursor || cursors.has(page.next_cursor)) fail('Invalid server pagination');
      cursor = page.next_cursor; cursors.add(cursor);
    } while (nodes.length < 100000);
    fail('Server node limit exceeded');
  }

  async function confirmSaved(canvas, expected, removed = [], timeout = 8000) {
    const ids = [...expected.map(n=>n.id),...removed], deadline = Date.now()+timeout;
    try {
      do {
        const saved = new Map((await serverNodes(canvas,ids.length>100?undefined:ids)).map(n=>[n.id,n]));
        const matches = expected.every(n => {
          const s = saved.get(n.id);
          // The server persists coordinates to two decimals; compare within its rounding precision.
          return s && s.type === n.type && stable(s.data) === stable(n.data) &&
            ['x','y'].every(k => Number.isFinite(s.position?.[k]) && Math.abs(s.position[k]-n.position[k]) < 0.0051) &&
            (s.parent_id || null) === (n.parentId || null) &&
            (n.type !== 'group' || (s.measured?.width === n.width && s.measured?.height === n.height));
        }) && removed.every(id=>!saved.has(id));
        if (matches) return {persisted:true,verifiedAt:new Date().toISOString()};
        await wait(300);
      } while (Date.now()<deadline);
      return {persisted:false,verificationError:`Server state did not converge within ${timeout/1000} seconds; do not repeat the write`};
    } catch (error) {return {persisted:false,verificationError:error.message};}
  }

  async function verify(request) {
    const c = context();
    if (!c.canvas || request.canvas !== c.canvas) fail('Exact current canvas ID required');
    const nodes = await serverNodes(c.canvas,request.nodes);
    return {status:'server_read',canvas:c.canvas,nodes,...request.edges?{edges:await serverEdges(c.canvas)}:{},complete:true};
  }

  async function serverEdges(canvas) {
    const api = await nativeReadApi(), edges = [], seen = new Set();
    let cursor;
    do {
      const page = await api.listCanvasConnections({canvas_id:canvas,limit:100,cursor});
      if (!Array.isArray(page.connections)) fail('Unexpected server connection response');
      edges.push(...page.connections);
      if (!page.has_more) {
        if (new Set(edges.map(e=>e.id)).size !== edges.length) fail('Duplicate server connections');
        return edges;
      }
      if (!page.next_cursor || seen.has(page.next_cursor)) fail('Invalid connection pagination');
      cursor=page.next_cursor; seen.add(cursor);
    } while (edges.length<100000);
    fail('Server connection limit exceeded');
  }

  function prepareImport(request) {
    const c=context(), nodes=request.nodes, edges=request.edges;
    if (c.readonly || request.canvas!==c.canvas) fail('An editable current canvas ID is required');
    if (!Array.isArray(nodes) || !nodes.length || nodes.length>1000 || !Array.isArray(edges) || edges.length>3000) fail('Import requires 1–1000 nodes and at most 3000 edges');
    if (stable(c.state.nodes.map(persistent))!==stable(request.beforeNodes?.map(persistent)) ||
        stable(c.state.edges)!==stable(request.beforeEdges)) fail('Import conflict: target changed since snapshot');
    if (typeof c.state.onEdgesChange!=='function') fail('Native connection handler missing');
    const existing=new Set([...c.state.nodes,...c.state.edges].map(v=>v.id)), ids=new Map();
    for (const n of nodes) {
      text(n.id,'node ID',200);
      if (existing.has(n.id) || ids.has(n.id)) fail('Import node ID collision');
      if (!['text','image','video','audio','group','comment'].includes(n.type) || !n.data || typeof n.data!=='object' || Array.isArray(n.data)) fail('Unsupported import node');
      coordinate(n.position?.x); coordinate(n.position?.y);
      if (n.parentId && ids.get(n.parentId)?.type!=='group') fail('Import parents must precede children and belong to this import');
      if (n.width!==undefined && coordinate(n.width)<=0 || n.height!==undefined && coordinate(n.height)<=0) fail('Invalid import dimensions');
      ids.set(n.id,n);
    }
    const edgeIds=new Set();
    for (const e of edges) {
      text(e.id,'edge ID',200);
      if (existing.has(e.id) || ids.has(e.id) || edgeIds.has(e.id)) fail('Import edge ID collision');
      if (!ids.has(e.source) || !ids.has(e.target)) fail('Import edge endpoint missing');
      edgeIds.add(e.id);
    }
    return {c,nodes:clone(nodes),edges:clone(edges)};
  }

  async function importGraph(request) {
    const {c,nodes,edges}=prepareImport(request);
    const url=performance.getEntriesByType('resource').map(r=>r.name).find(u=>/\/vendor-pkg-canvas-[A-Za-z0-9_]+\.js$/.test(u));
    if (!url || new URL(url).hostname!=='fe-assets.tapnow.media') fail('Native canvas policy unavailable');
    const module=await import(url), policy=Object.values(module).find(v=>v?.getState?.()?.mergedPolicy)?.getState().mergedPolicy;
    if (!policy || policy.copyPaste===false || nodes.some(n=>policy.nodes?.allowedCreateTypes && !policy.nodes.allowedCreateTypes.includes(n.type.toUpperCase()))) fail('Canvas policy does not allow this import');
    prepareImport(request); // Detect edits made during module loading before writing.
    const key=`tapnow-harness:${c.canvas}:import:${text(request.transaction,'transaction',100)}`;
    if (sessionStorage.getItem(key)) fail('Import transaction already attempted; verify its IDs before retrying');
    sessionStorage.setItem(key,JSON.stringify({at:new Date().toISOString(),nodes:nodes.map(n=>n.id),edges:edges.map(e=>e.id)}));
    c.state.onNodesChange(nodes.map(item=>({type:'add',item})));
    await wait(250);
    const now=context().state;
    if (!nodes.every(n=>now.nodes.some(v=>v.id===n.id))) fail('Nodes not applied; checkpoint retained, do not replay');
    now.onEdgesChange(edges.map(item=>({type:'add',item})));
    const saved=await confirmSaved(c.canvas,nodes,[],30000);
    return {status:'import_applied',...saved,transaction:request.transaction,nodes:nodes.length,edges:edges.length,
      edgeVerificationRequired:true};
  }

  function prepareConnections(request) {
    const c=context();
    if (c.readonly || request.canvas!==c.canvas) fail('An editable current canvas ID is required');
    const edges=request.edges;
    if (!Array.isArray(edges) || !edges.length || edges.length>200) fail('Connect requires 1–200 edges');
    if (typeof c.state.onEdgesChange!=='function') fail('Native connection handler missing');
    const nodes=new Set(c.state.nodes.map(n=>n.id)), existing=new Set([...c.state.nodes,...c.state.edges].map(v=>v.id)), ids=new Set();
    const byId=new Map(c.state.nodes.map(n=>[n.id,n]));
    const changes=[];
    for (const edge of edges) {
      if (!edge || typeof edge!=='object' || !nodes.has(edge.source) || !nodes.has(edge.target)) fail('Connection endpoint missing');
      if (edge.source===edge.target) fail('Self connection is not allowed');
      const targetNode=byId.get(edge.target);
      if (['image','video'].includes(targetNode.type) && targetNode.data?.type==='generate') {
        const prompt=typeof targetNode.data?.prompt==='string' ? targetNode.data.prompt : '';
        const sourceNode=byId.get(edge.source);
        const slot=sourceNode?.type==='text' ? /\{\{Text\s*\d+\}\}/i : /\{\{Image\s*\d+\}\}/i;
        if (!prompt.includes(edge.source) || !slot.test(prompt)) fail(`Connection requires explicit prompt reference for ${edge.source}`);
      }
      const id=text(edge.id ?? `edge-${crypto.randomUUID()}`,'edge ID',200);
      if (existing.has(id) || ids.has(id)) fail('Connection ID collision');
      ids.add(id);
      changes.push({type:'add',item:{id,type:edge.type??'default',source:edge.source,target:edge.target,
        sourceHandle:edge.sourceHandle??'right',targetHandle:edge.targetHandle??'left',data:clone(edge.data??{})}});
    }
    return {c,changes};
  }

  async function connectEdges(request) {
    const {c,changes}=prepareConnections(request);
    c.state.onEdgesChange(changes);
    await wait(250);
    const ids=changes.map(change=>change.item.id), deadline=Date.now()+15000;
    do {
      const saved=await serverEdges(c.canvas), by=new Map(saved.map(edge=>[edge.id,edge]));
      if (ids.every(id=>by.has(id))) return {status:'connections_applied',persisted:true,edges:ids,verifiedAt:new Date().toISOString()};
      await wait(300);
    } while (Date.now()<deadline);
    return {status:'connections_applied',persisted:false,edges:ids,verificationError:'Server connections did not converge; inspect before retrying'};
  }

  function prepareDedupe(request) {
    const c=context();
    if (c.readonly || request.canvas!==c.canvas) fail('An editable current canvas ID is required');
    const sourceCanvas=text(request.sourceCanvas,'source canvas ID',200);
    if (!sourceCanvas || sourceCanvas===c.canvas) fail('Dedupe requires a different source canvas');
    const keep=text(request.keep,'keep node ID',200), remove=text(request.remove,'duplicate node ID',200);
    if (keep===remove) fail('Keep and duplicate nodes must differ');
    const by=new Map(c.state.nodes.map(n=>[n.id,n])), kept=by.get(keep), duplicate=by.get(remove);
    if (!kept || !duplicate) fail('Dedupe node not found');
    if (request.expectedKeepData===undefined || request.expectedRemoveData===undefined) fail('Dedupe requires expected node-data snapshots');
    if (stable(request.expectedKeepData)!==stable(kept.data)) fail('Dedupe conflict: kept node changed');
    if (stable(request.expectedRemoveData)!==stable(duplicate.data)) fail('Dedupe conflict: duplicate node changed');
    const mediaKeys=['src','url','imageUrl','mediaUrl'];
    const mediaMatch=kept.type===duplicate.type && mediaKeys.some(key=>{
      const a=kept.data?.[key], b=duplicate.data?.[key];
      return typeof a==='string' && a.length>0 && a===b;
    });
    if (kept.type!==duplicate.type || (stable(kept.data)!==stable(duplicate.data) && !mediaMatch)) fail('Dedupe requires exact content or media match');
    const existingEdges=c.state.edges, incident=existingEdges.filter(e=>e.source===remove||e.target===remove);
    const occupied=new Set(existingEdges.filter(e=>e.source!==remove&&e.target!==remove).map(e=>`${e.source}>${e.target}`));
    const rewired=[], seen=new Set();
    for (const edge of incident) {
      const source=edge.source===remove?keep:edge.source, target=edge.target===remove?keep:edge.target, key=`${source}>${target}`;
      if (source===target || occupied.has(key) || seen.has(key)) continue;
      seen.add(key); rewired.push({id:`edge-${crypto.randomUUID()}`,type:edge.type??'default',source,target,
        sourceHandle:edge.sourceHandle??'right',targetHandle:edge.targetHandle??'left',data:clone(edge.data??{})});
    }
    return {c,keep,remove,incident,rewired};
  }

  async function dedupe(request) {
    const {c,keep,remove,incident,rewired}=prepareDedupe(request);
    if (typeof c.state.onEdgesChange!=='function') fail('Native connection handler missing');
    c.state.onEdgesChange(incident.map(edge=>({type:'remove',id:edge.id})).concat(rewired.map(item=>({type:'add',item}))));
    c.state.onNodesChange([{type:'remove',id:remove}]);
    await wait(300);
    const deadline=Date.now()+15000;
    do {
      const nodes=new Map((await serverNodes(c.canvas)).map(n=>[n.id,n])), edges=await serverEdges(c.canvas);
      if (!nodes.has(remove) && nodes.has(keep) && !edges.some(e=>e.source===remove||e.target===remove) &&
          rewired.every(w=>edges.some(e=>e.source===w.source&&e.target===w.target)))
        return {status:'dedupe_applied',persisted:true,kept:keep,removed:remove,removedEdges:incident.map(e=>e.id),rewired:rewired.map(e=>e.id),verifiedAt:new Date().toISOString()};
      await wait(300);
    } while (Date.now()<deadline);
    return {status:'dedupe_applied',persisted:false,kept:keep,removed:remove,verificationError:'Dedupe server state did not converge; inspect before retrying'};
  }

  function generationContext(request) {
    const c=context();
    if (request.canvas!==c.canvas) fail('Exact current canvas ID required');
    const node=c.state.nodes.find(n=>n.id===text(request.node,'node ID',200));
    if (!node || !['image','video'].includes(node.type) || node.data?.type!=='generate') fail('Generation requires an image or video generation node');
    const element=document.querySelector('.react-flow__pane');
    let root=element?.[Object.keys(element).find(k=>k.startsWith('__reactFiber$'))];
    while(root?.return) root=root.return;
    const stack=[root],seen=new Set(),bars=[],footers=[],modelFibers=[];
    // ponytail: use the mounted native generation controller; never simulate a click or rebuild billing/model validation.
    while(stack.length && seen.size<50000) {
      const f=stack.pop(); if(!f || seen.has(f)) continue; seen.add(f);
      const p=f.memoizedProps;
      if(p?.nodeId===node.id && typeof p.model==='string' && p.imageInputCounts) modelFibers.push(f);
      if(p?.nodeId===node.id && typeof p.onGenerate==='function') {
        if(typeof p.prompt==='string' && p.visible===true && typeof p.onPromptChange==='function') bars.push(p);
        if(typeof p.times==='number' && typeof p.onTimesChange==='function') footers.push(p);
      }
      stack.push(f.child,f.sibling);
    }
    const bar=bars.length===1?bars[0]:null, footer=footers.at(-1);
    const ready=!c.readonly && !!bar && !!footer && bar.canGenerate===true && footer.canGenerate===true &&
      !bar.isReadonly && !footer.disabled && !footer.sending && !footer.isGenerating && !footer.priceLoading &&
      !node.data.loading && !['pending','processing'].includes(node.data.taskInfo?.status);
    return {c,node,bar,footer,ready,modelFibers};
  }

  function generationControls(g) {
    const controls=[],seen=new Set();
    function visit(value) {
      if(!value || typeof value!=='object' || seen.has(value)) return;
      seen.add(value);
      if(Array.isArray(value)) { value.forEach(visit); return; }
      if(value.props) {controls.push(value.props);visit(value.props.children);}
    }
    [g.bar?.headerSlot,g.bar?.advancedSettings,g.bar?.children].forEach(visit);
    for(const root of g.modelFibers) {
      const stack=[root.child],visited=new Set();
      while(stack.length && visited.size<500) {const f=stack.pop();if(!f||visited.has(f))continue;visited.add(f);visit({props:f.memoizedProps});stack.push(f.child,f.sibling);}
    }
    return controls;
  }

  async function generationInfo(request) {
    let g=generationContext(request);
    if(request.focus && !g.bar) {
      g.c.state.onNodesChange(g.c.state.nodes.map(n=>({type:'select',id:n.id,selected:n.id===g.node.id})));
      await wait(300); g=generationContext(request);
    }
    const {node,bar,footer,ready}=g,controls=generationControls(g);
    const references=controls.find(p=>Array.isArray(p.orderedImageList));
    const settings=controls.find(p=>typeof p.onAspectRatioChange==='function');
    return {node:node.id,type:node.type,ready,controllerMounted:!!bar,params:clone(node.data.params??{}),
      configuration:{models:controls.map(p=>p['data-testid']).filter(v=>typeof v==='string'&&v.startsWith('canvas-node-image-model-select-item-')).map(v=>v.slice('canvas-node-image-model-select-item-'.length)),
        availableRatios:clone(settings?.availableRatios??[]),availableImageSizes:clone(settings?.availableImageSizes??[])},
      references:{images:clone(references?.orderedImageList??[]),texts:clone(references?.orderedTextList??[]),empty:clone(references?.emptyImageNodes??[])},
      controller:{bar:bar?{visible:bar.visible,canGenerate:bar.canGenerate,promptLength:bar.prompt?.length??0,isReadonly:bar.isReadonly}:null,footer:footer?{canGenerate:footer.canGenerate,disabled:footer.disabled,sending:footer.sending,isGenerating:footer.isGenerating,priceLoading:footer.priceLoading,times:footer.times}:null},
      times:footer?.times,estimatedPrice:footer?.estimatedPrice??null,priceLoading:footer?.priceLoading??null,
      src:node.data.src??'',taskInfo:clone(node.data.taskInfo??null)};
  }

  async function configureGeneration(request) {
    const g=generationContext(request),{c,node,bar,footer}=g;
    if(c.readonly || !bar || bar.isReadonly || node.data.src || node.data.loading || footer?.sending || footer?.isGenerating || ['pending','processing'].includes(node.data.taskInfo?.status)) fail('Configure requires an idle empty native generation panel');
    const controls=generationControls(g),field=request.field,value=request.value;
    if(field==='model') {
      const option=controls.find(p=>p['data-testid']===`canvas-node-image-model-select-item-${value}`);
      if(!option || typeof option.onClick!=='function' || option.disabled) fail('Native model option is unavailable');
      await option.onClick(); // Native selection closure retains model defaults, entitlement and billing checks.
    } else if(field==='prompt') {
      await bar.onPromptChange(text(value,'prompt'));
    } else {
      const setting={aspectRatio:['onAspectRatioChange','availableRatios'],imageSize:['onImageSizeChange','availableImageSizes']}[field];
      const control=setting && controls.find(p=>typeof p[setting[0]]==='function');
      if(!control || control.disabled || control.locked || !control[setting[1]]?.some(v=>(typeof v==='object'?v.value:v)===value)) fail('Native setting value is unavailable');
      await control[setting[0]](value);
    }
    await wait(350);
    const saved=(await serverNodes(c.canvas,[node.id])).find(n=>n.id===node.id),actual=field==='prompt'?saved?.data?.prompt:saved?.data?.params?.[field];
    return {status:'native_configured',node:node.id,field,actual,persisted:actual===value};
  }

  function prepareGeneration(request) {
    text(request.transaction,'transaction',100);
    if (!request.transaction) fail('Generation transaction required');
    if (sessionStorage.getItem(`tapnow-harness:${request.canvas}:generate:${request.transaction}`)) fail('Generation already attempted; inspect task status, do not resubmit');
    const g=generationContext(request), {node,bar,footer}=g;
    if(!g.ready) fail('Native generation controller is not ready; read generation_info');
    if(footer.times!==1 || (node.data.params?.times ?? 1)!==1) fail('Harness generation is limited to one result');
    if(node.data.src) fail(`Refusing to regenerate a node with an existing ${node.type}`);
    if(request.expectedPrompt!==node.data.prompt || stable(request.expectedParams)!==stable(node.data.params) || bar.prompt!==node.data.prompt) fail('Generation conflict: prompt or model parameters changed');
    return g;
  }

  async function generate(request) {
    const {node,bar}=prepareGeneration(request), key=`tapnow-harness:${request.canvas}:generate:${request.transaction}`;
    if(sessionStorage.getItem(key)) fail('Generation already attempted; inspect task status, do not resubmit');
    sessionStorage.setItem(key,JSON.stringify({node:node.id,at:new Date().toISOString()}));
    const accepted=await bar.onGenerate();
    // Video controllers dispatch their request from an async callback without returning a boolean.
    // Keep that result explicit instead of mistaking undefined for a rejected generation.
    const current=context().state.nodes.find(n=>n.id===node.id);
    return {status:accepted===undefined?'generation_requested':accepted?'generation_submitted':'generation_not_submitted',
      nativeAccepted:accepted===undefined?null:!!accepted,
      node:node.id,transaction:request.transaction,taskInfo:clone(current?.data?.taskInfo??null),
      resultMustBeVerified:true};
  }

  async function prompts(request) {
    if (!/^[a-f\d-]{36}$/i.test(request.canvas ?? '')) fail('Canvas UUID required');
    const started = performance.now(), nodes = await serverNodes(request.canvas);
    const rows = nodes.filter(n=>['image','video'].includes(n.type)).map(n=>{
      const data = n.data ?? {}, fields = [];
      function walk(value,path,depth=0) {
        if (depth>30) fail('Unexpectedly deep node data');
        if (!value || typeof value !== 'object') return;
        for (const [key,v] of Object.entries(value)) {
          const p = `${path}.${key}`;
          if (/prompt/i.test(key) && (typeof v === 'string' || v === null)) fields.push({path:p,value:v});
          if (v && typeof v === 'object') walk(v,p,depth+1);
        }
      }
      walk(data,'data');
      const prompt = typeof data.prompt === 'string' ? data.prompt : null;
      return {node_id:n.id,type:n.type,title:data.title??'',prompt,
        prompt_status:prompt===null?'missing':prompt.trim()?'present':'empty',
        prompt_characters:prompt?.length??0,prompt_fields:fields,
        model:data.params?.model??data.model??null,data_type:data.dataType??data.type??null,
        parent_id:n.parent_id||n.parentId||null,updated_at:n.updated_at??null};
    });
    const stats = type => {
      const items=rows.filter(n=>n.type===type);
      return {nodes:items.length,present:items.filter(n=>n.prompt_status==='present').length,
        empty:items.filter(n=>n.prompt_status==='empty').length,missing:items.filter(n=>n.prompt_status==='missing').length};
    };
    return {canvas:request.canvas,sourceOrigin:location.origin,capturedAt:new Date().toISOString(),
      complete:true,source:'application-server-paginated',pages:nodes.pages,allNodes:nodes.length,
      image:stats('image'),video:stats('video'),elapsedMs:Math.round(performance.now()-started),
      promptScope:'Current saved node fields; historical generation-time prompts are not implied.',
      rows,rawNodes:nodes};
  }

  async function uploadRemote(request) {
    const c = context();
    if (request.canvas !== c.canvas || c.readonly) fail('An editable current canvas ID is required');
    const nodeId = text(request.node, 'node ID', 200);
    const node = c.state.nodes.find(n => n.id === nodeId);
    if (!node || node.type !== 'image') fail('Remote upload requires an image node');
    const source = text(request.src ?? node.data?.src, 'source URL', 32 * 1024 * 1024);
    if (!/^(?:https?:\/\/|data:image\/)/i.test(source)) fail('Source must be an image URL or data URI');
    const response = await fetch(source, {mode:'cors', credentials:'omit'});
    if (!response.ok) fail(`Remote fetch failed: ${response.status}`);
    const blob = await response.blob();
    const mime = blob.type || 'image/jpeg';
    const name = text(request.fileName ?? `${nodeId}.jpg`, 'file name', 200);
    const up = await fetch('/api/conversation/v1/file/upload-url', {method:'POST', credentials:'include', headers:{'Content-Type':'application/json'}, body:JSON.stringify({file_name:name,mime_type:mime,file_hash:'',file_size:blob.size,is_resumable_uploaded:false})});
    const upJson = await up.json();
    if (!up.ok || upJson.code !== 0 || !upJson.data?.file_id) fail(upJson.msg || 'Upload URL request failed');
    const info = upJson.data;
    const put = await fetch(info.upload_url, {method:'PUT', body:blob, headers:{'Content-Type':mime,'x-goog-if-generation-match':'0','x-oss-forbid-overwrite':'true','cache-control':'public, max-age=86400'}});
    if (!put.ok) fail(`File upload failed: ${put.status}`);
    const confirmed = await fetch(`/api/conversation/v1/file/upload-url/${encodeURIComponent(info.file_id)}`, {method:'PUT', credentials:'include'});
    const confirmedJson = await confirmed.json();
    if (!confirmed.ok || confirmedJson.code !== 0) fail(confirmedJson.msg || 'File confirmation failed');
    const fileInfo = confirmedJson.data || {...info};
    const nextData = {...node.data, src:fileInfo.url || info.url || node.data.src, url:fileInfo.url || info.url || node.data.src, file_id:info.file_id, currentSourceFileId:info.file_id, source_file_id:info.file_id};
    if (typeof c.state.onNodesChange !== 'function') fail('Native node handler missing');
    c.state.onNodesChange([{type:'replace', id:nodeId, item:{...node, data:nextData}}]);
    await wait(300);
    const saved = await serverNodes(c.canvas,[nodeId]);
    const persisted = saved.find(n=>n.id===nodeId);
    return {status:'remote_uploaded',persisted:!!persisted && persisted.data?.file_id===info.file_id,file_id:info.file_id,url:nextData.src,node_id:nodeId};
  }

  async function uploadData(request) {
    const c = context();
    if (request.canvas !== c.canvas || c.readonly) fail('An editable current canvas ID is required');
    const nodeId = text(request.node, 'node ID', 200), node = c.state.nodes.find(n => n.id === nodeId);
    if (!node || node.type !== 'image') fail('Data upload requires an image node');
    const data = text(request.data, 'data URI', 32 * 1024 * 1024);
    const match = data.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i);
    if (!match) fail('Data must be a base64 image data URI');
    const bytes = Uint8Array.from(atob(match[2]), ch => ch.charCodeAt(0));
    const mime = match[1].toLowerCase(), name = text(request.fileName ?? `${nodeId}.webp`, 'file name', 200);
    const file = new File([bytes], name, {type:mime});
    const module = await nativePackagesModule(), upload = module.aY;
    if (typeof upload !== 'function') fail('Native upload function unavailable');
    const result = await upload(file);
    if (!result?.success || !result.fileInfo?.file_id) fail(result?.error || 'Native upload failed');
    const info = result.fileInfo, src = info.url || info.src || '';
    const nextData = {...node.data, src, url:src, file_id:info.file_id, currentSourceFileId:info.file_id, source_file_id:info.file_id};
    if (typeof c.state.onNodesChange !== 'function') fail('Native node handler missing');
    c.state.onNodesChange([{type:'replace', id:nodeId, item:{...node, data:nextData}}]);
    await wait(300);
    const saved = await serverNodes(c.canvas,[nodeId]), persisted = saved.find(n => n.id===nodeId);
    return {status:'native_uploaded',persisted:!!persisted && persisted.data?.file_id===info.file_id,
      file_id:info.file_id,url:src,node_id:nodeId,nativeResult:{success:result.success,fileInfo:info}};
  }

  async function updateNode(request) {
    const c = context();
    if (request.canvas !== c.canvas || c.readonly) fail('An editable current canvas ID is required');
    const nodeId = text(request.node, 'node ID', 200);
    const node = c.state.nodes.find(n => n.id === nodeId);
    if (!node) fail('Node not found');
    if (!request.data || typeof request.data !== 'object' || Array.isArray(request.data)) fail('Node data object required');
    const item = {...node, data:{...node.data, ...clone(request.data)}};
    c.state.onNodesChange([{type:'replace', id:nodeId, item}]);
    await wait(300);
    const saved = await serverNodes(c.canvas,[nodeId]);
    const persisted = saved.find(n=>n.id===nodeId);
    return {status:'node_updated',persisted:!!persisted && stable(persisted.data)===stable(item.data),node_id:nodeId};
  }

  async function deleteNodes(request) {
    const c=context();
    if (request.canvas!==c.canvas || c.readonly) fail('An editable current canvas ID is required');
    const ids=Array.isArray(request.nodes)?request.nodes:[];
    if (!ids.length || ids.length>100) fail('Provide 1–100 node IDs');
    const present=new Set(c.state.nodes.map(n=>n.id));
    if (!ids.every(id=>present.has(id))) fail('Node not found');
    c.state.onNodesChange(ids.map(id=>({type:'remove',id})));
    await wait(300);
    const saved=await serverNodes(c.canvas);
    return {status:'nodes_deleted',persisted:ids.every(id=>!saved.some(n=>n.id===id)),nodes:ids};
  }

  async function deleteEdges(request) {
    const c=context();
    if (request.canvas!==c.canvas || c.readonly) fail('An editable current canvas ID is required');
    const ids=Array.isArray(request.edges)?request.edges:[];
    if (!ids.length || ids.length>100) fail('Provide 1–100 edge IDs');
    const present=new Set(c.state.edges.map(e=>e.id));
    if (!ids.every(id=>present.has(id))) fail('Edge not found');
    c.state.onEdgesChange(ids.map(id=>({type:'remove',id})));
    await wait(300);
    const saved=await serverEdges(c.canvas);
    return {status:'edges_deleted',persisted:ids.every(id=>!saved.some(e=>e.id===id)),edges:ids};
  }

  async function analyzeImages(request) {
    if (!/^[a-f\d-]{36}$/i.test(request.canvas ?? '')) fail('Canvas UUID required');
    const c=context();
    if (request.canvas!==c.canvas) fail('Command targets a different canvas');
    const ids=Array.isArray(request.nodes)?request.nodes:null;
    if (!ids || !ids.length || ids.length>50) fail('Provide 1–50 image node IDs');
    const by=new Map(c.state.nodes.map(n=>[n.id,n]));
    const sample=async n=>{
      const d=n.data??{}, src=typeof d.src==='string'?d.src:'';
      const base={node_id:n.id,title:d.title??'',type:n.type,src_present:!!src,
        prompt_status:typeof d.prompt!=='string'?'missing':d.prompt.trim()?'present':'empty'};
      if (!src) return {...base,status:'no_src',visual_summary:null};
      try {
        let bitmap;
        try {
          const response=await fetch(src,{mode:'cors',credentials:'include'});
          if (!response.ok) throw new Error('http_'+response.status);
          bitmap=await createImageBitmap(await response.blob());
        } catch(fetchError) {
          // Cross-origin uploads may deny fetch while still being displayable by the app.
          const image=new Image(); image.decoding='async'; image.referrerPolicy='no-referrer';
          await new Promise((resolve,reject)=>{image.onload=resolve; image.onerror=()=>reject(fetchError); image.src=src;});
          const natural={width:image.naturalWidth,height:image.naturalHeight};
          try {
            const canvas=document.createElement('canvas'); canvas.width=Math.min(256,natural.width); canvas.height=Math.max(1,Math.round(natural.height*canvas.width/natural.width));
            canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
            // A SecurityError here means the app can display but policy blocks pixel inspection.
            canvas.getContext('2d').getImageData(0,0,1,1);
          } catch(pixelError) {
            return {...base,status:'loaded_pixels_blocked',visual_summary:{natural_width:natural.width,natural_height:natural.height,aspect_ratio:Math.round(natural.width/natural.height*1000)/1000},error:String(pixelError?.message??pixelError)};
          }
          bitmap=image;
        }
        const sourceWidth=bitmap.width||bitmap.naturalWidth, sourceHeight=bitmap.height||bitmap.naturalHeight;
        const scale=Math.min(1,256/Math.max(sourceWidth,sourceHeight));
        const w=Math.max(1,Math.round(sourceWidth*scale)),h=Math.max(1,Math.round(sourceHeight*scale));
        const canvas=document.createElement('canvas'); canvas.width=w; canvas.height=h;
        const ctx=canvas.getContext('2d',{willReadFrequently:true}); ctx.drawImage(bitmap,0,0,w,h);
        const px=ctx.getImageData(0,0,w,h).data, bins=new Array(8).fill(0), colors=[];
        let lum=0,sat=0,edge=0,count=0;
        const at=(x,y)=>((y*w+x)*4);
        for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
          const i=at(x,y),r=px[i]/255,g=px[i+1]/255,b=px[i+2]/255,a=px[i+3]/255;
          const mx=Math.max(r,g,b),mn=Math.min(r,g,b),l=(mx+mn)/2;
          lum+=0.2126*r+0.7152*g+0.0722*b; sat+=mx?((mx-mn)/mx):0; count++;
          bins[Math.min(7,Math.floor((r+g+b)/3*8))]++;
          if(x && y){const j=at(x-1,y),k=at(x,y-1); edge+=Math.abs(px[i]-px[j])+Math.abs(px[i+1]-px[j+1])+Math.abs(px[i+2]-px[j+2])+Math.abs(px[i]-px[k])+Math.abs(px[i+1]-px[k+1])+Math.abs(px[i+2]-px[k+2]);}
        }
        const dominant=bins.indexOf(Math.max(...bins));
        bitmap.close?.();
        return {...base,status:'analyzed',visual_summary:{natural_width:sourceWidth,natural_height:sourceHeight,
          aspect_ratio:Math.round(sourceWidth/sourceHeight*1000)/1000,sample_width:w,sample_height:h,
          mean_luminance:Math.round(lum/count*1000)/1000,mean_saturation:Math.round(sat/count*1000)/1000,
          edge_density:Math.round(edge/(count*6*255)*1000)/1000,brightness_band:dominant<=2?'dark':dominant>=6?'bright':'mid',
          histogram_brightness_bin:dominant}};
      } catch(e) { return {...base,status:'unreadable',error:String(e?.message??e),visual_summary:null}; }
    };
    const results=await Promise.all(ids.map(async id=>{const n=by.get(text(id,'node ID',200)); if(!n) return {node_id:id,status:'node_not_found'}; if(n.type!=='image') return {node_id:id,status:'not_image'}; return sample(n);}));
    return {canvas:c.canvas,capturedAt:new Date().toISOString(),count:results.length,results,
      method:'browser-native image decode via external harness; sampled pixels only; no canvas mutation'};
  }

  async function analyzeAssets(request) {
    if (!/^[a-f\d-]{36}$/i.test(request.canvas ?? '')) fail('Canvas UUID required');
    const c=context();
    if (request.canvas!==c.canvas) fail('Command targets a different canvas');
    const ids=Array.isArray(request.nodes)?request.nodes:null;
    if (!ids || !ids.length || ids.length>50) fail('Provide 1–50 asset node IDs');
    const expected=request.expected && typeof request.expected==='object' ? request.expected : {};
    const by=new Map(c.state.nodes.map(n=>[n.id,n]));
    const ratio=expected.aspectRatio==null ? null : (typeof expected.aspectRatio==='string' && expected.aspectRatio.includes(':')
      ? (()=>{const [w,h]=expected.aspectRatio.split(':').map(Number); return h? w/h:null;})() : Number(expected.aspectRatio));
    const close=(a,b,t=.03)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=t;
    const results=[];
    for (const id of ids) {
      const n=by.get(text(id,'node ID',200));
      if (!n) { results.push({node_id:id,status:'node_not_found',pass:false}); continue; }
      const d=n.data??{}, prompt=typeof d.prompt==='string'?d.prompt:'';
      const src=typeof d.src==='string'?d.src:'';
      const taskStatus=String(d.taskInfo?.status??d.status??'').toLowerCase();
      const refs=Array.isArray(expected.requiredPromptRefs)?expected.requiredPromptRefs:[];
      const refChecks=refs.map((ref,i)=>({source_id:ref,slot:`{{Image ${i+1}}}`,source_id_present:prompt.includes(ref),slot_present:prompt.includes(`{{Image ${i+1}}}`)}));
      const refPass=refChecks.every(x=>x.source_id_present&&x.slot_present);
      const requirePrompt=expected.requirePrompt==null ? d.type==='generate' : !!expected.requirePrompt;
      const base={node_id:n.id,title:d.title??'',type:n.type,checks:{
        src_present:!!src,file_id_present:!!(d.file_id||d.currentSourceFileId||d.source_file_id),prompt_required:requirePrompt,prompt_present:!!prompt,task_completed:taskStatus==='completed'||(!d.taskInfo&&!!src),
        prompt_references:refChecks,reference_check:refPass
      }};
      let visual=null;
      if (n.type==='image' && src) {
        try { visual=(await analyzeImages({canvas:c.canvas,nodes:[n.id]})).results?.[0]?.visual_summary??null; } catch (_) {}
      }
      const dimPass=!ratio || !visual || close(Number(visual.aspect_ratio),ratio,.04);
      const minW=expected.minWidth==null || !visual || Number(visual.natural_width)>=Number(expected.minWidth);
      const minH=expected.minHeight==null || !visual || Number(visual.natural_height)>=Number(expected.minHeight);
      const visualReadable=!src || !visual || visual.natural_width>0;
      const checks={...base.checks,aspect_ratio:ratio?{expected:ratio,actual:visual?.aspect_ratio??null,pass:dimPass}:null,
        minimum_dimensions:{min_width:expected.minWidth??null,min_height:expected.minHeight??null,actual_width:visual?.natural_width??null,actual_height:visual?.natural_height??null,pass:minW&&minH},
        visual_readable:visualReadable,visual_summary:visual};
      const failures=[];
      if (!checks.src_present) failures.push('missing_src');
      if (!checks.file_id_present) failures.push('missing_file_id');
      if (requirePrompt && !checks.prompt_present) failures.push('missing_prompt');
      if (!checks.task_completed) failures.push('task_not_completed');
      if (!refPass) failures.push('prompt_reference_mismatch');
      if (!dimPass) failures.push('aspect_ratio_mismatch');
      if (!(minW&&minH)) failures.push('below_minimum_dimensions');
      results.push({node_id:n.id,title:d.title??'',status:failures.length?'reject':'pass',pass:!failures.length,failures,checks});
    }
    return {canvas:c.canvas,capturedAt:new Date().toISOString(),count:results.length,pass:results.every(r=>r.pass),results,
      method:'external harness asset gate: source/task/prompt-reference/dimensions/visual-readability; no canvas mutation'};
  }

  async function execute(request) {
    if (!request || typeof request !== 'object') fail('JSON command required');
    if (request.op === 'info') return info();
    if (request.op === 'viewport') {
      const c=context(), s=c.state;
      if (request.canvas!==c.canvas) fail('Exact current canvas ID required');
      if (request.node) {
        if (!s.nodes.some(n=>n.id===request.node)) fail('Focus node not found');
        s.onNodesChange(s.nodes.filter(n=>n.selected || n.id===request.node).map(n=>({type:'select',id:n.id,selected:n.id===request.node})));
      }
      if (request.viewport) {
        const v=request.viewport, zoom=coordinate(v.zoom);
        if (zoom<0.1 || zoom>2 || typeof s.panZoom?.setViewport!=='function') fail('Unsupported viewport');
        await s.panZoom.setViewport({x:coordinate(v.x),y:coordinate(v.y),zoom});
        await wait(250);
      }
      return {canvas:c.canvas,transform:context().state.transform ?? null,panZoomKeys:Object.keys(s.panZoom ?? {})};
    }
    if (request.op === 'prompts') return prompts(request); // Read only; server still enforces the account's canvas ACL.
    if (request.op === 'upload_remote') return uploadRemote(request);
    if (request.op === 'upload_data') return uploadData(request);
    if (request.op === 'update_node') return updateNode(request);
    if (request.op === 'delete_nodes') return deleteNodes(request);
    if (request.op === 'delete_edges') return deleteEdges(request);
    if (request.op === 'analyze_images') return analyzeImages(request); // Read only; explicit image-analysis command.
    if (request.op === 'analyze_assets') return analyzeAssets(request); // Read only; asset acceptance gate.
    if (request.op === 'create_canvas') return createCanvas(request); // Creation is native API only; page remains on source canvas.
    if (request.canvas !== context().canvas) fail('Command targets a different canvas');
    if (request.op === 'read') return read();
    if (request.op === 'verify') return verify(request);
    if (request.op === 'adapter_info') {
      const api = await nativeReadApi();
      return {methods:Object.keys(api), assets:performance.getEntriesByType('resource').map(r=>r.name).filter(u=>/\/vendor-(?:packages|pkg-canvas)-[^/]+\.js$/.test(u)),
        declarations:Object.fromEntries(Object.entries(api).filter(([k,v])=>typeof v==='function' && /Canvas.*(?:Node|Connection)|(?:Node|Connection).*Canvas|batchOperate|createCanvas|cloneCanvas|updateCanvas/.test(k)).map(([k,v])=>[k,String(v)]))};
    }
    if (request.op === 'native_batch') {
      const c = context();
      if (request.canvas !== c.canvas || c.readonly) fail('An editable current canvas ID is required');
      if (!Array.isArray(request.nodeActions) || request.nodeActions.length > 100 || !Array.isArray(request.linkActions) || request.linkActions.length > 100) fail('Native batch limit is 100 actions each');
      const api = await nativeReadApi();
      const out = {};
      if (request.nodeActions.length) out.nodes = await api.batchOperateNodes({canvas_id:c.canvas,actions:request.nodeActions,created_by_role:'client'});
      if (request.linkActions.length) out.links = await api.batchOperateLinks({canvas_id:c.canvas,actions:request.linkActions,created_by_role:'client'});
      return {persisted:true,serverResponse:out,verifiedAt:new Date().toISOString()};
    }
    if (request.op === 'import_graph') return importGraph(request);
    if (request.op === 'connect') return connectEdges(request);
    if (request.op === 'dedupe') return dedupe(request);
    if (request.op === 'generation_info') return generationInfo(request);
    if (request.op === 'configure_generation') return configureGeneration(request);
    if (request.op === 'generate') return generate(request);
    if (request.op === 'undo') return undo(request);
    return apply(request);
  }

  let controller;
  async function connect(base, token) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) fail('Bridge must be on loopback');
    controller?.abort(); controller = new AbortController(); const signal = controller.signal;
    const send = async (path,body) => {
      const response = await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Harness-Token':token},body:JSON.stringify(body),signal});
      if (!response.ok) fail(`Bridge HTTP ${response.status}`);
      return response.json();
    };
    const initial = info(), registered = await send('/register',initial);
    console.log('TAPNOW_HARNESS_CONNECTED',registered.session,info());
    (async () => {
      while (!signal.aborted) {
        const current = info();
        if (current.canvas !== initial.canvas) fail('Canvas changed; reconnect the harness');
        const {job} = await send('/poll',{session:registered.session,info:current});
        if (!job) continue;
        let output;
        try {
          if (!['info','read','verify','adapter_info','prompts','analyze_images','analyze_assets','generation_info','create_canvas','viewport','native_batch'].includes(job.command.op)) {
            if (job.command.op === 'import_graph') prepareImport(job.command);
            else if (job.command.op === 'connect') prepareConnections(job.command);
            else if (job.command.op === 'dedupe') prepareDedupe(job.command);
            else if (job.command.op === 'generate') prepareGeneration(job.command);
            else if (job.command.op !== 'configure_generation' && job.command.op !== 'undo' && job.command.op !== 'upload_remote' && job.command.op !== 'upload_data' && job.command.op !== 'update_node' && job.command.op !== 'delete_nodes' && job.command.op !== 'delete_edges') prepare(job.command);
            await send('/checkpoint',{session:registered.session,job:job.id,snapshot:read()});
          }
          output = {ok:true,result:await execute(job.command)};
        } catch (error) {output = {ok:false,error:String(error.message ?? error)};}
        await send('/result',{session:registered.session,job:job.id,...output});
      }
    })().catch(error => {if (!signal.aborted) console.error('TAPNOW_HARNESS_DISCONNECTED',error.message);});
    return registered;
  }

  window.tapHarness?.disconnect?.();
  window.tapHarness = {version:VERSION,info,read,execute,connect,disconnect:()=>controller?.abort()};
  console.log('TAPNOW_HARNESS_READY',VERSION,info());
})();
