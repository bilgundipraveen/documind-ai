import { useState, useEffect, useRef } from "react";
import "./AdminDashboard.css";

const PAGE_SIZE = 20;
const number = value => Number(value ?? 0).toLocaleString();
const dateTime = value => value ? new Date(value).toLocaleString() : "—";
const bytes = value => {
  if (value == null) return "—";
  let n = Number(value), index = 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  while (n >= 1024 && index < units.length - 1) { n /= 1024; index++; }
  return `${n.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};
const sections = [
  ["overview", "Overview", "▦"],
  ["users", "Accounts", "◎"],
  ["audit", "Audit history", "▤"],
  ["system", "System & storage", "◉"],
];
const metrics = [
  ["documents", "Document records"], ["registrations", "Registrations"],
  ["guests", "Guest accounts"], ["assistant_messages", "AI replies"],
];

function Stat({label, value, detail, icon}) {
  return <article className="dm-stat"><div className="dm-stat-head"><span>{label}</span><span aria-hidden="true" className="dm-stat-symbol">{icon}</span></div><strong>{value}</strong><small>{detail}</small></article>;
}

function Pagination({total, offset, onChange, disabled}) {
  return <div className="dm-pagination"><span>{total ? `${number(offset + 1)}–${number(Math.min(offset + PAGE_SIZE,total))} of ${number(total)}` : "0 results"}</span><div><button disabled={disabled || offset === 0} onClick={()=>onChange(Math.max(0,offset-PAGE_SIZE))}>Previous</button><button disabled={disabled || offset+PAGE_SIZE>=total} onClick={()=>onChange(offset+PAGE_SIZE)}>Next</button></div></div>;
}

function ActivityChart({activity, metric, onMetricChange, days, onDaysChange, disabled}) {
  const data = activity?.points || [];
  const max = Math.max(1,...data.map(row=>Number(row[metric] || 0)));
  return <section className="dm-panel dm-activity">
    <div className="dm-panel-heading"><div><h2>Activity</h2><p>Daily counts of records currently stored, grouped by UTC date.</p></div><div className="dm-controls"><select aria-label="Activity metric" value={metric} onChange={e=>onMetricChange(e.target.value)}>{metrics.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select><select aria-label="Date range" disabled={disabled} value={days} onChange={e=>onDaysChange(Number(e.target.value))}>{[7,14,30].map(n=><option key={n} value={n}>{n} days</option>)}</select></div></div>
    <div className="dm-chart-summary"><strong>{number(data.reduce((sum,row)=>sum+Number(row[metric]||0),0))}</strong><span>{metrics.find(([id])=>id===metric)?.[1]} in period</span></div>
    <div className="dm-chart" role="img" aria-label={`${metrics.find(([id])=>id===metric)?.[1]} grouped by day. Exact values in data table below.`}>
      {data.map(row=><div className="dm-chart-column" key={row.date} title={`${row.date}: ${row[metric]}`}><div className="dm-bar-slot"><div className="dm-bar" style={{height:`${row[metric] / max * 100}%`, minHeight:row[metric]?4:0}}/></div><span>{row.date.slice(8)}</span></div>)}
    </div>
    <details className="dm-details"><summary>View exact daily counts</summary><div className="dm-table-wrap"><table><thead><tr><th>Date (UTC)</th><th>Registrations</th><th>Guests</th><th>Documents</th><th>AI replies</th></tr></thead><tbody>{data.map(row=><tr key={row.date}><td>{row.date}</td><td>{number(row.registrations)}</td><td>{number(row.guests)}</td><td>{number(row.documents)}</td><td>{number(row.assistant_messages)}</td></tr>)}</tbody></table></div></details>
  </section>;
}

export default function AdminDashboard({token,user,baseURL,onLogout,onExpired,onOpenStudio}) {
  const [view,setView]=useState("overview");
  const [data,setData]=useState(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [revision,setRevision]=useState(0);
  const [days,setDays]=useState(14);
  const [metric,setMetric]=useState("documents");
  const [search,setSearch]=useState("");
  const [applied,setApplied]=useState("");
  const [role,setRole]=useState("all");
  const [status,setStatus]=useState("all");
  const [offset,setOffset]=useState(0);
  const [mutating,setMutating]=useState(false);
  const [signingOut,setSigningOut]=useState(false);
  const [confirmed,setConfirmed]=useState(null);
  const lock=useRef(false);
  const confirmTrigger=useRef(null);
  const expiredRef=useRef(onExpired); expiredRef.current=onExpired;

  async function request(path, options={}) {
    const c=new AbortController();
    const cancel=()=>c.abort();
    if(options.signal?.aborted)c.abort();
    else options.signal?.addEventListener("abort",cancel,{once:true});
    const deadline=setTimeout(cancel,30000);
    try {
    const response=await fetch(`${baseURL}/admin${path}`,{
      ...options, signal:c.signal, cache:"no-store",
      headers:{Authorization:`Bearer ${token}`,...(options.body?{"Content-Type":"application/json"}:{})},
    });
    const body=await response.json().catch(()=>null);
    if (response.status===401) { expiredRef.current(); throw new Error("Session expired."); }
    if (!response.ok) throw new Error(typeof body?.detail==="string"?body.detail:`Request failed (${response.status}).`);
    if (!body) throw new Error("The server returned an empty response.");
    return body;
    } catch(e) {
      if(c.signal.aborted&&!options.signal?.aborted)throw new Error("Request timed out. Refresh and try again.");
      throw e;
    } finally {
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort",cancel);
    }
  }

  useEffect(()=>{
    const c=new AbortController();
    const opts={signal:c.signal};
    setLoading(true);setError("");setData(null);
    async function getData(){
      if(view==="overview"){
        const [stats,activity]=await Promise.all([request("/overview",opts),request(`/activity?days=${days}`,opts)]);
        return {stats,activity};
      }
      if(view==="users"){
        const params=new URLSearchParams({q:applied,role,status,limit:PAGE_SIZE,offset});
        return request(`/users?${params}`,opts);
      }
      if(view==="audit")return request(`/audit?limit=${PAGE_SIZE}&offset=${offset}`,opts);
      return request("/system",opts);
    }
    getData().then(result=>{if(!c.signal.aborted)setData(result);})
      .catch(e=>{if(!c.signal.aborted)setError(e.message||"Unable to load dashboard.");})
      .finally(()=>{if(!c.signal.aborted)setLoading(false);});
    return ()=>c.abort();
  },[view,days,applied,role,status,offset,revision,token,baseURL]);

  useEffect(()=>{
    if(!confirmed&&confirmTrigger.current){confirmTrigger.current.focus();confirmTrigger.current=null;}
  },[confirmed]);

  function navigate(next){
    if(mutating||signingOut)return;
    if(next!==view){setData(null);setLoading(true);setView(next);}setOffset(0);setNotice("");setConfirmed(null);
  }
  const refresh=()=>{setLoading(true);setRevision(n=>n+1);};
  async function changeStatus(){
    if(lock.current||!confirmed)return;
    lock.current=true;setMutating(true);setNotice("");setError("");
    const account=confirmed;
    try{
      const result=await request(`/users/${encodeURIComponent(account.account_id)}/status`,{
        method:"PATCH",body:JSON.stringify({is_active:!account.is_active}),
      });
      setNotice(result.changed ? `${account.account_id} ${result.user.is_active?"activated":"deactivated"}. ${number(result.revoked_sessions)} outstanding session(s) revoked.` : "Account status is already up to date.");
      setConfirmed(null);setOffset(0);refresh();
    }catch(e){setError(e.message||"Unable to confirm account status. Refresh before retrying.");setConfirmed(null);}
    finally{lock.current=false;setMutating(false);}
  }
  async function signOut(){
    if(lock.current)return;
    lock.current=true;setSigningOut(true);
    try{await onLogout();}finally{lock.current=false;setSigningOut(false);}
  }
  const busy=mutating||signingOut;
  const stats=data?.stats;
  return <div className="dm-admin">
    <aside className="dm-sidebar">
      <div className="dm-brand"><span aria-hidden="true" className="dm-brand-mark">✦</span><div><strong>DocuMind AI</strong><small>Administration</small></div></div>
      <nav aria-label="Administration">{sections.map(([id,label,icon])=><button key={id} disabled={busy} className={view===id?"dm-selected":""} aria-current={view===id?"page":undefined} onClick={()=>navigate(id)}><span aria-hidden="true">{icon}</span>{label}</button>)}</nav>
      <div className="dm-sidebar-bottom">
        <button disabled={busy} onClick={onOpenStudio}>↗ My document studio</button>
        <div className="dm-identity"><span aria-hidden="true">A</span><div><strong>{user.display_name||"Administrator"}</strong><small>{user.account_id}</small></div></div>
        <button disabled={busy} onClick={signOut}>{signingOut?"Signing out…":"Sign out"}</button>
      </div>
    </aside>
    <main className="dm-main">
      <header className="dm-header"><div><span className="dm-kicker">Administration</span><h1>{sections.find(([id])=>id===view)?.[1]}</h1></div><button className="dm-refresh" disabled={busy||loading} onClick={refresh}>↻ Refresh</button></header>
      {notice&&<div className="dm-notice" role="status">{notice}</div>}
      {error&&<div className="dm-error" role="alert">{error} <button disabled={busy} onClick={refresh}>Retry</button></div>}
      {view==="users"&&<form className="dm-filters dm-panel" onSubmit={e=>{e.preventDefault();setApplied(search.trim());setOffset(0);refresh();}}>
        <label>Search accounts<input value={search} disabled={busy} maxLength={120} onChange={e=>setSearch(e.target.value)} placeholder="Account ID or name"/></label><label>Role<select value={role} disabled={busy} onChange={e=>{setRole(e.target.value);setOffset(0);}}><option value="all">All roles</option><option value="user">Registered</option><option value="guest">Guest</option><option value="admin">Administrator</option></select></label><label>Status<select value={status} disabled={busy} onChange={e=>{setStatus(e.target.value);setOffset(0);}}><option value="all">All statuses</option><option value="active">Active</option><option value="inactive">Inactive</option></select></label><button className="dm-primary" disabled={busy} type="submit">Search</button>
      </form>}
      {loading&&<div className="dm-panel dm-loading" role="status">Loading {sections.find(([id])=>id===view)?.[1].toLowerCase()}…</div>}
      {!loading&&view==="overview"&&stats&&<>
        <div className="dm-stats">
          <Stat label="Accounts" value={number(stats.accounts)} detail={`${number(stats.active_accounts)} active · ${number(stats.inactive_accounts)} inactive`} icon="◎"/>
          <Stat label="Workspaces" value={number(stats.workspaces)} detail="Current saved workspaces" icon="▦"/>
          <Stat label="Documents" value={number(stats.documents)} detail={`${number(stats.ready_documents)} ready for analysis`} icon="▤"/>
          <Stat label="AI replies" value={number(stats.assistant_messages)} detail={`${number(stats.messages)} total stored messages`} icon="✦"/>
        </div>
        <ActivityChart activity={data.activity} metric={metric} days={days} disabled={busy} onMetricChange={setMetric} onDaysChange={setDays}/>
        <div className="dm-bottom-grid"><section className="dm-panel"><h2>Account breakdown</h2><dl className="dm-list"><div><dt>Registered users</dt><dd>{number(stats.registered_users)}</dd></div><div><dt>Guests</dt><dd>{number(stats.guests)}</dd></div><div><dt>Administrators</dt><dd>{number(stats.administrators)}</dd></div></dl></section><section className="dm-panel"><h2>Current usage</h2><dl className="dm-list"><div><dt>Valid sessions</dt><dd>{number(stats.live_sessions)}</dd></div><div><dt>Recorded upload size</dt><dd>{bytes(stats.recorded_upload_bytes)}</dd></div><div><dt>Last updated</dt><dd>{dateTime(stats.generated_at)}</dd></div></dl><p className="dm-muted">Valid sessions are not a live online-user count.</p></section></div>
      </>}
      {!loading&&view==="users"&&data?.users&&<section className="dm-panel dm-table-panel">
        <div className="dm-panel-heading"><div><h2>Accounts</h2><p>Manage access without viewing private documents or conversations.</p></div><strong>{number(data.total)}</strong></div>
        <div className="dm-table-wrap"><table><thead><tr><th>Account</th><th>Role</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>{data.users.map(account=><tr key={account.account_id}><td><strong>{account.account_id}</strong><small>{account.display_name||"—"}</small></td><td className="dm-capitalize">{account.role}</td><td><span className={`dm-pill ${account.is_active?"dm-good":"dm-inactive"}`}>{account.is_active?"Active":"Inactive"}</span></td><td>{dateTime(account.created_at)}</td><td>{account.role==="admin"?<span className="dm-muted">Protected</span>:<button className={account.is_active?"dm-danger":"dm-action"} disabled={busy} onClick={e=>{confirmTrigger.current=e.currentTarget;setConfirmed(account);}}>{account.is_active?"Deactivate":"Activate"}</button>}</td></tr>)}</tbody></table>{!data.users.length&&<p className="dm-empty">No matching accounts.</p>}</div>
        <Pagination total={data.total} offset={offset} disabled={busy} onChange={setOffset}/>
      </section>}
      {!loading&&view==="audit"&&data?.events&&<section className="dm-panel dm-table-panel"><div className="dm-panel-heading"><div><h2>Account status changes</h2><p>Records successful administrative status changes starting with this update.</p></div></div><div className="dm-table-wrap"><table><thead><tr><th>Time</th><th>Administrator</th><th>Target</th><th>Action</th></tr></thead><tbody>{data.events.map(event=><tr key={event.id}><td>{dateTime(event.created_at)}</td><td>{event.actor}</td><td>{event.target}</td><td><span className={`dm-pill ${event.action==="account_activated"?"dm-good":"dm-inactive"}`}>{event.action==="account_activated"?"Activated":"Deactivated"}</span></td></tr>)}</tbody></table>{!data.events.length&&<p className="dm-empty">No administrative changes recorded yet.</p>}</div><Pagination total={data.total} offset={offset} disabled={busy} onChange={setOffset}/></section>}
      {!loading&&view==="system"&&data?.storage&&<><div className="dm-bottom-grid"><section className="dm-panel"><h2>Service checks</h2><dl className="dm-list"><div><dt>API</dt><dd><span className="dm-pill dm-good">{data.api}</span></dd></div><div><dt>Database</dt><dd><span className="dm-pill dm-good">{data.database}</span></dd></div><div><dt>LLM / embeddings</dt><dd>Not checked</dd></div><div><dt>Last checked</dt><dd>{dateTime(data.checked_at)}</dd></div></dl></section><section className="dm-panel"><h2>Server filesystem</h2>{data.storage.disk?<><strong className="dm-disk-value">{bytes(data.storage.disk.free_bytes)} free</strong><div className="dm-disk-track"><span style={{width:`${Math.min(100,100*data.storage.disk.used_bytes/Math.max(1,data.storage.disk.total_bytes))}%`}}/></div><p className="dm-muted">{bytes(data.storage.disk.used_bytes)} used of {bytes(data.storage.disk.total_bytes)} on the volume containing the server.</p></>:<p>Disk usage unavailable.</p>}</section></div><section className="dm-panel dm-table-panel"><h2>Application storage</h2><div className="dm-table-wrap"><table><thead><tr><th>Category</th><th>Files</th><th>Size</th><th>Scan</th></tr></thead><tbody>{Object.entries(data.storage.directories).map(([key,row])=><tr key={key}><td>{{uploads:"Uploaded documents",images:"Extracted images",indexes:"FAISS indexes"}[key]}</td><td>{number(row.files)}</td><td>{row.complete?bytes(row.bytes):`≥ ${bytes(row.bytes)}`}</td><td><span className={`dm-pill ${row.complete&&row.status==="available"?"dm-good":"dm-inactive"}`}>{row.complete?row.status:"Partial / unavailable"}</span></td></tr>)}</tbody></table></div><p className="dm-muted">Scans are bounded and may be partial. Private paths and filenames are not exposed.</p></section></>}
      {confirmed&&<div className="dm-modal-backdrop" onClick={()=>{if(!mutating)setConfirmed(null);}}><section className="dm-modal" role="dialog" aria-modal="true" aria-labelledby="dm-confirm-title" onClick={e=>e.stopPropagation()} tabIndex={-1} onKeyDown={e=>{
        if(e.key==="Escape"&&!mutating)setConfirmed(null);
        if(e.key==="Tab"){
          const controls=Array.from(e.currentTarget.querySelectorAll("button:not(:disabled)"));
          if(!controls.length){e.preventDefault();return;}
          if(e.shiftKey&&document.activeElement===controls[0]){e.preventDefault();controls.at(-1).focus();}
          else if(!e.shiftKey&&document.activeElement===controls.at(-1)){e.preventDefault();controls[0].focus();}
        }
      }}><h2 id="dm-confirm-title">{confirmed.is_active?"Deactivate":"Activate"} {confirmed.account_id}?</h2><p>{confirmed.is_active?"This blocks login and future authenticated requests, and revokes outstanding sessions. Their saved workspaces remain intact.":"This restores account access. Previously revoked sessions will not be restored; registered users must sign in again. Guests have no password."}</p><div><button autoFocus disabled={mutating} onClick={()=>setConfirmed(null)}>Cancel</button><button className={confirmed.is_active?"dm-danger":"dm-primary"} disabled={mutating} onClick={changeStatus}>{mutating?"Saving…":confirmed.is_active?"Deactivate":"Activate"}</button></div></section></div>}
    </main>
  </div>;
}
