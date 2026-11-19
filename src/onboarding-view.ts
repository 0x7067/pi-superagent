const style = `
:root{color-scheme:light dark;font:16px system-ui,sans-serif;--back:#f8f9fc;--panel:#fff;--line:#e2e5ed;--text:#171923;--muted:#5c6478;--blue:#3454ce}
@media(prefers-color-scheme:dark){:root{--back:#14161d;--panel:#1d202a;--line:#333849;--text:#eff1fa;--muted:#aeb7ca;--blue:#879cff}}
*{box-sizing:border-box}
body{margin:0;background:var(--back);color:var(--text)}
main{max-width:650px;margin:clamp(24px,9vh,100px) auto;padding:0 20px 48px}
header{display:flex;align-items:center;gap:10px;font-size:.9rem;font-weight:650;margin-bottom:28px}
header a{color:inherit;text-decoration:none}
.mark{background:var(--text);color:var(--back);border-radius:10px;width:34px;height:34px;display:grid;place-items:center;font-weight:750}
h1{font-size:clamp(1.9rem,6vw,2.55rem);line-height:1.12;letter-spacing:-.045em;margin:0 0 12px}
h2{font-size:1.08rem;margin:0 0 10px}
p{line-height:1.55;margin:0 0 16px;color:var(--muted)}
section{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:clamp(16px,4vw,25px);margin:14px 0}
button,.button{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:42px;background:var(--blue);color:white;border:1px solid transparent;border-radius:8px;padding:8px 14px;font:inherit;font-size:.92rem;font-weight:650;cursor:pointer;text-decoration:none}
@media(prefers-color-scheme:dark){button,.button{color:#111421}}
button:disabled{opacity:.55;cursor:wait}
button.secondary{background:transparent;color:var(--text);border-color:var(--line)}
input,select{display:block;width:100%;max-width:100%;height:42px;padding:8px 10px;margin:7px 0 12px;border:1px solid var(--line);border-radius:8px;font:inherit;background:var(--back);color:var(--text)}
label{display:block;font-size:.9rem;font-weight:600}
a{color:var(--blue)}
:focus-visible{outline:2px solid var(--blue);outline-offset:3px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--line);border-radius:8px;background:var(--back);padding:12px;font-size:.82rem}
ol{display:flex;gap:20px;padding:0;list-style:none;color:var(--muted);font-size:.85rem}
ol [aria-current]{color:var(--text);font-weight:700}
ul{padding:0;list-style:none;margin:6px 0}
li a.row{display:block;border-bottom:1px solid var(--line);padding:11px 0;text-decoration:none}
li:last-child a.row{border:0}
fieldset{padding:0;border:0;min-width:0}
#status{margin-top:14px;overflow-wrap:anywhere}
#error{color:#aa2840}
@media(prefers-color-scheme:dark){#error{color:#ff91a2}}
`;

const logic = String.raw`
const root = document.querySelector('#content');
const error = document.querySelector('#error');
const id = document.body.dataset.instance;
error.textContent=new URLSearchParams(location.search).get('githubError') || '';
if(location.search) history.replaceState(null,'',location.pathname);
const base = '/api/instances' + (id ? '/' + id : '');
const el = (tag, text, attrs={}) => {
  const node = document.createElement(tag);
  if(text) node.textContent=text;
  for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
  return node;
};
const paragraph = (text) => el('p',text);
const action = (text, fn) => {
  const button = el('button',text,{type:'button'});
  button.onclick=async()=>{
    error.textContent='';
    button.disabled=true;
    try{ await fn(); }catch(cause){ error.textContent=cause.message; }
    finally { button.disabled=false; }
  };
  return button;
};
const link = (text, href, attrs={}) => {
  const url=new URL(href,location.origin);
  if(url.origin!==location.origin && url.protocol!=='https:') throw new Error('The sign-in service returned an invalid address.');
  return el('a',text,{href:url.href,...attrs});
};
const label = (name, input) => {const node=el('label',name);node.append(input);return node;};
const section = (title) => {const node=el('section');if(title)node.append(el('h2',title));return node;};
const select = (choices) => {
  const node=el('select');
  for(const choice of choices)node.append(el('option',choice.name,{value:choice.id}));
  return node;
};
async function api(path, body) {
  const response = await fetch(base + path,{
    ...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),
    cache:'no-store'
  });
  if(!response.ok){
    const data=await response.json().catch(()=>({}));
    throw new Error(data.error || 'Could not reach pi-superagent. Reload and try again.');
  }
  return response;
}
const json = async (path, body) => (await api(path,body)).json();
async function directory(){
  const {instances,repository}=await json('');
  const hasInstances=Boolean(repository) || instances.length>0;
  const card=section(hasInstances?'':'Set up your first instance');
  if(hasInstances){
    const list=el('ul');
    card.append(list);
    if(repository){
      const row=el('li');
      row.append(link(repository.name,repository.url,{class:'row'}));
      list.append(row);
    }
    for(const {id: key} of instances){
      const row=el('li'); list.append(row);
      const item=link('Loading instance…','/setup/'+key,{class:'row'});
      row.append(item);
      fetch('/api/instances/'+key+'/setup').then(r=>r.json()).then(data=>{
        item.textContent=data.github?.repository || 'Continue setup';
        if(data.finished)item.href='/i/'+key+'/chat/1';
      }).catch(()=>{item.textContent='Open instance';});
    }
  }else card.append(paragraph('Connect a repository and a model to start working in chat.'));
  let draftId;
  card.append(action('Create instance',async()=>{
    draftId ??= crypto.randomUUID();
    await json('',{id:draftId});
    location.assign('/setup/'+draftId);
  }));
  root.replaceChildren(card);
}
const repoCard = (repo) => {
  const card=section('GitHub repository');
  card.append(paragraph(repo.repository));
  return card;
};
function step(current){
  const steps=el('ol');
  for(const [key,label] of [['github','GitHub'],['inference','Inference'],['ready','Ready']])
    steps.append(el('li',label,key===current?{'aria-current':'step'}:{}));
  return steps;
}
async function githubView(github) {
  const card=section('Connect GitHub');
  root.replaceChildren(step('github'),card);
  if(github.kind==='registered'){
    card.append(paragraph('Install the App and select the repository this instance should serve.'),
      link('Install GitHub App',github.installUrl,{class:'button'}));
  }else if(github.kind==='installed'){
    card.append(paragraph('Choose one of the repositories available to the App.'));
    const {repositories}=await json('/github/repositories');
    if(!repositories.length){
      card.append(paragraph('The GitHub App has no repositories yet. Give it access in GitHub and reload this page.'));
      return;
    }
    const repositoriesSelect=select(repositories);
    card.append(label('Repository',repositoriesSelect),action('Continue with GitHub',async()=>{
      const {url}=await json('/github/authorize',{repository:Number(repositoriesSelect.value)});
      location.assign(url);
    }));
  }else{
    const organization=el('input','',{placeholder:'Leave blank for a personal repository',autocomplete:'off'});
    card.append(paragraph('Create a private GitHub App under the account that owns your repository.'),
      label('GitHub organization (optional)',organization), action('Create GitHub App',async()=>{
        const config=await json('/github/start',{organization:organization.value.trim()});
        const form=el('form','',{action:config.action,method:'POST'});
        const manifest=el('input','',{name:'manifest',type:'hidden'});
        manifest.value=config.manifest;
        form.append(manifest);
        card.append(form);
        form.submit();
      }));
  }
}
async function readLogin(response, consume){
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let pending='';
  for(;;){
    const result=await reader.read();
    pending+=decoder.decode(result.value,{stream:!result.done});
    let newline;
    while((newline=pending.indexOf('\n'))!==-1){
      const line=pending.slice(0,newline);
      pending=pending.slice(newline+1);
      if(line) consume(JSON.parse(line));
    }
    if(result.done)return;
  }
}
async function inferenceView(github) {
  const card=section('Connect inference');
  const messages=el('div','',{id:'status','aria-live':'polite'});
  const prompt=el('div');
  const models=el('div');
  root.replaceChildren(step('inference'),repoCard(github),card);
  const {providers}=await json('/providers');
  const provider=select(providers);
  const preferred=providers.find(p=>p.connected) || providers.find(p=>p.id==='opencode-go');
  if(preferred)provider.value=preferred.id;
  const controls=el('fieldset');
  card.append(controls,messages,prompt,models);
  function modelChoice(available){
    if(!available.length){models.replaceChildren();return;}
    const chooser=select(available);
    if(available.some(option=>option.id==='deepseek-v4.1-flash'))chooser.value='deepseek-v4.1-flash';
    const policy=github.policy.kind==='create'
      ? [paragraph('Finish setup adds this repository policy. If GitHub requires a pull request, you can still open chat while it waits for merge.'),el('pre',github.policy.text)]
      : [paragraph('This repository’s existing policy will be kept.')];
    models.replaceChildren(label('Model',chooser),...policy,action('Finish setup',async()=>{
      await json('/finish',{provider:provider.value,modelId:chooser.value});
      await setup();
    }));
  }
  async function showMethods(){
    const methods=select(providers.find(p=>p.id===provider.value).methods);
    controls.replaceChildren(label('Provider',provider),label('Sign-in method',methods),action('Connect provider',async()=>{
      controls.disabled=true;
      prompt.replaceChildren();messages.replaceChildren();models.replaceChildren();
      try {
        await readLogin(await api('/login/start',{provider:provider.value,method:methods.value}), event=>{
          if(event.event==='notice'){
            const detail=event.details;
            if(detail.type==='auth_url'){
              messages.append(paragraph(detail.instructions || 'Continue in your browser.'),link('Open sign-in',detail.url,{target:'_blank',rel:'noopener noreferrer',class:'button'}));
            }else if(detail.type==='device_code'){
              messages.append(paragraph('Enter this code on the provider’s sign-in page.'),el('pre',detail.userCode),link('Open sign-in',detail.verificationUri,{target:'_blank',rel:'noopener noreferrer',class:'button'}));
            }else if(detail.message){
              messages.append(paragraph(detail.message));
            }
          }else if(event.event==='prompt'){
            const detail=event.details;
            const input=detail.type==='select'?select(detail.options.map(o=>({id:o.id,name:o.label}))):el('input','',{type:detail.type==='secret'?'password':'text',placeholder:detail.placeholder || '',autocomplete:'off'});
            const form=el('form');
            const submit=el('button','Continue',{type:'submit'});
            form.append(label(detail.message,input),submit);
            form.onsubmit=async eventSubmit=>{
              eventSubmit.preventDefault();
              submit.disabled=true;
              try{
                await api('/login/answer',{flowId:event.flowId,promptId:event.promptId,answer:input.value});
                input.value='';
                if(prompt.firstChild===form)prompt.replaceChildren();
              }catch(cause){
                submit.disabled=false;
                error.textContent=cause.message;
              }
            };
            prompt.replaceChildren(form);
            input.focus();
          }else if(event.event==='complete'){
            prompt.replaceChildren();
            messages.replaceChildren(paragraph('Provider connected.'));
            modelChoice(event.models);
          }else if(event.event==='error'){
            prompt.replaceChildren();
            error.textContent=event.message;
          }
        });
      }finally{ controls.disabled=false; }
    }));
    messages.replaceChildren();
    prompt.replaceChildren();
    models.replaceChildren();
    const selected=provider.value;
    const {models: choices}=await json('/models?provider='+encodeURIComponent(selected));
    if(provider.value===selected) modelChoice(choices);
  }
  provider.onchange=()=>showMethods().catch(cause=>{error.textContent=cause.message;});
  await showMethods();
}
async function setup(){
  const {github,finished}=await json('/setup');
  if(finished){
    const card=section('Your instance is ready');
    card.append(paragraph(github.repository + ' · ' + finished.selection.modelId));
    if(finished.policyPull)card.append(paragraph('Repository work starts once the setup pull request is merged.'),el('p'));
    if(finished.policyPull)card.lastChild.append(link('View setup pull request',finished.policyPull));
    card.append(link('Open chat','/i/'+id+'/chat/1',{class:'button'}));
    root.replaceChildren(step('ready'),card);
  } else if(github.kind==='connected') {
    await inferenceView(github);
  } else {
    await githubView(github);
  }
}
(id ? setup() : directory()).catch(cause=>{root.replaceChildren();error.textContent=cause.message;});
`;

function page(title: string, instance = ""): Response {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · pi-superagent</title><style nonce="${nonce}">${style}</style></head>
<body data-instance="${instance}"><main>
<header><span class="mark" aria-hidden="true">π</span><a href="/setup">pi-superagent</a></header>
<h1>${title}</h1>
<div id="content"><p>Loading…</p></div><p id="error" role="alert"></p>
</main><script nonce="${nonce}">${logic}</script></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

export const instanceDirectoryPage = (): Response => page("Your instances");
export const instanceSetupPage = (instance: string): Response =>
  page("Set up your instance", instance);
