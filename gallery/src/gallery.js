const { shared, possibilities: UC } = JSON.parse(document.getElementById("data").textContent);
const { CRED, PLACES, WHO, AGENT, GROUP, CAPS, STATUS_DEF, WHY, REPO_DIR, repoUrl, START_HERE, START_HERE_WHY } = shared;

// ---------- surfaces (the scripted demo frames) ----------
function surfaceHTML(f){
 const beats=f.beats.map(b=>`<div class="beat">${b}</div>`).join("");
 if(f.surface==="wp") return `<div class="surface s-wp"><div class="wpside"><div>Dashboard</div><div>Posts</div><div class="cur">Media</div><div>Pages</div><div>Comments</div><div>Settings</div></div><div class="wpmain">${beats}</div></div>`;
 if(f.surface==="term") return `<div class="surface s-term">${beats}</div>`;
 if(f.surface==="phone") return `<div class="surface s-phone"><div class="phone">${beats}</div></div>`;
 if(f.surface==="slack") return `<div class="surface s-slack"><div class="ss"><b>Alpine Outfitters</b><br><br># general<br><b># ask-the-site</b><br># sales</div><div class="sm">${beats}</div></div>`;
 if(f.surface==="editor") return `<div class="surface s-editor"><div class="etop">Page · Draft<span class="pub">Submit for review</span></div><div class="ebody">${beats}</div></div>`;
 return "";
}

// ---------- the demo player (scripted, not live) ----------
const reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
function makeStage(host,uc){
 const n=uc.demo.length;
 host.innerHTML=`<div class="stage"><div class="stagebar"><button type="button" class="play">Pause</button><button type="button" class="ghost back">Back</button><button type="button" class="ghost next">Next</button><div class="segs">${uc.demo.map((_,i)=>`<button type="button" class="seg" aria-label="Step ${i+1} of ${n}"><i></i></button>`).join("")}</div></div><div class="screen" aria-hidden="true"></div><div class="caption" aria-live="off"></div></div>`;
 const screen=host.querySelector(".screen"),cap=host.querySelector(".caption"),segs=[...host.querySelectorAll(".segs i")],play=host.querySelector(".play");
 let fi=0,bi=0,timer=null,paused=false;
 function showFrame(){screen.innerHTML=surfaceHTML(uc.demo[fi]);cap.innerHTML=uc.demo[fi].cap;bi=0;
  host.querySelectorAll(".seg").forEach((b,i)=>i===fi?b.setAttribute("aria-current","step"):b.removeAttribute("aria-current"));segs.forEach((s,i)=>s.style.width=i<fi?"100%":"0");
  if(reduce){screen.querySelectorAll(".beat").forEach(b=>b.classList.add("in"));segs[fi].style.width="100%";}}
 function tick(){if(paused)return;const beats=screen.querySelectorAll(".beat");
  if(!reduce&&bi<beats.length){beats[bi].classList.add("in");bi++;segs[fi].style.width=(bi/beats.length*100)+"%";timer=setTimeout(tick,bi===1?500:900);return;}
  if(fi<n-1){timer=setTimeout(()=>{fi++;showFrame();tick();},reduce?4000:2200);}else{play.textContent="Play again";paused=true;}}
 function go(i){clearTimeout(timer);fi=Math.max(0,Math.min(n-1,i));cap.setAttribute("aria-live","polite");showFrame();
  if(play.textContent==="Play again"){play.textContent="Play";paused=true;}
  if(paused){screen.querySelectorAll(".beat").forEach(b=>b.classList.add("in"));segs[fi].style.width="100%";}else tick();}
 play.onclick=()=>{if(play.textContent==="Play again"){paused=false;play.textContent="Pause";go(0);return;}paused=!paused;play.textContent=paused?"Play":"Pause";if(!paused)tick();else clearTimeout(timer);};
 host.querySelector(".back").onclick=()=>go(fi-1);
 host.querySelector(".next").onclick=()=>go(fi+1);
 host.querySelectorAll(".seg").forEach((b,i)=>b.onclick=()=>go(i));
 showFrame();tick();
 return ()=>clearTimeout(timer);
}

// ---------- shared pieces ----------
// Content strings are escaped. Demo beats and captions are trusted HTML by design.
const ESC={"&":"\u0026amp;","<":"\u0026lt;",">":"\u0026gt;",'"':"\u0026quot;","'":"\u0026#39;"};
const esc=s=>String(s).replace(/[&<>"']/g,c=>ESC[c]);
const credTag=(c,sm)=>`<span class="cred ${esc(c)}${sm?" sm":""}">${esc(sm?CRED[c].mini:CRED[c].short)}</span>`;
const credFor=(u,p)=>(u.credBy&&u.credBy[p])||u.creds;
const runsList=(u,head)=>`<dl class="runs">${head?`<div class="rh" aria-hidden="true"><span>Build it as</span><span>It needs</span></div>`:""}${u.places.map(p=>`<div><dt>${esc(PLACES[p])}</dt><dd><span class="sr">needs </span>${credFor(u,p).map(c=>credTag(c)).join(`<span class="and">and</span>`)}</dd></div>`).join("")}</dl>`;
function agNames(u,f){return u.agentic.filter(a=>AGENT[a[0]].by===f).map(a=>esc(AGENT[a[0]].name)).join(", ")||"None"}
function peek(uc){const f=uc.demo[0];return surfaceHTML(f).replace(/class="beat"/g,'class="beat in"');}

// ---------- Showroom ----------
function buildCredKey(){
 document.getElementById("credkey").insertAdjacentHTML("beforeend",Object.keys(CRED).map(c=>`<p>${credTag(c)}</p><p>${esc(CRED[c].how)}</p>`).join(""));
}
function buildFilters(){
 const fw=document.getElementById("f-who"),fp=document.getElementById("f-place");
 Object.entries(WHO).forEach(([k,v])=>fw.insertAdjacentHTML("beforeend",`<label><input type="checkbox" value="${esc(k)}" checked> ${esc(v)}</label>`));
 Object.entries(PLACES).forEach(([k,v])=>fp.insertAdjacentHTML("beforeend",`<label><input type="checkbox" value="${esc(k)}" checked> ${esc(v)}</label>`));
 const fa=document.getElementById("f-ag");
 fa.insertAdjacentHTML("beforeend",`<label><input type="radio" name="ag" value="" checked> Any</label>`);
 ["api","app"].forEach(f=>{
  fa.insertAdjacentHTML("beforeend",`<p class="agsub ${f}">${esc(GROUP[f].head)}</p>`);
  Object.entries(AGENT).filter(([k,v])=>v.by===f).forEach(([k,v])=>fa.insertAdjacentHTML("beforeend",`<label><input type="radio" name="ag" value="${esc(k)}"> ${esc(v.name)}</label>`));
 });
 document.querySelectorAll(".filters input").forEach(i=>i.onchange=renderTiles);
}
function renderTiles(){
 const who=[...document.querySelectorAll("#f-who input:checked")].map(i=>i.value),pl=[...document.querySelectorAll("#f-place input:checked")].map(i=>i.value);
 const ag=(document.querySelector("#f-ag input:checked")||{}).value;
 const list=UC.filter(u=>(!ag||u.agentic.some(a=>a[0]===ag))).filter(u=>u.who.some(w=>who.includes(w))&&u.places.some(p=>pl.includes(p)));
 document.getElementById("tiles").innerHTML=list.map(u=>`<article class="tile" data-id="${esc(u.id)}"><div class="peek" aria-hidden="true">${peek(u)}</div><div class="tb">${u.id===START_HERE?`<span class="starthere">Start here</span>`:""}<h2><button class="open" type="button">${esc(u.title)}</button></h2><p>${esc(u.short)}</p><p class="agline"><b>${esc(GROUP.api.short)}:</b> ${agNames(u,"api")}<br><b>${esc(GROUP.app.short)}:</b> ${agNames(u,"app")}</p>${runsList(u,true)}</div></article>`).join("");
 document.getElementById("tiles-empty").hidden=list.length>0;
 document.querySelectorAll(".tile .open").forEach(b=>b.onclick=()=>openPossibility(b.closest(".tile").dataset.id));
 setCount(`${list.length} ${list.length===1?"possibility":"possibilities"} shown`);
 renderTiles.done=true;
}
// The count is written silently the first time, then becomes a live region. Later it is rewritten only when the text changes.
function setCount(text){
 const el=document.getElementById("count");
 if(el.textContent!==text)el.textContent=text;
 if(!el.hasAttribute("aria-live")){el.setAttribute("role","status");el.setAttribute("aria-live","polite");}
}

// ---------- the possibility page ----------
const askRef=w=>`<span class="askref">${w[0]==="Check"?"Untested":"Known limit"}</span>`;
const whyFor=(u,p)=>{const c=credFor(u,p);if(p==="script")return c.includes("signin")?WHY.script:"Runs on a laptop or a schedule, with an API key kept in an env var.";if(p==="node"&&c.includes("signin"))return "A person signs in once and your server keeps their token fresh; the API key covers the REST calls.";return WHY[p];};
function agItem([k,how]){return `<li><span class="agname">${esc(AGENT[k].name)}</span><span class="how">${esc(how)}</span>${AGENT[k].src?`<span class="how src">Comes from: ${esc(AGENT[k].src)}</span>`:""}</li>`}
function agBox(uc){return ["api","app"].map(f=>{const l=uc.agentic.filter(a=>AGENT[a[0]].by===f);return `<div class="aggroup ${f}"><h4>${esc(GROUP[f].head)}</h4>${l.length?`<ul class="ag">${l.map(agItem).join("")}</ul>`:`<p class="agnone">${esc(GROUP[f].none)}</p>`}</div>`}).join("")}
function copyText(text,btn){const label=btn.dataset.label||(btn.dataset.label=btn.textContent);
 (navigator.clipboard?navigator.clipboard.writeText(text):Promise.reject()).then(()=>{btn.textContent="Copied";setTimeout(()=>btn.textContent=label,1600);},()=>{btn.textContent="Copy failed";setTimeout(()=>btn.textContent=label,1600);});}
const setInert=on=>[...document.body.children].forEach(el=>{if(el.id!=="sheet"&&el.tagName!=="SCRIPT")el.inert=on;});
const cloneLine=()=>repoUrl?`git clone ${repoUrl}`:null;
const releaseUrl=repoUrl?`${repoUrl.replace(/\.git$/,"")}/releases/latest`:null;
// ADR 0001 Amendment 5: a plugin installs from its release zip.
const installLine=(uc,p)=>{const zip=uc.zips&&uc.zips[p];return zip&&releaseUrl?`<p class="install"><b>Install it:</b> download <code>${esc(zip)}</code> from the <a href="${esc(releaseUrl)}" target="_blank" rel="noopener">latest release</a>, then in wp-admin choose Plugins > Add New Plugin > Upload Plugin.</p>`:"";};
// ADR 0001 Amendment 7: a place whose folder has a check.mjs says how to run it.
const setupLine=(uc,p)=>{const ck=uc.checks&&uc.checks[p];if(!ck)return "";const first=ck.env?`copy <code>.env.example</code> to <code>.env</code> and fill it in, then from`:"from";return `<div class="setup"><p><b>Check your setup:</b> ${first} <code>${esc(ck.folder)}</code>, run <code>${esc(ck.command)}</code>. It only reads and spends no credits.</p><button type="button" class="btn sm" data-cmd="${esc(ck.command)}">Copy</button></div>`;};
let stopStage=null,lastFocus=null,pMode="call";
const FOCUSABLE='button:not([disabled]),a[href],summary,input:not([disabled]),[tabindex]:not([tabindex="-1"])';
// ADR 0001 Amendment 8: the route to WP Engine AI, what it replaces, and where the code hands off.
const ARR=`<span class="arr" aria-hidden="true">→</span>`;
function routeBlock(uc,p){
 const c=uc.connections&&uc.connections[p];if(!c)return "";
 const chips=[...c.front.map(t=>`<span class="chip ext" role="listitem">${esc(t)}</span>`),
  `<span class="chip you" role="listitem">Your code <code>${esc(c.file.slice(c.file.lastIndexOf("/")+1))}</code></span>`,
  ...c.via.map(t=>`<span class="chip via" role="listitem">${esc(t)}</span>`),
  `<span class="chip wpe" role="listitem">WP Engine AI</span>`];
 // One row per capability, in first-use order (connections.without), with that capability's handoffs beside its "without" line.
 const step=(n,t,conn)=>`<div class="step"><span class="n${conn?" c":""}"${conn?' aria-hidden="true"':""}>${esc(n)}</span><span class="t">${esc(t)}</span></div>`;
 const rows=c.without.map(w=>{const site=w.cap==="site";
  const steps=site?step("\u2192","takes each request through this site's own WP Engine connection",true):c.handoffs.filter(h=>h.cap===w.cap).map(h=>step(String(h.n),h.text)).join("");
  return `<tr><td class="does"><span class="cap">${esc(site?"The site's connection":CAPS[w.cap]||w.cap)}</span>${steps}</td><td class="inst"><span class="lbl">Without it: </span><span class="w">${esc(w.text)}</span></td></tr>`;}).join("");
 return `<div class="valrow"><div class="route" role="list" aria-label="The route to WP Engine AI">${chips.join(ARR)}</div><table class="pair"><thead><tr><th class="w" scope="col">WP Engine AI does</th><th class="o" scope="col">Without it, you'd set up</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
// Marker comments become labelled rows with their number; the line each one is about is highlighted.
function codeHtml(c,conn){
 if(!conn)return esc(c.text);
 const rows=new Map(conn.handoffs.map(h=>[h.markerLine,h])),hl=new Set(conn.handoffs.map(h=>h.line)),xrow=new Set();
 for(const e of conn.exits)if(e.file===c.path){xrow.add(e.markerLine);hl.add(e.line);}
 return c.text.split("\n").map((l,i)=>{const n=i+1,h=rows.get(n);
  if(h)return `<span class="hrow" data-l="${n}"><span class="badge" aria-hidden="true">${h.n}</span>${esc(l)}</span>`;
  if(xrow.has(n))return `<span class="xrow" data-l="${n}">${esc(l)}</span>`;
  return hl.has(n)?`<span class="hl" data-l="${n}">${esc(l)}</span>`:esc(l);}).join("\n");
}
const exitLines=(uc,p)=>{const c=uc.connections&&uc.connections[p];return c?c.exits.map(e=>`<p class="exitline">The request leaves in <code>${esc(e.file)}</code> line ${e.line}: <code>${esc(e.code)}</code></p>`).join(""):"";};
function codeBlock(uc,p){
 const c=uc.code[p];
 if(!c)return "";
 const label=c.illustrative?"Illustrative: not in the repo":`In the repo: ${c.path}`;
 // A file that imports its siblings cannot run on its own.
 const usesSiblings=!c.illustrative&&c.path&&/\b(?:from|import)\s*\(?\s*['"]\.{1,2}\//.test(c.text);
 const note=usesSiblings?`<p class="codenote">${esc(`This file uses other files in ${c.path.slice(0,c.path.lastIndexOf("/"))}/. To run it, get the whole folder.`)}</p>`:"";
 return `<p class="codelabel">${esc(label)}</p><div class="codewrap"><button type="button" class="btn sm copycode" data-place="${esc(p)}">Copy code</button><pre tabindex="0"><code>${codeHtml(c,uc.connections&&uc.connections[p])}</code></pre></div>${exitLines(uc,p)}${note}`;
}
function openPossibility(id){
 const uc=UC.find(u=>u.id===id);if(!uc)return;
 lastFocus=document.querySelector(`.tile[data-id="${CSS.escape(id)}"] .open`)||document.activeElement;
 const body=document.getElementById("p-body"),ask=uc.ifAsk,wall=uc.walls[0];
 const clone=cloneLine();
 body.innerHTML=`<div class="ph"><h2 id="p-title">${esc(uc.title)}</h2><p class="short">${esc(uc.short)}</p>
  <div class="row">${uc.who.map(w=>`<span class="who">${esc(WHO[w])}</span>`).join(" ")}<span class="status ${uc.status==="Needs a check"?"verify":""}">${esc(uc.status)}</span><span class="statusdef">${esc(STATUS_DEF[uc.status]||"")}</span></div></div>
 <div class="modes" role="group" aria-label="View"><button type="button" aria-pressed="true" data-m="call">Overview</button><button type="button" aria-pressed="false" data-m="build">Build it</button></div>
 <div id="m-call">
  <div id="p-stage"></div>
  <div class="callrow">
   <section class="saycard" aria-label="In one sentence"><p class="sayline">${esc(uc.say)}</p><div class="sayfoot"><span>In one sentence.</span><button type="button" class="btn sm" data-copy="say">Copy</button></div></section>
   <section class="askcard"><h3>Good to know</h3>${ask?`<p class="q">${esc(ask[0])}</p><p>${esc(ask[1])} ${wall?askRef(wall):""}</p>`:`<p>No known limits.</p>`}
    <p class="ways">Ways to build it: ${uc.places.map(p=>esc(PLACES[p])).join(", ")}. Code in <code>${esc(uc.repoDir)}/</code>. ${uc.id===START_HERE?`<span class="startwhy">Start here. ${esc(START_HERE_WHY)}</span> `:""}<button type="button" class="linkbtn" data-m="build">See how to build it</button></p></section>
  </div>
 </div>
 <div id="m-build" hidden>
  <section class="repo" aria-label="Code repository">
   <div class="repohead"><span class="reponame">${esc(uc.repoDir)}/</span></div>
   <p class="repowhat">One folder for each way to build it.</p>
   <div class="repofolders">${uc.places.map(p=>`<code>${esc(uc.repoDir)}/${esc(REPO_DIR[p])}</code>`).join("")}</div>
   <div class="clone">${clone?`<code>${esc(clone)}</code><button type="button" class="btn sm" data-copy="clone">Copy</button>`:`<code>No public repository</code>`}</div>
  </section>
  <div class="bgrid">
   <div class="places">${uc.places.map((p,i)=>`<details class="place-d" ${i===0?"open":""}><summary><span class="pname">${esc(PLACES[p])}</span><span class="pneeds"><span class="sr">needs </span>${credFor(uc,p).map(c=>credTag(c)).join(`<span class="and">and</span>`)}</span></summary>
    <div class="pbody"><p class="inrepo">${uc.code[p]&&!uc.code[p].illustrative?"Lives in":"Would live in"}: <code>${esc(uc.repoDir)}/${esc(REPO_DIR[p])}</code></p>${setupLine(uc,p)}<p class="why">${esc(whyFor(uc,p))}</p>${routeBlock(uc,p)}${installLine(uc,p)}
     ${credFor(uc,p).map(c=>`<p class="credhow">${credTag(c)} ${CRED[c].name!==CRED[c].short?`<b>Technically a ${esc(CRED[c].name.toLowerCase())}.</b> `:""}${esc(CRED[c].how)}</p>`).join("")}
     ${codeBlock(uc,p)}</div></details>`).join("")}</div>
   <div class="side">
    <section class="box"><h3>Agentic capabilities it uses</h3>${agBox(uc)}<p class="feat"><b>API features:</b> ${uc.caps.map(c=>`<span class="ftag">${esc(CAPS[c])}</span>`).join(" ")}</p></section>
    ${uc.walls.length?`<section class="box"><h3>Known limits</h3><ul class="walls">${uc.walls.map(w=>`<li>${esc(w[1])} ${askRef(w)}</li>`).join("")}</ul></section>`:""}
   </div>
  </div>
 </div>`;
 const setMode=m=>{pMode=m;body.querySelector("#m-call").hidden=m!=="call";body.querySelector("#m-build").hidden=m!=="build";body.querySelectorAll(".modes button").forEach(b=>b.setAttribute("aria-pressed",b.dataset.m===m));
  // The demo is not visible in Build it, so stop it. It stays paused on return.
  const pb=body.querySelector(".play");if(m==="build"&&pb&&pb.textContent==="Pause")pb.click();};
 body.querySelectorAll("[data-m]").forEach(b=>b.onclick=()=>{setMode(b.dataset.m);if(b.classList.contains("linkbtn"))body.querySelector('.modes [data-m="build"]').focus();});
 body.querySelector('[data-copy="say"]').onclick=e=>copyText(uc.say,e.currentTarget);
 const cb=body.querySelector('[data-copy="clone"]');if(cb)cb.onclick=e=>copyText(clone,e.currentTarget);
 // Copy the file as it is in the repo, not the decorated page text.
 body.querySelectorAll(".copycode").forEach(b=>b.onclick=()=>copyText(uc.code[b.dataset.place].text,b));
 body.querySelectorAll(".setup [data-cmd]").forEach(b=>b.onclick=()=>copyText(b.dataset.cmd,b));
 setMode("call");
 const sheet=document.getElementById("sheet");
 sheet.classList.add("on");sheet.scrollTop=0;document.body.style.overflow="hidden";setInert(true);
 stopStage=makeStage(document.getElementById("p-stage"),uc);
 document.getElementById("p-close").focus();
}
function closePossibility(){
 const sheet=document.getElementById("sheet");
 if(!sheet.classList.contains("on"))return;
 sheet.classList.remove("on");document.body.style.overflow="";setInert(false);
 stopStage&&stopStage();stopStage=null;
 document.getElementById("p-body").innerHTML="";
 lastFocus&&lastFocus.focus();
}
document.getElementById("p-close").onclick=closePossibility;
document.getElementById("sheet").addEventListener("click",e=>{if(e.target.id==="sheet")closePossibility();});
document.addEventListener("keydown",e=>{
 const sheet=document.getElementById("sheet");
 if(!sheet.classList.contains("on"))return;
 if(e.key==="Escape"){closePossibility();return;}
 if(e.key==="Tab"){
  const els=[...sheet.querySelectorAll(FOCUSABLE)].filter(el=>el.offsetParent!==null||el===document.activeElement);
  if(!els.length)return;
  const first=els[0],last=els[els.length-1],a=document.activeElement;
  if(!sheet.contains(a)){e.preventDefault();first.focus();}
  else if(e.shiftKey&&a===first){e.preventDefault();last.focus();}
  else if(!e.shiftKey&&a===last){e.preventDefault();first.focus();}
 }
});

buildCredKey();buildFilters();renderTiles();
