import { onboardingStyle } from "./onboarding-style.ts";

const logic = String.raw`
const root = document.querySelector('#content');
const error = document.querySelector('#error');
const heroActions = document.querySelector('#hero-actions');
const progress = document.querySelector('#setup-progress');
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
function showError(message){
  error.textContent=message;
  if(error.getBoundingClientRect().bottom<0)error.scrollIntoView({block:'nearest'});
}
const action = (text, fn) => {
  const button = el('button',text,{type:'button'});
  button.onclick=async()=>{
    error.textContent='';
    button.disabled=true;
    button.setAttribute("aria-busy","true");
    try{ await fn(); }catch(cause){ showError(cause.message); }
    finally { button.disabled=false; button.removeAttribute("aria-busy"); }
  };
  return button;
};
const link = (text, href, attrs={}) => {
  const url=new URL(href,location.origin);
  if(url.origin!==location.origin && url.protocol!=='https:') throw new Error('The sign-in service returned an invalid address.');
  return el('a',text,{href:url.href,...attrs});
};
const label = (name, input) => {const node=el('label',name);node.append(input);return node;};
const section = (title) => {const node=el('section','',{class:'panel'});if(title)node.append(el('h2',title));return node;};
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
  const card=el('section','',{class:'directory','aria-labelledby':'repositories-title'});
  card.append(el('h2','Repositories',{id:'repositories-title'}));
  if(hasInstances){
    const list=el('ul');
    card.append(list);
    function row(name,url){
      const item=link('',url,{class:'row'});
      const label=el('span',name,{class:'row-label'});
      const status=el('span','',{class:'row-status',hidden:''});
      const summary=el('span');
      summary.append(label,status);
      const entry=el('li');
      item.append(summary);
      entry.append(item);
      list.append(entry);
      return {item,label,status};
    }
    if(repository)row(repository.name,repository.url);
    for(const {id: key} of instances){
      const {item,label,status}=row('Loading instance…','/setup/'+key);
      fetch('/api/instances/'+key+'/setup').then(r=>r.json()).then(data=>{
        label.textContent=data.github?.repository || 'Continue setup';
        if(data.finished)item.href='/i/'+key+'/chat/1';
        else if(data.github?.repository){
          status.textContent='Setup in progress';
          status.hidden=false;
        }
      }).catch(()=>{label.textContent='Open instance';});
    }
  }else card.append(paragraph('Connect a repository and a model to start working in chat.'));
  let draftId;
  heroActions.replaceChildren(action('Create instance',async()=>{
    draftId ??= crypto.randomUUID();
    await json('',{id:draftId});
    location.assign('/setup/'+draftId);
  }));
  root.replaceChildren(card);
}

function definition(label,value){
  const item=el('div');
  item.append(el('dt',label),el('dd',value));
  return item;
}
function wizard(current,card,repository){
  const rail=el('nav','',{class:'rail','aria-label':'Setup progress'});
  const stepNames=[['github','GitHub'],['inference','Inference'],['ready','Ready']];
  const currentIndex=stepNames.findIndex(([key])=>key===current);
  const steps=el('ol');
  for(const [position,[key,label]] of stepNames.entries()){
    const attrs=key===current?{'aria-current':'step'}:position<currentIndex?{'data-complete':''}:{};
    const step=el('li','',attrs);
    step.append(el('span',String(position+1),{class:'checkpoint','aria-hidden':'true'}),el('span',label));
    steps.append(step);
  }
  rail.append(steps);
  progress.replaceChildren(rail);
  if(repository){
    const context=el('dl','',{class:'connection'});
    context.append(definition('GitHub repository',repository));
    card.append(context);
  }
  root.replaceChildren(card);
}
async function githubView(github) {
  const card=section('Connect GitHub');
  wizard('github',card);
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
    const organization=el('input','',{autocomplete:'off','aria-describedby':'organization-help'});
    card.append(paragraph('Create a private GitHub App under the account that owns your repository.'),
      label('GitHub organization (optional)',organization),
      el('p','Leave blank for a personal repository.',{id:'organization-help',class:'field-help'}),
      action('Create GitHub App',async()=>{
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
  const prompt=el('div','',{class:'provider-prompt'});
  const models=el('div','',{class:'model-choice'});
  wizard('inference',card,github.repository);
  const {providers}=await json('/providers');
  const provider=select(providers);
  const preferred=providers.find(p=>p.connected) || providers.find(p=>p.id==='opencode-go');
  if(preferred)provider.value=preferred.id;
  const controls=el('fieldset','',{class:'provider-controls'});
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
    function showConnected(available,justConnected=false){
      if(available.length){
        if(justConnected)messages.replaceChildren(paragraph('Provider connected.'));
        connect.classList.add('secondary');
        connect.textContent='Change credentials';
      }
      modelChoice(available);
    }
    const connect=action('Connect provider',async()=>{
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
                showError(cause.message);
              }
            };
            prompt.replaceChildren(form);
            input.focus();
          }else if(event.event==='complete'){
            prompt.replaceChildren();
            showConnected(event.models,true);
          }else if(event.event==='error'){
            prompt.replaceChildren();
            showError(event.message);
          }
        });
      }finally{ controls.disabled=false; }
    });
    controls.replaceChildren(label('Provider',provider),label('Sign-in method',methods),connect);
    messages.replaceChildren();
    prompt.replaceChildren();
    models.replaceChildren();
    const selected=provider.value;
    const {models: choices}=await json('/models?provider='+encodeURIComponent(selected));
    if(provider.value===selected) showConnected(choices);
  }
  provider.onchange=()=>showMethods().catch(cause=>showError(cause.message));
  await showMethods();
}
async function setup(){
  const {github,finished}=await json('/setup');
  if(finished){
    const card=section('Your instance is ready');
    const details=el('dl','',{class:'ready-details'});
    details.append(definition('Repository',github.repository),definition('Model',finished.selection.modelId));
    card.append(details);
    if(finished.policyPull){
      const note=paragraph('Repository work starts once the setup pull request is merged.');
      note.append(' ',link('View setup pull request',finished.policyPull));
      card.append(note);
    }
    card.append(link('Open chat','/i/'+id+'/chat/1',{class:'button'}));
    wizard('ready',card);
  } else if(github.kind==='connected') {
    await inferenceView(github);
  } else {
    await githubView(github);
  }
}
const load = id ? setup : directory;
function retry(cause){
  showError(cause.message);
  root.replaceChildren(action('Try again',async()=>load().catch(retry)));
}
load().catch(retry);
`;

function page(title: string, instance = ""): Response {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Open a repository chat or set up a new pi-superagent instance.">
<title>${title} · pi-superagent</title><style nonce="${nonce}">${onboardingStyle}</style></head>
<body data-instance="${instance}" data-screen="${instance === "" ? "directory" : "setup"}"><main>
<header><a class="brand" href="/setup"><span class="mark" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="M3 6h14M7 6v8m6-8v6a2 2 0 0 0 2 2h1" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span>pi-superagent</a></header>
<div class="layout">
<div class="page-heading">
<h1>${title}</h1>${instance === "" ? "<p>Open a repository chat or set up a new instance.</p>" : ""}
<div id="hero-actions"></div><div id="setup-progress"></div>
</div>
<div><p id="error" role="alert"></p><div id="content"><p>Loading…</p></div></div>
</div>
</main><script nonce="${nonce}">${logic}</script></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; font-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

export const instanceDirectoryPage = (): Response => page("Your instances");
export const instanceSetupPage = (instance: string): Response =>
  page("Set up your instance", instance);
