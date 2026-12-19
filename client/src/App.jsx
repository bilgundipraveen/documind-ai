import { useState, useRef, useEffect, useMemo, useCallback, lazy, Suspense } from "react";
import axios from "axios";
import ReactMarkdown from "react-markdown";

const AdminDashboard = lazy(() => import("./AdminDashboard.jsx"));

// Document text and generated Markdown are untrusted. Do not automatically
// fetch remote tracking images or render raw HTML from AI responses.
function SafeMarkdown({components, ...props}) {
  return <ReactMarkdown {...props} skipHtml components={{
    ...components,
    img: ({alt}) => <span>{alt ? `[Image: ${alt}]` : "[External image omitted]"}</span>,
    a: components?.a || (({href,children}) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>)
  }}/>;
}

// ─── Constants ─────────────────────────────────────────────────────────────────
const MAX_FILES = 3;
const MAX_FILE_SIZE_MB = 10;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

const BASE_URL = new URL(import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000/api/v1", window.location.origin).href.replace(/\/$/, "");
const MAX_QUESTION_LENGTH = 500;
const ALLOW_GUESTS = import.meta.env.VITE_ALLOW_GUESTS !== "false";
const ALLOW_REGISTRATION = import.meta.env.VITE_ALLOW_REGISTRATION !== "false";
const MAX_POLL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 120000;
const THEME_KEY = "documind.theme";
function initialDarkMode() {
  try { return localStorage.getItem(THEME_KEY) === "dark"; }
  catch { return false; }
}
function languageMismatch(content, language) {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  if (language === "Kannada") return !/[\u0C80-\u0CFF]/u.test(text);
  if (language === "Hindi") return !/[\u0900-\u097F]/u.test(text);
  return false;
}

// Local IDs are only for transient UI elements. Server owns workspace IDs.
const createSessionId = () => crypto.randomUUID();
const AUTH_KEY = "documind.auth.v1";
const authHeaders = token => ({ Authorization: `Bearer ${token}` });
const readToken = () => { try { return sessionStorage.getItem(AUTH_KEY) || ""; } catch { return ""; } };
const storeToken = token => { try { if (token) sessionStorage.setItem(AUTH_KEY, token); else sessionStorage.removeItem(AUTH_KEY); } catch { /* session works in memory */ } };


const apiError = (error, fallback) => {
  const detail = error?.response?.data?.detail;
  return typeof detail === "string" ? detail : Array.isArray(detail) ? detail.map(d=>d.msg||"Invalid input").join("; ") : (error?.message || fallback);
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Read complete SSE frames even when a network chunk splits JSON or Unicode.
async function consumeQueryStream(response, onEvent) {
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.detail === "string" ? body.detail : `Request failed (HTTP ${response.status}).`);
  }
  if (!response.body) throw new Error("The answer stream is unavailable.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  let streamError = null;

  const handleFrame = (frame) => {
    const data = frame.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    const payload = JSON.parse(data);
    if (payload.type === "done") {
      finished = true;
    } else if (payload.type === "token" && /^\s*\[ERROR\]/.test(payload.content || "")) {
      streamError = payload.content.replace(/^\s*\[ERROR\]/, "").trim() || "Answer generation failed.";
    } else if (!streamError) {
      onEvent(payload);
    }
  };

  try {
    while (!finished) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || "";
      for (const frame of frames) {
        handleFrame(frame);
        if (finished) break;
      }
      if (done) {
        if (buffer.trim() && !finished) handleFrame(buffer);
        break;
      }
    }
    if (streamError) throw new Error(streamError);
    if (!finished) throw new Error("The connection ended before the answer completed.");
  } finally {
    // A normal done event is sent after the backend stores the complete answer.
    try { await reader.cancel(); } catch { /* stream may already be closed */ }
    reader.releaseLock();
  }
}

// ─── Quiz parsing: tolerate Markdown spacing, bold markers and language labels ──
// The backend currently returns Markdown. Structured JSON is supported too.
function parseQuiz(content) {
  const normalize = (items, interview) => {
    if (!Array.isArray(items) || !Array.isArray(interview)) return null;
    if (items.some(q => !q || typeof q !== "object") || interview.some(q => !q || typeof q !== "object")) return null;
    const mcqs = items.map((q) => {
      const options = Array.isArray(q.options) ? q.options : [];
      const answerText = String(q.correct_answer ?? q.answer ?? "").trim();
      const cleanAnswer = answerText.replace(/^(?:option|correct answer is)\s+/i, "");
      const explicit = cleanAnswer.match(/^([A-D])(?:[).:\s–—-]|$)/i)?.[1]?.toUpperCase();
      const exactMatches = options.map((o, i) => String(o).trim().toLowerCase() === cleanAnswer.toLowerCase() ? i : -1).filter(i => i >= 0);
      const letter = explicit || (exactMatches.length === 1 ? "ABCD"[exactMatches[0]] : null);
      return { question: String(q.question || "").trim(), options: Array.from(options, o => typeof o === "string" ? o.trim() : ""), answer: letter, explanation: String(q.explanation || "").trim() };
    });
    const interviews = interview.map((q) => ({ question: String(q.question || "").trim(), answer: String(q.answer || "").trim() }));
    if ((!mcqs.length && !interviews.length) || mcqs.some(q => !q.question || q.options.length !== 4 || q.options.some(o => !o.trim()) || !q.answer) || interviews.some(q => !q.question || !q.answer)) return null;
    return { mcqs, interviews };
  };
  if (content && typeof content === "object") {
    return normalize(content.mcqs || content.multiple_choice_questions || content.questions || [], content.interview_questions || []);
  }
  if (typeof content !== "string" || !content.trim()) return null;
  try {
    const jsonText = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    if (jsonText.startsWith("{")) return parseQuiz(JSON.parse(jsonText));
  } catch { /* Markdown below */ }

  const blocks = [];
  let current = null;
  let field = "question";
  let section = null;
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim().replace(/\*\*|__/g, "").replace(/^#{1,6}\s*/, "").trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;
    const qMatch = line.match(/^(?:[-*]\s+)?(?:Q(?:uestion)?|ಪ್ರಶ್ನೆ|प्रश्न)\s*\d+\s*[.):\-–]\s*(.*)$/iu);
    if (qMatch) {
      if (current) blocks.push(current);
      current = { question: qMatch[1], options: [], answer: "", explanation: "", section };
      field = "question";
      continue;
    }
    if (/^(?:multiple\s+choice\s+questions|interview\s+questions|mcqs?)\s*:?[\s]*$/i.test(line)) {
      if (current) { blocks.push(current); current = null; }
      section = /^interview/i.test(line) ? "interview" : "mcq";
      continue;
    }
    if (!current) continue;
    const marker = line.replace(/^[\s✅💡📝\uFE0F>]+/u, "");
    const option = marker.match(/^(?:[-*]\s+)?([A-D])[).:\-]\s*(.+)$/i);
    const answer = marker.match(/^(?:correct\s+answer|answer|उत्तर|जवाब|ಉತ್ತರ|ಸರಿಯಾದ ಉತ್ತರ)\s*[:：-]\s*(.*)$/iu);
    const why = marker.match(/^(?:why|explanation|reason|क्यों|व्याख्या|कारण|ಏಕೆ|ವಿವರಣೆ|ಕಾರಣ)\s*[:：-]\s*(.*)$/iu);
    if (option && field !== "answer" && field !== "explanation") {
      const i = option[1].toUpperCase().charCodeAt(0) - 65;
      if (current.options[i] !== undefined) return null;
      current.options[i] = option[2].trim();
      field = "option:" + i;
    } else if (answer) {
      current.answer = answer[1].trim();
      field = "answer";
    } else if (why) {
      current.explanation = why[1].trim();
      field = "explanation";
    } else if (field.startsWith("option:")) {
      const i = Number(field.slice(7));
      current.options[i] += " " + line;
    } else {
      current[field] = (current[field] + " " + line).trim();
    }
  }
  if (current) blocks.push(current);
  const mcqs = [];
  const interviews = [];
  for (const q of blocks) {
    if (q.options.length) {
      if (q.section === "interview") return null;
      // Reject malformed or missing options instead of showing a leaked answer.
      if (q.options.length !== 4 || [0,1,2,3].some(i => !q.options[i])) return null;
      mcqs.push({ ...q, correct_answer: q.answer });
    } else if (q.question && q.answer && q.section !== "mcq") {
      interviews.push({ question: q.question, answer: q.answer });
    } else return null;
  }
  return normalize(mcqs, interviews);
}

// A study result is complete only after the terminal SSE event.
// Do not render raw quiz answers before validation.
function studyResultToMessage(payload, request) {
  const { intent, content, language } = payload;
  if (!["summary", "quiz", "interview", "clarify"].includes(intent) ||
      typeof content !== "string" || !content.trim()) {
    throw new Error("The AI returned an unexpected study response.");
  }
  if (intent === "summary" || intent === "clarify") {
    return { type: intent === "clarify" ? "clarification" : "summary", content, language, sources: [], citationValidation: null };
  }
  const parsed = parseQuiz(content);
  const valid = parsed && (intent === "quiz" ? parsed.mcqs.length > 0 : parsed.interviews.length > 0 && parsed.mcqs.length === 0);
  if (!valid) {
    return {
      type: "quiz-error", request, studyIntent: intent, language,
      content: "The AI returned study questions in an unexpected format. Try the same request again.",
      sources: [], citationValidation: null,
    };
  }
  return {
    type: intent, content: { mcqs: parsed.mcqs, interview_questions: parsed.interviews },
    language, sources: [], citationValidation: null,
  };
}

const Mark = ({ name }) => <span className="mark" aria-hidden="true">{name}</span>;

function QuizCard({ content }) {
  const [selected, setSelected] = useState({});
  const [checked, setChecked] = useState({});
  const [revealed, setRevealed] = useState({});
  const quiz = useMemo(() => parseQuiz(content), [content]);
  if (!quiz) return <div className="quiz-invalid"><strong>Quiz format could not be read.</strong><p>Generate a new quiz to receive interactive questions. Answers are not displayed here.</p></div>;
  const { mcqs, interviews } = quiz;
  const completed = mcqs.filter((_, i) => checked[i]).length;
  const correct = mcqs.filter((q, i) => checked[i] && selected[i] === q.answer).length;
  return (
    <section className="quiz-panel">
      <div className="quiz-top">
        <div><h2>{mcqs.length ? "Knowledge check" : "Interview preparation"}</h2><p>{mcqs.length ? `${mcqs.length} multiple-choice questions` : ""}{interviews.length ? `${mcqs.length ? " · " : ""}${interviews.length} interview questions` : ""}</p></div>
        {mcqs.length > 0 && <div className="score"><strong>{correct}<span>/{mcqs.length}</span></strong><small>Correct</small></div>}
      </div>
      {mcqs.length > 0 && <>
        <div className="progress-track" role="progressbar" aria-label="Quiz progress" aria-valuemin={0} aria-valuemax={mcqs.length} aria-valuenow={completed}><div style={{width: `${completed / mcqs.length * 100}%`}} /></div>
        <div className="quiz-progress"><span>{completed} of {mcqs.length} answered</span><button className="text-link" onClick={() => {setSelected({});setChecked({});setRevealed({});}}>Reset quiz</button></div>
      </>}
      {mcqs.map((q, i) => (
        <article className="quiz-question" key={i}>
          <div className="question-heading"><span className="question-number">{String(i+1).padStart(2,"0")}</span><div><SafeMarkdown>{q.question}</SafeMarkdown></div></div>
          <div className="quiz-options" role="group" aria-label={`Question ${i+1} options`}>
            {q.options.map((option, j) => {
              const letter = "ABCD"[j];
              const chosen = selected[i] === letter;
              const resultClass = checked[i] ? (q.answer === letter ? " correct" : chosen ? " incorrect" : "") : chosen ? " selected" : "";
              return <button key={letter} className={"quiz-option"+resultClass} disabled={Boolean(checked[i])} aria-pressed={chosen} onClick={() => setSelected(old => ({...old,[i]:letter}))}>
                <span className="option-letter">{letter}</span><span className="option-copy"><SafeMarkdown components={{ p: ({children}) => <span>{children}</span> }}>{option}</SafeMarkdown></span>{checked[i] && q.answer === letter && <span className="option-result">✓</span>}{checked[i] && chosen && q.answer !== letter && <span className="option-result">×</span>}
              </button>;
            })}
          </div>
          {checked[i] ? <div role="status" className={"quiz-feedback "+(selected[i]===q.answer?"is-correct":"is-wrong")}><strong>{selected[i]===q.answer?"Correct!":`Not quite — the correct answer is ${q.answer}.`}</strong>{q.explanation && <SafeMarkdown>{q.explanation}</SafeMarkdown>}</div> : <button className="primary small" disabled={!selected[i]} onClick={() => setChecked(old => ({...old,[i]:true}))}>Check answer <span aria-hidden="true">→</span></button>}
        </article>
      ))}
      {interviews.length > 0 && <div className="interview-section">{mcqs.length > 0 && <h3>Interview preparation</h3>}{interviews.map((q,i) => <article className="quiz-question interview" key={i}><div className="question-heading"><span className="question-number">{i+1}</span><SafeMarkdown>{q.question}</SafeMarkdown></div>{revealed[i] ? <div className="interview-answer markdown"><SafeMarkdown>{q.answer}</SafeMarkdown><button className="text-link" onClick={() => setRevealed(old=>({...old,[i]:false}))}>Hide answer</button></div>:<button className="secondary small" onClick={() => setRevealed(old => ({...old,[i]:true}))}>Reveal answer</button>}</article>)}</div>}
    </section>
  );
}

// Convert only Markdown text nodes to reference links. Code, existing links,
// images and HTML are left alone, and no raw HTML rendering is enabled.
function remarkCitationLinks() {
  return (tree) => {
    const skip = new Set(["code", "inlineCode", "link", "linkReference", "image", "imageReference", "html", "definition"]);
    function visit(node) {
      if (skip.has(node.type) || !Array.isArray(node.children)) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== "text") { visit(child); return [child]; }
        const value = child.value || "";
        const pattern = /\[\s*(S[0-9]+)\s*\]|【\s*(S[0-9]+)\s*】|［\s*(S[0-9]+)\s*］/g;
        const parts = [];
        let end = 0;
        for (const match of value.matchAll(pattern)) {
          if (match.index > end) parts.push({ type: "text", value: value.slice(end, match.index) });
          const id = match[1] || match[2] || match[3];
          parts.push({ type: "link", url: "#documind-citation-" + id, children: [{ type: "text", value: "[" + id + "]" }] });
          end = match.index + match[0].length;
        }
        if (!parts.length) return [child];
        if (end < value.length) parts.push({ type: "text", value: value.slice(end) });
        return parts;
      });
    }
    visit(tree);
  };
}
const CITATION_PLUGINS = [remarkCitationLinks];

function sourceEvidence(msg) {
  const sources = Array.isArray(msg.sources) ? msg.sources.filter(s => s && typeof s === "object") : [];
  const validation = msg.citationValidation;
  const validIds = new Set(Array.isArray(validation?.valid_citations) ? validation.valid_citations : []);
  const cited = sources.filter(source => validIds.has(source.source_id));
  const retrieved = sources.filter(source => !validIds.has(source.source_id));
  const invalid = Array.isArray(validation?.invalid_citations) ? validation.invalid_citations : [];
  const status = !validation ? "unavailable" : invalid.length ? "invalid" :
    validation.has_citations && validation.all_citations_valid && cited.length ? "matched" : "missing";
  return { cited, retrieved, invalid, status };
}

function CitationAnswer({ msg }) {
  const panelRef = useRef(null);
  const cardRefs = useRef(new Map());
  const [activeId, setActiveId] = useState(null);
  const { cited, retrieved, invalid, status } = sourceEvidence(msg);
  const citedById = new Map(cited.map(source => [source.source_id, source]));
  const complete = !msg.streaming && !msg.incomplete;
  const openSource = (id) => {
    const panel = panelRef.current;
    const card = cardRefs.current.get(id);
    if (!panel || !card) return;
    panel.open = true;
    setActiveId(id);
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest", behavior: "auto" });
  };
  const markdownComponents = {
    a({ node, href, children, ...props }) {
      const citation = /^#documind-citation-(S[0-9]+)$/.exec(href || "");
      if (!citation) return <a {...props} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
      const id = citation[1];
      const source = citedById.get(id);
      if (!source) return <span className="citation-chip citation-unavailable" title={invalid.includes(id) ? "Reference ID was not supplied to the model" : "Reference ID not verified"}>{id} !</span>;
      return <button type="button" className={"citation-chip" + (activeId === id ? " citation-active" : "")} onClick={() => openSource(id)} aria-label={`View source ${id}, ${source.source}, page ${source.page}`} title={`${source.source} · Page ${source.page}`}>{id}</button>;
    }
  };
  const statusText = {
    matched: "Reference IDs matched",
    invalid: "Invalid reference IDs: " + invalid.join(", "),
    missing: "No citations in this answer",
    unavailable: "Citation check unavailable",
  };
  const renderSource = (source, index, isCited) => {
    const id = source.source_id;
    return (
      <article key={id || index} ref={el => { if (isCited && id) { if (el) cardRefs.current.set(id, el); else cardRefs.current.delete(id); } }} tabIndex={-1}
        className={"evidence-card" + (activeId && activeId === id ? " evidence-active" : "")}>
        <div className="evidence-header">
          {id && <span className={"evidence-id" + (isCited ? " cited-id" : "")}>{id}</span>}
          <div className="evidence-file"><strong>{source.source || "Document"}</strong><span>Page {source.page ?? "unknown"}</span></div>
          {isCited && <span className="evidence-tag">Cited</span>}
        </div>
        <p className="evidence-passage">{source.content || "No passage text available."}</p>
      </article>
    );
  };
  return <>
    <div className="message-content markdown answer-bubble">
      {msg.content ? (complete && msg.citationValidation
        ? <SafeMarkdown remarkPlugins={CITATION_PLUGINS} components={markdownComponents}>{msg.content}</SafeMarkdown>
        : <SafeMarkdown>{msg.content}</SafeMarkdown>)
        : <div className="typing-dots"><i/><i/><i/></div>}
    </div>
    {complete && msg.content && <>
      <div className={"citation-status status-" + status} role="status">
        <span>{status === "matched" ? "✓" : status === "invalid" ? "!" : "ⓘ"}</span>
        {statusText[status]}
        {status === "matched" && <span className="citation-status-note">Check passages for factual support.</span>}
      </div>
      {(cited.length > 0 || retrieved.length > 0) && <details className="source-panel evidence-panel" ref={panelRef}>
        <summary><span aria-hidden="true">▤</span> Document references
          <span className="source-count">{cited.length} cited · {retrieved.length} other</span>
        </summary>
        {msg.standaloneQuestion && <div className="search-question"><strong>Search question</strong><p>{msg.standaloneQuestion}</p></div>}
        <div className="evidence-panel-body">
          {cited.length > 0 && <section><h4>Cited passages</h4>{cited.map((source,index) => renderSource(source,index,true))}</section>}
          {retrieved.length > 0 && <section><h4>{cited.length ? "Other retrieved passages" : "Retrieved passages (not cited)"}</h4>{retrieved.map((source,index) => renderSource(source,index,false))}</section>}
        </div>
      </details>}
    </>}
  </>;
}

function Toast({ toasts }) {
  return <div className="toast-stack" role="status" aria-live="polite">{toasts.map(t=><div key={t.id} className={"toast "+t.type}><span>{t.type==="error"?"!":t.type==="success"?"✓":"•"}</span>{t.message}</div>)}</div>;
}

const PREMIUM_STYLES = `
  .sda, .sda * { box-sizing: border-box; }
  html,body,#root { width:100%; min-width:320px; margin:0; padding:0; }
  body { display:block !important; min-height:100vh; background:#f5f6fa; }
  #root { max-width:none !important; text-align:left !important; margin:0 !important; padding:0 !important; }
  body { margin:0 !important; }
  .sda { --bg:#f5f6fa; --surface:#fff; --surface-2:#f8f9fc; --border:#e5e7f0; --text:#20263b; --heading:#171d30; --muted:#526079; --accent:#6b4ee6; --accent-hover:#5940d0; --accent-soft:#f0ecff; --green:#16825d; --green-bg:#eaf8f1; --red:#b54747; --red-bg:#fff0ef; --nav:#17182b; --nav-text:#f5f6ff; --nav-muted:#a5aac6; --nav-border:#30324a; --shadow:0 8px 32px rgba(29,31,56,.06); display:grid; grid-template-columns:280px minmax(0,1fr); height:100vh; height:100dvh; overflow:hidden; background:var(--bg); color:var(--text); font-family:Inter,"Segoe UI",system-ui,-apple-system,sans-serif; font-size:14px; line-height:1.55; color-scheme:light; }
  .sda.dark { --bg:#111322; --surface:#1a1e31; --surface-2:#22263b; --border:#353a53; --text:#e8eaf4; --heading:#ffffff; --muted:#b4bdd5; --accent:#a391ff; --accent-hover:#b6a7ff; --accent-soft:#30284e; --green:#69d9aa; --green-bg:#19382f; --red:#ffaaaa; --red-bg:#40272d; --nav:#101121; --nav-text:#f5f6ff; --nav-muted:#adb3cc; --nav-border:#292c44; --shadow:0 8px 32px rgba(0,0,0,.15); color-scheme:dark; }
  .sda h1,.sda h2,.sda h3,.sda h4,.sda h5,.sda h6,.sda p { margin:0; }
  /* Explicit heading colors avoid inherited Vite/global color rules. */
  #root .sda .workspace :is(h1,h2,h3,h4,h5,h6) { color:var(--heading) !important; opacity:1 !important; -webkit-text-fill-color:var(--heading) !important; }
  #root .sda .sidebar :is(h1,h2,h3,h4,h5,h6) { color:var(--nav-text) !important; }
  .sda .workspace { color:var(--text); text-align:left; }
  .sda button,.sda select,.sda textarea { font:inherit; }
  .sda button { border:0; cursor:pointer; transition:background .18s,color .18s,border-color .18s,transform .18s,box-shadow .18s; }
  .sda button:focus-visible,.sda select:focus-visible,.sda textarea:focus-visible,.sda summary:focus-visible,.sda a:focus-visible { outline:3px solid #9b86ff; outline-offset:3px; }
  .sda button:disabled { opacity:.46; cursor:not-allowed; transform:none; }
  .sda .primary { display:inline-flex; gap:9px; align-items:center; justify-content:center; padding:11px 16px; border-radius:12px; background:#7255e8; color:#fff; font-weight:650; }
  .sda .primary:not(:disabled):hover { background:#6043d8; box-shadow:0 5px 16px #7255e833; transform:translateY(-1px); }
  .sda .secondary { color:var(--text); background:var(--surface); border:1px solid var(--border); padding:9px 14px; border-radius:10px; font-weight:600; }
  .sda .small { padding:8px 13px; font-size:13px; }
  .sda .mark { line-height:1; font-size:20px; font-weight:500; }
  .sda .sidebar { background:linear-gradient(160deg,var(--nav),#20213b); color:var(--nav-text); display:flex; flex-direction:column; gap:12px; padding:24px 18px 18px; overflow-y:auto; border-right:1px solid #2c2e45; }
  .sda .brand { display:flex; align-items:center; gap:11px; margin-bottom:13px; padding:0 4px; }
  .sda .brand-icon { display:grid; place-items:center; height:42px; width:42px; flex:none; border-radius:13px; background:linear-gradient(140deg,#a28aff,#6b4ee6); box-shadow:0 4px 18px #775cf066; font-size:28px; color:white; }
  .sda .brand strong { display:block; font-size:21px; letter-spacing:-.7px; line-height:1.1; }
  .sda .brand small { display:block; font-size:10px; margin-top:4px; color:var(--nav-muted); }
  .sda .new-session { width:100%; margin-bottom:12px; box-shadow:0 5px 18px #7255e82b; }
  .sda .sidebar-label { color:var(--nav-muted); font-size:10px; letter-spacing:1.4px; font-weight:700; margin:9px 5px 1px; }
  .sda #pdf-upload { display:none; }
  .sda .upload-zone { width:100%; display:flex; align-items:center; gap:10px; background:#ffffff08; border:1px dashed #535575; color:var(--nav-text); padding:12px 10px; text-align:left; border-radius:12px; }
  .sda .upload-zone.dragging { background:#a391ff25; border-color:#c3b6ff; }
  .sda .upload-zone:not(:disabled):hover { background:#ffffff11; border-color:#a391ff; }
  .sda .upload-symbol { height:35px; width:35px; border-radius:10px; background:#8a72f224; display:grid; place-items:center; color:#c3b6ff; flex:none; }
  .sda .upload-zone strong,.sda .nav-action strong { display:block; font-size:13px; font-weight:600; }
  .sda .upload-zone small,.sda .nav-action small { display:block; color:var(--nav-muted); font-size:10.5px; }
  .sda .upload-arrow,.sda .nav-arrow { margin-left:auto; color:var(--nav-muted); }
  .sda .document-stack { display:flex; flex-direction:column; gap:6px; }
  .sda .document-item { display:flex; align-items:center; gap:9px; min-width:0; background:#ffffff08; border-radius:10px; border:1px solid #ffffff0e; padding:10px; font-size:12px; }
  .sda .document-item>span:nth-child(2) { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
  .sda .file-symbol { flex:none; background:#f26e6e1c; color:#ffaaaa; font-size:9px; font-weight:750; border-radius:5px; padding:5px 4px; }
  .sda .ready-tick { color:#6ee7b7; }
  .sda .document-stats { display:flex; justify-content:space-between; font-size:10.5px; color:var(--nav-muted); padding:3px 4px; }
  .sda .sidebar-empty { font-size:12px; padding:4px; color:var(--nav-muted); }
  .sda .nav-action { display:flex; gap:10px; align-items:center; border:1px solid transparent; color:var(--nav-text); background:transparent; padding:9px 8px; border-radius:10px; text-align:left; width:100%; }
  .sda .nav-action:not(:disabled):hover { background:#ffffff0c; border-color:#ffffff12; }
  .sda .nav-icon { height:33px; width:33px; border-radius:9px; display:grid; place-items:center; font-size:20px; font-weight:700; background:#51bed021; color:#88deeb; flex:none; }
  .sda .quiz-icon { color:#f2bd80; background:#e9ad5b22; }
  .sda .language-label { margin:7px 4px 0; font-size:12px; color:var(--nav-muted); }
  .sda .sidebar select { width:100%; padding:10px; border:1px solid #41425e; border-radius:9px; background:#25263e; color:var(--nav-text); }
  .sda .sidebar-bottom { display:flex; flex-direction:column; margin-top:auto; padding-top:20px; border-top:1px solid var(--nav-border); gap:6px; }
  .sda .compact { font-size:12px; }
  .sda .compact .nav-icon { width:26px; height:26px; font-size:16px; color:var(--nav-muted); background:#ffffff08; }
  .sda .session-note { display:flex; align-items:center; gap:7px; color:var(--nav-muted); font-size:11px; padding:8px; }
  .sda .status-dot { width:7px; height:7px; flex:none; background:#8b93a6; border-radius:50%; }
  .sda .session-note .status-dot,.sda .ready .status-dot { background:#41c592; box-shadow:0 0 0 3px #41c59219; }
  .sda .workspace { display:flex; flex-direction:column; min-width:0; min-height:0; background:var(--bg); }
  .sda .topbar { display:flex; align-items:center; justify-content:space-between; padding:20px 32px; gap:16px; background:var(--surface); border-bottom:1px solid var(--border); }
  .sda .breadcrumb { color:var(--muted); font-size:11px; margin-bottom:3px; }
  .sda .breadcrumb span { padding:0 5px; opacity:.6; }
  .sda .topbar h1 { font-size:25px; font-weight:720; letter-spacing:-.7px; line-height:1.2; }
  .sda .topbar-title { min-width:0; display:flex; align-items:center; gap:12px; }
  .sda .title-spark { color:var(--accent); -webkit-text-fill-color:var(--accent); font-size:.88em; margin-right:3px; }
  .sda .mobile-menu,.sda .mobile-close,.sda .nav-backdrop { display:none; }
  .sda .topbar-actions { display:flex; align-items:center; gap:12px; }
  .sda .status-pill { display:flex; align-items:center; gap:7px; border:1px solid var(--border); color:var(--muted); background:var(--surface-2); border-radius:20px; padding:7px 11px; font-size:11px; white-space:nowrap; }
  .sda .status-pill.ready { background:var(--green-bg); color:var(--green); border-color:transparent; }
  .sda .theme-toggle { display:grid; place-items:center; width:37px; height:37px; border-radius:10px; background:var(--surface-2); border:1px solid var(--border); color:var(--text); font-size:21px; flex:none; }
  .sda .theme-toggle:hover { background:var(--accent-soft); }
  .sda .workbar { display:flex; justify-content:space-between; align-items:center; gap:12px; background:var(--surface); padding:0 32px; border-bottom:1px solid var(--border); }
  .sda .chat-tab { display:flex; align-items:center; gap:8px; position:relative; padding:13px 0; font-weight:650; color:var(--accent); font-size:13px; }
  .sda .tab-underline { height:2px; background:var(--accent); border-radius:2px; position:absolute; left:0; right:0; bottom:0; }
  .sda .memory-caption { display:flex; align-items:center; gap:7px; color:var(--muted); font-size:11px; }
  .sda .memory-dot { width:7px; height:7px; background:var(--accent); border-radius:50%; }
  .sda .chat-scroll { flex:1; min-height:0; overflow:auto; scroll-behavior:auto; padding:28px 32px 24px; overscroll-behavior:contain; }
  .sda .welcome { max-width:690px; margin:0 auto; min-height:100%; display:flex; flex-direction:column; justify-content:center; align-items:center; text-align:center; padding:25px 0; }
  .sda .hero-icon { width:76px; height:76px; display:grid; place-items:center; border-radius:25px; background:linear-gradient(140deg,#efebff,#dacfff); box-shadow:0 8px 30px #7255e823; color:#7255e8; font-size:48px; position:relative; margin-bottom:24px; }
  .sda .mini-star { position:absolute; top:7px; right:9px; font-size:20px; }
  .sda .welcome h2 { font-size:clamp(26px,3vw,38px); line-height:1.16; letter-spacing:-1.35px; font-weight:740; }
  .sda .welcome>p { color:var(--muted); font-size:15px; max-width:490px; margin:13px 0 26px; }
  .sda .welcome-upload { min-width:210px; }
  .sda .suggestion-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; width:100%; }
  .sda .suggestion { min-height:118px; flex-direction:column; display:flex; align-items:flex-start; gap:8px; position:relative; text-align:left; padding:14px; background:var(--surface); color:var(--text); border:1px solid var(--border); border-radius:14px; font-size:13px; font-weight:600; box-shadow:var(--shadow); }
  .sda .suggestion:not(:disabled):hover { border-color:var(--accent); transform:translateY(-3px); }
  .sda .suggestion-icon { background:var(--accent-soft); color:var(--accent); font-size:19px; display:grid; place-items:center; width:31px; height:31px; border-radius:9px; }
  .sda .suggestion-arrow { position:absolute; top:14px; right:14px; font-size:15px; color:var(--muted); }
  .sda .conversation { max-width:900px; margin:auto; display:flex; flex-direction:column; gap:25px; }
  .sda .message-row { display:flex; gap:12px; align-items:flex-start; min-width:0; scroll-margin-top:10px; }
  .sda .user-row { flex-direction:row-reverse; }
  .sda .avatar { display:grid; place-items:center; width:35px; height:35px; border-radius:12px; font-size:19px; flex:none; font-weight:700; }
  .sda .ai-avatar { background:var(--accent-soft); color:var(--accent); }
  .sda .user-avatar { background:#7255e8; color:white; font-size:14px; }
  .sda .message-body { flex:1; min-width:0; }
  .sda .user-row .message-body { flex:0 1 76%; }
  .sda .message-label { font-size:12px; font-weight:700; padding:0 2px 6px; }
  .sda .message-label span { color:var(--muted); font-weight:400; }
  .sda .user-row .message-label { text-align:right; }
  .sda .message-content { border-radius:16px; padding:18px 21px; overflow-wrap:anywhere; font-size:15px; color:var(--text); }
  .sda .answer-bubble { background:var(--surface); border:1px solid var(--border); box-shadow:var(--shadow); }
  .sda .user-bubble { background:var(--accent-soft); color:var(--text); border:1px solid var(--border); }
  .sda .markdown { line-height:1.76; text-align:left; }
  .sda .markdown p { margin:0 0 9px; }
  .sda .markdown p:last-child { margin-bottom:0; }
  .sda .markdown h1,.sda .markdown h2,.sda .markdown h3 { font-size:1.15em; line-height:1.4; margin:12px 0 7px; color:var(--text); }
  .sda .markdown ul,.sda .markdown ol { margin:8px 0; padding-left:24px; }
  .sda .markdown li { margin:4px 0; }
  .sda .markdown code,.sda .quiz-panel code { background:var(--accent-soft); color:var(--text); padding:2px 5px; border-radius:4px; font-size:.92em; }
  .sda .markdown pre { overflow:auto; background:var(--surface-2); border:1px solid var(--border); padding:12px; border-radius:10px; }
  .sda .markdown pre code { background:none; padding:0; }
  .sda .markdown a { color:var(--accent); }
  .sda .message-actions { display:flex; flex-wrap:wrap; gap:6px 12px; margin-top:8px; align-items:center; }
  .sda .message-actions .text-link:disabled { opacity:.45; cursor:not-allowed; }
  .sda .message-actions .delete-action { color:var(--red); }
  .sda .message-actions .delete-action:hover:not(:disabled) { text-decoration:underline; }
  .sda .text-link { background:transparent; border:0; color:var(--muted); font-size:12px; font-weight:600; padding:4px 2px; }
  .sda .text-link:hover { color:var(--accent); }
  .sda .source-panel { margin-top:9px; background:var(--surface); border:1px solid var(--border); border-radius:12px; font-size:12px; }
  .sda .source-panel summary { display:flex; align-items:center; gap:8px; cursor:pointer; padding:11px 14px; font-weight:620; color:var(--muted); }
  .sda .source-panel summary::after { content:"⌄"; margin-left:auto; }
  .sda .source-count { border-radius:7px; background:var(--accent-soft); color:var(--accent); padding:1px 6px; }
  .sda .search-question,.sda .source-item { padding:11px 14px; border-top:1px solid var(--border); }
  .sda .source-item>span { float:right; color:var(--muted); font-size:11px; }
  .sda .source-item p,.sda .search-question p { color:var(--muted); overflow-wrap:anywhere; margin-top:4px; }

  .sda .citation-chip { display:inline-flex; align-items:center; justify-content:center; min-width:29px; min-height:24px; margin:0 2px; padding:1px 7px; vertical-align:baseline; border-radius:7px; border:1px solid var(--border); background:var(--accent-soft); color:var(--accent); font-size:11px; font-weight:750; font-family:inherit; line-height:1.4; cursor:pointer; }
  .sda button.citation-chip:hover,.sda .citation-chip.citation-active { border-color:var(--accent); box-shadow:0 0 0 2px var(--accent-soft); }
  .sda .citation-chip.citation-unavailable { background:var(--red-bg); color:var(--red); cursor:default; }
  .sda .citation-status { display:flex; align-items:center; flex-wrap:wrap; gap:6px; margin-top:10px; color:var(--muted); font-weight:620; font-size:12px; }
  .sda .citation-status.status-matched { color:var(--green); }
  .sda .citation-status.status-invalid { color:var(--red); }
  .sda .citation-status-note { font-weight:400; color:var(--muted); }
  .sda .evidence-panel summary { flex-wrap:wrap; color:var(--text); }
  .sda .evidence-panel-body { padding:12px; border-top:1px solid var(--border); display:grid; gap:15px; }
  .sda .evidence-panel-body h4 { margin:0 0 8px; font-size:12px; }
  .sda .evidence-card { padding:12px; margin:0 0 8px; border:1px solid var(--border); border-radius:10px; background:var(--surface-2); outline:none; scroll-margin:12px; }
  .sda .evidence-card:last-child { margin-bottom:0; }
  .sda .evidence-card.evidence-active,.sda .evidence-card:focus-visible { border-color:var(--accent); box-shadow:0 0 0 2px var(--accent-soft); }
  .sda .evidence-header { display:flex; align-items:center; gap:9px; }
  .sda .evidence-id { border-radius:7px; padding:5px 8px; background:var(--surface); border:1px solid var(--border); color:var(--muted); font-weight:750; flex-shrink:0; }
  .sda .evidence-id.cited-id { background:var(--accent-soft); color:var(--accent); }
  .sda .evidence-file { flex:1; min-width:0; display:flex; flex-direction:column; color:var(--text); overflow-wrap:anywhere; }
  .sda .evidence-file span { color:var(--muted); font-size:11px; }
  .sda .evidence-tag { color:var(--green); background:var(--green-bg); padding:3px 7px; border-radius:6px; font-size:11px; }
  .sda .evidence-passage { margin:10px 0 0; max-height:240px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--text); font-size:12px; line-height:1.6; }
  .sda .sidebar-image-details { margin-top:8px; font-size:12px; cursor:pointer; }
  .sda .sidebar-image-details .image-grid { grid-template-columns:1fr; margin-top:8px; }
  .sda .image-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:12px; padding:12px; background:var(--surface); border:1px solid var(--border); border-radius:14px; }
  .sda .image-grid img { width:100%; height:160px; object-fit:contain; border:1px solid var(--border); border-radius:9px; background:#fff; }
  .sda .quiz-panel { background:var(--surface); border:1px solid var(--border); border-radius:18px; padding:22px; box-shadow:var(--shadow); text-align:left; }
  .sda .quiz-top { display:flex; align-items:center; justify-content:space-between; gap:12px; }
  .sda .quiz-top h2 { font-size:24px; letter-spacing:-.7px; margin:2px 0 3px; }
  .sda .quiz-top p { color:var(--muted); font-size:12px; }
  .sda .score { align-self:flex-start; min-width:72px; padding:8px 11px; background:var(--accent-soft); border-radius:12px; color:var(--accent); text-align:center; }
  .sda .score strong { display:block; font-size:24px; line-height:1.2; }
  .sda .score strong span { font-size:13px; font-weight:600; }
  .sda .score small { font-size:11px; }
  .sda .progress-track { height:7px; border-radius:99px; background:var(--surface-2); margin-top:18px; overflow:hidden; }
  .sda .progress-track>div { height:100%; background:linear-gradient(90deg,#7255e8,#a48aff); transition:width .3s; border-radius:99px; }
  .sda .quiz-progress { display:flex; justify-content:space-between; align-items:center; font-size:11px; color:var(--muted); margin:5px 0 15px; }
  .sda .quiz-question { border:1px solid var(--border); background:var(--surface-2); border-radius:14px; margin-top:13px; padding:17px; }
  .sda .question-heading { display:flex; align-items:flex-start; gap:10px; font-weight:650; font-size:14px; margin-bottom:13px; color:var(--text); }
  .sda .question-number { display:grid; place-items:center; width:30px; height:30px; border-radius:9px; background:var(--accent-soft); color:var(--accent); flex:none; font-size:11px; font-weight:750; }
  .sda .question-heading>div,.sda .question-heading>p { padding-top:3px; }
  .sda .quiz-options { display:grid; gap:8px; margin-bottom:12px; }
  .sda .quiz-option { display:flex; align-items:center; gap:10px; text-align:left; background:var(--surface); border:1px solid var(--border); color:var(--text); padding:11px 12px; min-height:46px; border-radius:10px; width:100%; font-size:14px; }
  .sda .quiz-option:not(:disabled):hover,.sda .quiz-option.selected { border-color:var(--accent); background:var(--accent-soft); }
  .sda .quiz-option:disabled { opacity:1; cursor:default; }
  .sda .option-letter { width:27px; height:27px; border-radius:8px; display:grid; place-items:center; color:var(--muted); background:var(--surface-2); border:1px solid var(--border); flex:none; font-weight:700; }
  .sda .quiz-option.selected .option-letter { background:var(--accent); color:var(--surface); border-color:var(--accent); }
  .sda .option-copy { flex:1; min-width:0; overflow-wrap:anywhere; }
  .sda .option-result { margin-left:auto; font-weight:750; font-size:19px; }
  .sda .quiz-option.correct { color:var(--green); background:var(--green-bg); border-color:var(--green); }
  .sda .quiz-option.incorrect { color:var(--red); background:var(--red-bg); border-color:var(--red); }
  .sda .quiz-feedback { padding:12px; border-radius:10px; font-size:12px; }
  .sda .quiz-feedback.is-correct { background:var(--green-bg); color:var(--green); }
  .sda .quiz-feedback.is-wrong { background:var(--red-bg); color:var(--red); }
  .sda .quiz-feedback p { margin-top:5px; }
  .sda .interview-section h3 { margin-top:25px; font-size:16px; }
  .sda .interview-answer { background:var(--surface); padding:12px; border-radius:10px; font-size:13px; }
  .sda .quiz-invalid { border:1px solid var(--border); background:var(--surface); border-radius:14px; padding:16px; color:var(--muted); }
  .sda .quiz-invalid strong { color:var(--heading); }
  .sda .quiz-invalid p { margin:7px 0 12px; }
  .sda .jump-button { display:block; margin:0 auto 9px; background:var(--surface); color:var(--accent); border:1px solid var(--border); border-radius:20px; padding:7px 14px; font-size:12px; font-weight:650; box-shadow:var(--shadow); }
  .sda .processing { margin:14px auto; max-width:900px; display:flex; align-items:center; gap:10px; color:var(--muted); font-size:13px; }
  .sda .spinner { width:18px; height:18px; border-radius:50%; border:2px solid var(--border); border-top-color:var(--accent); animation:spin 0.8s linear infinite; }
  .sda .typing-dots { display:flex; gap:5px; align-items:center; min-height:18px; }
  .sda .typing-dots i { width:7px; height:7px; border-radius:50%; background:var(--accent); animation:pulse 1.2s ease-in-out infinite; }
  .sda .typing-dots i:nth-child(2){animation-delay:.15s}.sda .typing-dots i:nth-child(3){animation-delay:.3s}
  @keyframes spin{to{transform:rotate(360deg)}} @keyframes pulse{0%,100%{opacity:.35;transform:translateY(0)}50%{opacity:1;transform:translateY(-4px)}}
  .sda .composer-area { padding:13px 32px 16px; background:var(--bg); }
  .sda .composer { max-width:900px; margin:auto; border:1px solid var(--border); border-radius:17px; padding:12px 12px 10px; background:var(--surface); box-shadow:var(--shadow); transition:border-color .2s; }
  .sda .composer:focus-within { border-color:var(--accent); }
  .sda .composer textarea { width:100%; display:block; padding:5px 7px; resize:none; min-height:51px; border:0; outline:none!important; background:transparent; color:var(--text); font-size:14px; }
  .sda .composer textarea::placeholder { color:var(--muted); opacity:1; }
  .sda .composer textarea:disabled { opacity:1; }
  .sda .composer-bottom,.sda .composer-controls,.sda .composer-hint { display:flex; align-items:center; gap:10px; }
  .sda .composer-bottom { justify-content:space-between; padding:3px 3px 0; }
  .sda .context-chip { color:var(--accent); background:var(--accent-soft); border-radius:6px; padding:4px 8px; font-weight:600; font-size:10px; white-space:nowrap; }
  .sda .keyboard-hint,.sda .character-count { font-size:10px; color:var(--muted); }
  .sda .send-button { min-width:95px; padding:9px 15px; }
  .sda .send-button span { font-size:18px; line-height:1; }
  .sda .composer-note { font-size:10px; color:var(--muted); text-align:center; margin-top:8px; }
  .sda .toast-stack { position:fixed; top:18px; right:20px; z-index:1000; display:grid; gap:7px; max-width:min(390px,90vw); }
  .sda .toast { background:var(--surface); border:1px solid var(--border); box-shadow:0 5px 25px #12142825; padding:11px 14px; border-radius:12px; color:var(--text); display:flex; gap:10px; align-items:center; font-size:13px; }
  .sda .toast>span { color:var(--accent); font-weight:750; } .sda .toast.success>span { color:var(--green); } .sda .toast.error>span { color:var(--red); }
  .sda ::-webkit-scrollbar { width:7px; height:7px; } .sda ::-webkit-scrollbar-thumb { background:#7f85a250; border-radius:10px; }
  @media(max-width:900px){.sda{grid-template-columns:235px minmax(0,1fr)}.sda .sidebar{padding:19px 13px 14px}.sda .topbar,.sda .workbar{padding-left:20px;padding-right:20px}.sda .chat-scroll,.sda .composer-area{padding-left:18px;padding-right:18px}.sda .keyboard-hint{display:none}.sda .suggestion-grid{grid-template-columns:1fr}.sda .suggestion{min-height:65px;flex-direction:row;align-items:center;padding-right:35px}}
  @media(max-width:650px){
    .sda{display:flex;flex-direction:column;height:100vh;height:100dvh;overflow:hidden}
    .sda .sidebar{display:none;position:fixed;inset:0 auto 0 0;width:min(300px,85vw);z-index:1100;padding:20px 16px;overflow-y:auto;box-shadow:12px 0 35px #0005}
    .sda.nav-open .sidebar{display:flex}
    .sda .mobile-close{display:grid;place-items:center;align-self:flex-end;width:34px;height:34px;background:#ffffff12;color:var(--nav-text);border-radius:9px;font-size:21px}
    .sda .nav-backdrop{display:block;position:fixed;inset:0;border-radius:0;background:#11132699;z-index:1090}
    .sda .mobile-menu{display:grid;place-items:center;flex:none;width:37px;height:37px;border:1px solid var(--border);border-radius:10px;background:var(--surface-2);color:var(--text);font-size:19px}
    .sda .workspace{flex:1;min-height:0;min-width:0}
    .sda .topbar{padding:12px 13px;gap:7px}.sda .topbar-title{gap:8px}.sda .breadcrumb{font-size:10px}.sda .topbar h1{font-size:19px}.sda .topbar-actions{gap:6px}
    .sda .status-pill{display:none}.sda .theme-toggle{width:36px;height:36px}
    .sda .workbar{padding:0 14px}.sda .memory-caption{font-size:10px}.sda .chat-scroll{padding:18px 12px}
    .sda .welcome{padding:16px 0}.sda .welcome h2{font-size:26px}.sda .hero-icon{height:55px;width:55px;font-size:34px;margin-bottom:14px;border-radius:17px}.sda .welcome>p{font-size:13px;margin-bottom:15px}
    .sda .message-row{gap:7px}.sda .avatar{width:27px;height:27px;border-radius:8px;font-size:14px}.sda .message-content{padding:12px;font-size:14px}
    .sda .quiz-panel{padding:12px}.sda .quiz-question{padding:12px}.sda .quiz-top h2{font-size:20px}
    .sda .composer-area{padding:9px 12px 12px}.sda .context-chip{font-size:9px}.sda .character-count{display:none}
  }
  @media(prefers-reduced-motion:reduce){.sda *, .sda *::before, .sda *::after{scroll-behavior:auto!important;animation-duration:.01ms!important;transition-duration:.01ms!important}}
`;

const ACCOUNT_STYLES = `
  .sda.auth-screen { display:flex; align-items:stretch; justify-content:center; overflow:auto; padding:30px; }
  .sda .auth-layout { width:min(1060px,100%); margin:auto; display:grid; grid-template-columns:1fr 1fr; border:1px solid var(--border); border-radius:25px; background:var(--surface); box-shadow:var(--shadow); overflow:hidden; min-height:560px; }
  .sda .auth-story { padding:44px; color:#fff; background:radial-gradient(ellipse at 10% 0%,#7055dc 0%,transparent 56%),linear-gradient(145deg,#28204e,#16172e); display:flex; flex-direction:column; justify-content:space-between; gap:32px; }
  .sda .auth-story .brand small { color:#d1c9ff; }
  .sda .auth-story h1 { color:#fff!important; font-size:clamp(28px,3.5vw,46px); line-height:1.16; letter-spacing:-1.6px; }
  .sda .auth-story p { color:#e2ddf7; margin-top:15px; max-width:400px; }
  .sda .auth-story ul { margin:24px 0 0; padding:0; list-style:none; display:grid; gap:11px; color:#eeeaff; }
  .sda .auth-form { padding:40px; display:flex; flex-direction:column; justify-content:center; gap:14px; min-width:0; }
  .sda .auth-form h2 { color:var(--heading)!important; opacity:1!important; -webkit-text-fill-color:var(--heading)!important; font-size:27px; letter-spacing:-.7px; }
  .sda .auth-form p { color:var(--muted); font-size:13px; }
  .sda .auth-form label { display:flex; flex-direction:column; gap:5px; color:var(--text); font-weight:650; font-size:12px; }
  .sda .auth-form input { font:inherit; width:100%; border:1px solid var(--border); border-radius:10px; background:var(--surface-2); color:var(--text); padding:11px 13px; outline-offset:3px; }
  .sda .auth-tabs { display:grid; grid-template-columns:repeat(3,1fr); gap:4px; padding:4px; border-radius:11px; background:var(--surface-2); border:1px solid var(--border); }
  .sda .auth-tabs button { padding:9px 5px; background:transparent; color:var(--muted); border-radius:8px; font-weight:650; }
  .sda .auth-tabs button.active { color:var(--accent); background:var(--surface); box-shadow:var(--shadow); }
  .sda .auth-error { padding:10px 12px; border-radius:9px; background:var(--red-bg); color:var(--red); overflow-wrap:anywhere; }
  .sda .auth-theme { position:fixed; top:16px; right:16px; z-index:5; }
  /* The outer sidebar scrolls; its history section must never shrink to zero. */
  .sda .sidebar { min-height:0; overflow-y:auto; }
  .sda .sidebar > * { flex-shrink:0; }
  .sda .history-panel { flex:0 0 auto; display:flex; flex-direction:column; gap:8px; min-width:0; border:1px solid var(--nav-border); border-radius:12px; padding:10px 8px; background:#ffffff06; }
  .sda .history-heading { display:flex; align-items:center; gap:7px; padding:2px 4px; }
  .sda .history-heading h2 { color:var(--nav-text)!important; font-size:13px; font-weight:700; line-height:1.4; margin:0; }
  .sda .history-count { color:var(--nav-muted); font-size:10px; font-weight:650; border-radius:8px; padding:1px 6px; background:#ffffff10; }
  .sda .history-refresh { margin-left:auto; display:grid; place-items:center; background:#ffffff0d; color:var(--nav-text); font-size:17px; border-radius:7px; width:28px; height:28px; flex:none; }
  .sda .history-refresh:not(:disabled):hover { background:#ffffff20; }
  .sda .work-list { display:flex; flex-direction:column; flex:0 0 auto; gap:5px; max-height:220px; overflow-y:auto; overflow-x:hidden; scrollbar-width:thin; scrollbar-color:#5c6083 transparent; }
  .sda .work-list:not(:empty) { min-height:48px; }
  .sda .work-row { display:flex; gap:3px; align-items:center; min-width:0; }
  .sda .work-row .work-item { flex:1; width:auto; min-width:0; }
  .sda .workspace-delete { display:grid; place-items:center; flex:none; width:32px; height:36px; border-radius:8px; color:var(--nav-muted); background:transparent; }
  .sda .workspace-delete:not(:disabled):hover { color:#ffaaaa; background:#fa707020; }
  .sda .upload-error { color:#ffb5b5; background:#ed6b6b12; border:1px solid #ed6b6b45; border-radius:8px; padding:8px; font-size:11px; overflow-wrap:anywhere; }
  .sda .topbar-upload { flex:none; white-space:nowrap; padding:8px 12px; font-size:12px; }
  @media(max-width:600px) { .sda .topbar-upload { padding:8px 10px; } .sda .topbar-upload span {display:none;} }
  .sda .work-item { display:flex; flex:0 0 auto; align-items:center; gap:9px; color:var(--nav-text); background:#ffffff07; border:1px solid transparent; border-radius:9px; text-align:left; padding:9px 8px; min-height:48px; min-width:0; width:100%; }
  .sda .work-icon { flex:none; color:#c9bdff; font-size:16px; }
  .sda .work-info { display:flex; flex-direction:column; flex:1; min-width:0; }
  .sda .work-info strong { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; font-size:12px; font-weight:650; color:var(--nav-text); }
  .sda .work-info small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; color:var(--nav-muted); font-size:10px; }
  .sda .work-item.active { background:#9b86ff25; border-color:#9b86ff66; }
  .sda .work-item:not(:disabled):hover { background:#ffffff15; }
  .sda .work-item .current-mark { margin-left:auto; flex:none; color:#c9bdff; font-size:12px; }
  .sda .history-panel .sidebar-empty { padding:8px 4px; line-height:1.5; }
  .sda .account-box { display:flex; align-items:center; gap:9px; padding:9px 5px; min-width:0; }
  .sda .account-badge { display:grid; place-items:center; width:34px; height:34px; border-radius:9px; background:#a391ff29; color:#ded5ff; flex:none; font-weight:750; }
  .sda .account-info { flex:1; min-width:0; }
  .sda .account-info strong,.sda .account-info small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .sda .account-info small { color:var(--nav-muted); text-transform:capitalize; }
  .sda .logout-btn { padding:7px; color:var(--nav-text); background:#ffffff0b; border-radius:8px; font-size:11px; }
  .sda .workspace-title { overflow-wrap:anywhere; }
  .sda .workspace-notice { padding:12px 24px; background:var(--surface); color:var(--muted); border-bottom:1px solid var(--border); font-size:12px; }
  .sda .protected-image { width:100%; display:grid; gap:4px; font-size:12px; color:var(--muted); }
  .sda .protected-image img { width:100%; object-fit:contain; border-radius:10px; }
  @media(max-width:700px) { .sda.auth-screen { padding:12px; } .sda .auth-layout { grid-template-columns:1fr; min-height:0; } .sda .auth-story { padding:22px; gap:16px; } .sda .auth-story h1 { font-size:26px; } .sda .auth-story ul { display:none; } .sda .auth-form { padding:24px; } }
`;

function AuthScreen({ onAuthenticated, notice, checking, retry, recover, hasSavedSession }) {
  const [mode, setMode] = useState("login");
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [dark, setDark] = useState(initialDarkMode);
  const lock = useRef(false);
  useEffect(() => { try { localStorage.setItem(THEME_KEY,dark?"dark":"light"); } catch {} },[dark]);
  async function submit(event, guest=false) {
    event?.preventDefault();
    if (lock.current) return;
    lock.current=true; setPending(true); setError("");
    try {
      const path=guest?"guest":mode==="register"?"register":"login";
      const body=guest?undefined:mode==="register"?{display_name:name.trim(),password}:{account_id:mode==="admin"?"ADMIN001":id.trim(),password};
      const { data }=await axios.post(`${BASE_URL}/auth/${path}`,body,{timeout:REQUEST_TIMEOUT_MS});
      if (!data.access_token || !data.user?.account_id) throw new Error("Unexpected login response.");
      setPassword("");
      onAuthenticated(data.access_token,data.user);
    } catch(e) { setError(apiError(e,"Could not authenticate.")); }
    finally { lock.current=false;setPending(false); }
  }
  return <div className={"sda auth-screen"+(dark?" dark":"")}>
    <style>{PREMIUM_STYLES+ACCOUNT_STYLES}</style>
    <button className="theme-toggle auth-theme" onClick={()=>setDark(x=>!x)} aria-label="Toggle theme">{dark?"☀":"☾"}</button>
    <div className="auth-layout">
      <section className="auth-story">
        <div className="brand"><div className="brand-icon">✦</div><div><strong>DocuMind AI</strong><small>AI-Powered Document Intelligence</small></div></div>
        <div><h1>Understand your documents. Remember what matters.</h1><p>Ask questions, explore source citations and turn your documents into personalized study material.</p><ul><li>✓ Private document workspaces</li><li>✓ Multilingual document intelligence</li><li>✓ Saved conversations and study tools</li></ul></div>
        <small>Document Studio</small>
      </section>
      <form className="auth-form" onSubmit={submit}>
        <h2>{checking?"Checking your session…":mode==="register"?"Create your account":mode==="admin"?"Administrator access":"Welcome back"}</h2>
        {notice&&<p role="status">{notice}</p>}
        {checking ? <button type="button" className="secondary" onClick={retry}>Cancel and sign in</button> : <>
          <div className="auth-tabs" aria-label="Account type">{[["login","User"],["register","Register"],["admin","Admin"]].filter(([m])=>m!=="register"||ALLOW_REGISTRATION).map(([m,label])=><button type="button" key={m} className={mode===m?"active":""} aria-pressed={mode===m} disabled={pending} onClick={()=>{setMode(m);setError("");setPassword("");}}>{label}</button>)}</div>
          {mode==="register"?<label>Display name<input autoComplete="name" required maxLength={120} value={name} onChange={e=>setName(e.target.value)} disabled={pending}/></label>:<label>Account ID<input autoComplete="username" required value={mode==="admin"?"ADMIN001":id} placeholder="USER001" readOnly={mode==="admin"} onChange={e=>setId(e.target.value)} disabled={pending}/></label>}
          <label>Password<input type="password" required maxLength={128} autoComplete={mode==="register"?"new-password":"current-password"} minLength={mode==="register"?15:undefined} value={password} onChange={e=>setPassword(e.target.value)} disabled={pending}/></label>
          {mode==="register"&&<p>Choose at least 15 characters. Keep your assigned account ID for future logins.</p>}
          {error&&<div className="auth-error" role="alert">{error}</div>}
          <button type="submit" className="primary" disabled={pending}>{pending?"Please wait…":mode==="register"?"Create account":"Sign in"}</button>
          {ALLOW_GUESTS&&<button type="button" className="secondary" disabled={pending} onClick={e=>submit(e,true)}>Continue as guest</button>}
          {hasSavedSession&&<button type="button" className="secondary" disabled={pending} onClick={recover}>Retry saved session</button>}
          {ALLOW_GUESTS&&<p>Guest access is temporary. A guest account cannot be recovered after signing out.</p>}
        </>}
      </form>
    </div>
  </div>;
}

export default function App() {
  const [token,setToken]=useState(readToken);
  const [adminView,setAdminView]=useState(true);
  const tokenRef=useRef(token);
  const [user,setUser]=useState(null);
  const [notice,setNotice]=useState("");
  const [checking,setChecking]=useState(Boolean(token));
  const [attempt,setAttempt]=useState(0);
  const accept=useCallback((nextToken,nextUser)=>{
    setAdminView(true);tokenRef.current=nextToken; storeToken(nextToken);setToken(nextToken);setUser(nextUser);setChecking(false);setNotice("");
  },[]);
  const forget=useCallback((message="",expectedToken=null)=>{
    if(expectedToken!==null && tokenRef.current!==expectedToken)return;
    setAdminView(true);tokenRef.current=""; storeToken("");setToken("");setUser(null);setChecking(false);setNotice(message);
  },[]);
  useEffect(()=>{
    if(!token||user)return;
    const controller=new AbortController();
    axios.get(`${BASE_URL}/auth/me`,{headers:authHeaders(token),signal:controller.signal,timeout:15000})
      .then(({data})=>{ if(!controller.signal.aborted&&tokenRef.current===token){setUser(data);setChecking(false);} })
      .catch(e=>{if(!controller.signal.aborted&&tokenRef.current===token){if(e?.response?.status===401){forget("Your session expired. Please sign in again.",token);}else{setChecking(false);setNotice("Could not verify the saved session. Check the backend and retry.");}}});
    return ()=>controller.abort();
  },[token,user,forget,attempt]);
  async function logout(){
    try{await axios.post(`${BASE_URL}/auth/logout`,{}, {headers:authHeaders(token),timeout:15000});forget("Signed out.",token);}
    catch(e){forget(e?.response?.status===401?"Session expired.":"Signed out locally. The server could not confirm token revocation.",token);}
  }
  if(!token||!user)return <AuthScreen onAuthenticated={accept} checking={checking} notice={notice} retry={()=>forget()} hasSavedSession={Boolean(token)} recover={()=>{setChecking(true);setAttempt(a=>a+1);}}/>;
  const onExpired=()=>forget("Your session expired. Please sign in again.",token);
  if(user.role==="admin"&&adminView)return <Suspense fallback={<div role="status" style={{padding:32,color:"#182033",background:"#f5f6fa",minHeight:"100vh"}}>Loading administrator dashboard…</div>}><AdminDashboard key={token} token={token} user={user} baseURL={BASE_URL} onLogout={logout} onExpired={onExpired} onOpenStudio={()=>setAdminView(false)}/></Suspense>;
  return <DocumentStudio key={token} token={token} user={user} onLogout={logout} onExpired={onExpired} onOpenAdmin={user.role==="admin"?()=>setAdminView(true):null}/>;
}

function ProtectedImage({src,token,workspaceId,index}) {
  const [url,setUrl]=useState("");
  const [error,setError]=useState(false);
  useEffect(()=>{
    let objectURL;const controller=new AbortController();
    setUrl("");setError(false);
    async function load(){
      try{
        const base=new URL(BASE_URL,window.location.origin);
        const target=new URL(src,base);
        const prefix=base.pathname+"/images/";
        if(!target.pathname.startsWith(prefix) || !/^[0-9a-f]{32}\/[0-9a-f]{32}_page[1-9][0-9]*_[0-9]+\.(png|jpg|jpeg|gif|bmp|webp|tiff|jpx)$/.test(target.pathname.slice(prefix.length)))throw new Error("Invalid image address.");
        // Always send credentials to the configured API origin, never to a returned host.
        const safeURL=new URL(target.pathname,base.origin);
        const response=await fetch(safeURL,{headers:{...authHeaders(token),"X-Session-ID":workspaceId},signal:controller.signal,redirect:"error"});
        if(!response.ok || !response.headers.get("content-type")?.startsWith("image/")) throw new Error("Image unavailable.");
        const blob=await response.blob();
        if(controller.signal.aborted)return;
        objectURL=URL.createObjectURL(blob);setUrl(objectURL);
      }catch{if(!controller.signal.aborted)setError(true);}
    }
    load();
    return()=>{controller.abort();if(objectURL)URL.revokeObjectURL(objectURL);};
  },[src,token,workspaceId]);
  return <div className="protected-image">{error?"Image unavailable":url?<a href={url} target="_blank" rel="noopener noreferrer"><img src={url} alt={`Document image ${index+1}`}/></a>:"Loading image…"}</div>;
}

function restoreMessage(row) {
  const detail=row.details||{};
  const intent=detail.response_type||detail.intent||"query";
  if(row.role==="user")return {id:row.id,savedId:row.id,role:"user",content:row.content};
  if(["summary","quiz","interview","clarify"].includes(intent)){
    // The standalone quiz endpoint can return mixed MCQ/interview items.
    const restored=studyResultToMessage({intent,content:row.content,language:detail.language},"");
    if(restored.type==="quiz-error")return {id:row.id,savedId:row.id,role:"ai",type:"summary",content:row.content};
    return {id:row.id,savedId:row.id,role:"ai",...restored};
  }
  return {id:row.id,savedId:row.id,role:"ai",type:"query",content:row.content,sources:row.sources||[],citationValidation:detail.citation_validation||null,standaloneQuestion:detail.standalone_question||""};
}

// ─── Step 23.6: financial analysis ─────────────────────────────────────────────
const FINANCIAL_STYLES = `
  .sda .workspace-tabs { display:flex; align-items:stretch; gap:24px; min-width:0; }
  .sda .workspace-tab { display:flex; align-items:center; gap:8px; white-space:nowrap; position:relative; padding:13px 0; background:transparent; color:var(--muted); font-size:13px; font-weight:650; border-radius:0; }
  .sda .workspace-tab.active { color:var(--accent); }
  .sda .workspace-tab.active::after { content:""; position:absolute; inset:auto 0 0; height:2px; border-radius:2px; background:var(--accent); }
  .sda .finance-icon { color:#72dbbd; background:#51c69d20; }
  .sda .finance-nav.active { border-color:#a391ff55; background:#a391ff16; }
  .sda .chat-scroll[hidden], .sda .composer-area[hidden] { display:none!important; }
  .sda .finance-scroll { flex:1; min-height:0; min-width:0; overflow:auto; padding:28px 32px 38px; }
  .sda .finance-panel { max-width:1040px; margin:0 auto; display:grid; gap:18px; }
  .sda .finance-heading { display:flex; gap:14px; align-items:flex-start; }
  .sda .finance-symbol { display:grid; place-items:center; width:48px; height:48px; flex:none; border-radius:14px; background:var(--accent-soft); color:var(--accent); font-weight:750; font-size:25px; }
  .sda .finance-heading h2 { font-size:clamp(22px,2.6vw,30px); font-weight:750; letter-spacing:-.7px; line-height:1.2; }
  .sda .finance-heading p,.sda .finance-muted { color:var(--muted); font-size:12px; }
  .sda .finance-heading p { margin-top:5px; }
  .sda .finance-card { background:var(--surface); border:1px solid var(--border); border-radius:16px; padding:20px; box-shadow:var(--shadow); min-width:0; }
  .sda .finance-controls { display:flex; gap:12px; align-items:flex-end; }
  .sda .finance-select-wrap { flex:1; min-width:0; display:grid; gap:6px; }
  .sda .finance-select-wrap label { color:var(--heading); font-weight:650; font-size:12px; }
  .sda .finance-select-wrap select { width:100%; min-width:0; height:43px; border:1px solid var(--border); border-radius:10px; background:var(--surface-2); color:var(--text); padding:8px 12px; }
  .sda .finance-controls .primary { min-height:43px; flex:none; }
  .sda .finance-privacy { color:var(--muted); font-size:11px; margin-top:12px; line-height:1.6; }
  .sda .finance-state { display:grid; gap:8px; }
  .sda .finance-state h3 { font-size:16px; }
  .sda .finance-error { background:var(--red-bg); color:var(--red); padding:14px; border:1px solid var(--border); border-radius:12px; overflow-wrap:anywhere; }
  .sda .finance-warnings { display:grid; gap:5px; background:var(--surface-2); border:1px solid var(--border); border-left:3px solid #b78339; border-radius:12px; padding:14px 16px; }
  .sda .finance-warnings ul,.sda .finance-issues { margin:3px 0 0; padding-left:20px; font-size:12px; overflow-wrap:anywhere; }
  .sda .finance-report { display:grid; gap:16px; min-width:0; }
  .sda .finance-report-header { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap; }
  .sda .finance-report-header h3 { font-size:22px; letter-spacing:-.4px; overflow-wrap:anywhere; }
  .sda .finance-report-header p { overflow-wrap:anywhere; }
  .sda .finance-badge { font-size:11px; font-weight:700; padding:5px 10px; border-radius:999px; background:var(--accent-soft); color:var(--accent); text-transform:capitalize; display:inline-flex; align-items:center; gap:5px; flex:none; }
  .sda .finance-badge.good { color:var(--green); background:var(--green-bg); }
  .sda .finance-badge.bad { color:var(--red); background:var(--red-bg); }
  .sda .finance-badge.neutral { color:var(--muted); background:var(--surface-2); border:1px solid var(--border); }
  .sda .finance-metrics { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; }
  .sda .finance-metric { min-width:0; display:grid; align-content:start; gap:7px; padding:17px; border:1px solid var(--border); border-radius:13px; background:var(--surface-2); }
  .sda .finance-metric.total { background:var(--accent-soft); border-color:var(--accent); }
  .sda .finance-metric .finance-value { font-size:clamp(19px,2.6vw,27px); font-weight:740; line-height:1.25; letter-spacing:-.5px; }
  .sda .finance-label { color:var(--muted); font-size:11px; font-weight:650; }
  .sda .finance-value { display:block; font-weight:650; color:var(--text); font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
  .sda .finance-value.missing { font-size:13px; font-weight:500; color:var(--muted); letter-spacing:0; }
  .sda .finance-refs { display:flex; flex-wrap:wrap; gap:4px; margin-top:3px; }
  .sda .finance-ref { display:inline-block; border-radius:5px; padding:1px 5px; color:var(--accent); background:var(--accent-soft); font-size:10px; font-weight:650; }
  .sda .finance-details { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:16px 20px; }
  .sda .finance-detail { min-width:0; display:grid; align-content:start; gap:4px; }
  .sda .finance-card h4 { font-size:16px; font-weight:720; margin-bottom:12px; }
  .sda .finance-table-wrap { overflow-x:auto; }
  .sda .finance-table { width:100%; border-collapse:collapse; text-align:left; min-width:520px; font-size:13px; }
  .sda .finance-table th { background:var(--surface-2); color:var(--muted); font-size:11px; font-weight:700; }
  .sda .finance-table th,.sda .finance-table td { padding:12px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
  .sda .finance-table td:first-child { width:40%; overflow-wrap:anywhere; }
  .sda .finance-table td:not(:first-child),.sda .finance-table th:not(:first-child) { text-align:right; }
  .sda .finance-table td:not(:first-child) .finance-refs { justify-content:flex-end; }
  .sda .finance-checks { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  .sda .finance-check { display:grid; align-content:start; gap:9px; padding:15px; border:1px solid var(--border); border-radius:12px; min-width:0; }
  .sda .finance-check-head { display:flex; justify-content:space-between; align-items:center; gap:7px; flex-wrap:wrap; font-weight:650; }
  .sda .finance-arithmetic { display:grid; gap:5px; margin:0; }
  .sda .finance-arithmetic div { display:flex; justify-content:space-between; gap:8px; font-size:12px; }
  .sda .finance-arithmetic dt { color:var(--muted); }
  .sda .finance-arithmetic dd { margin:0; overflow-wrap:anywhere; text-align:right; font-weight:650; }
  .sda .finance-evidence { display:grid; gap:8px; }
  .sda .finance-source { border:1px solid var(--border); background:var(--surface-2); border-radius:10px; min-width:0; }
  .sda .finance-source summary { cursor:pointer; padding:11px 13px; overflow-wrap:anywhere; font-size:12px; font-weight:650; color:var(--text); }
  .sda .finance-source pre { font-family:inherit; font-size:12px; line-height:1.6; white-space:pre-wrap; overflow-wrap:anywhere; padding:0 13px 13px; margin:0; color:var(--text); max-height:280px; overflow:auto; }
  .sda .finance-footer-note { font-size:11px; color:var(--muted); text-align:center; margin:4px 0; }
  @media(max-width:900px) { .sda .finance-scroll { padding:20px 18px 30px; } .sda .finance-details { grid-template-columns:repeat(2,minmax(0,1fr)); } .sda .workspace-tabs { gap:15px; } }
  @media(max-width:650px) { .sda .finance-scroll { padding:16px 12px 24px; } .sda .finance-card { padding:14px; } .sda .finance-controls { flex-direction:column; align-items:stretch; } .sda .finance-metrics { grid-template-columns:1fr; gap:8px; } .sda .finance-metric { padding:13px; } .sda .finance-checks { grid-template-columns:1fr; } .sda .workspace-tabs { gap:14px; } .sda .workspace-tab { font-size:11.5px; gap:5px; } .sda .workbar .memory-caption { display:none; } }
`;

function FinancialValue({ field }) {
  const value = typeof field?.value === "string" && field.value.trim() ? field.value : null;
  const ids = Array.isArray(field?.source_ids) ? [...new Set(field.source_ids.filter(id => typeof id === "string"))] : [];
  return <div><span className={"finance-value" + (value === null ? " missing" : "")}>{value ?? "Not extracted"}</span>
    {value !== null && ids.length > 0 && <div className="finance-refs" aria-label="Reported source references">{ids.map(id => <span key={id} className="finance-ref">{id}</span>)}</div>}
  </div>;
}

function FinancialReport({ result }) {
  const data = result.analysis;
  const sources = Array.isArray(result.sources) ? result.sources : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const coverage = result.coverage;
  const indexed = Array.isArray(coverage?.indexed_pages) ? coverage.indexed_pages.length : null;
  const sourceCheck = result.validation?.source_validation;
  const amountCheck = result.validation?.amount_validation;
  const sourceStatus = sourceCheck?.passed === true ? "References match" : sourceCheck?.passed === false ? "Review needed" : "Not checked";
  const amountStatus = amountCheck?.status === "matched" ? "Amounts match" : amountCheck?.status === "mismatch" ? "Mismatch" : "Not checked";
  const items = Array.isArray(data?.line_items) ? data.line_items : [];
  const fields = [
    ["Vendor", "vendor"], ["Document number", "document_number"], ["Document date", "document_date"],
    ["Due date", "due_date"], ["Currency", "currency"], ["Discount", "discount"],
    ["Payment status", "payment_status"], ["Payment method", "payment_method"],
  ];
  return <div className="finance-report">
    <section className="finance-card finance-report-header">
      <div><h3>{result.document_type === "unknown" ? "Document type not recognized" : "Analysis result"}</h3><p className="finance-muted">{result.filename}{indexed !== null && Number.isInteger(coverage?.page_count) ? ` · ${indexed} of ${coverage.page_count} pages indexed` : ""}</p></div>
      <span className="finance-badge">{result.document_type || "Unknown"}</span>
    </section>
    {warnings.length > 0 && <div className="finance-warnings" role="status"><strong>Review notes</strong><ul>{warnings.map((warning, i) => <li key={i}>{String(warning)}</li>)}</ul></div>}
    {result.status === "unsupported" ? <section className="finance-card finance-state"><h3>Not a supported financial document</h3><p className="finance-muted">{result.message || "Choose an invoice, bill or receipt, or use AI conversation for other documents."}</p></section> : data && <>
      <section className="finance-card"><h4>Reported amounts</h4>
        <div className="finance-metrics">{[["Subtotal", "subtotal"], ["Tax", "tax"], ["Total amount", "total_amount"]].map(([label, key]) => <div key={key} className={"finance-metric" + (key === "total_amount" ? " total" : "")}><span className="finance-label">{label}</span><FinancialValue field={data[key]}/></div>)}</div>
      </section>
      <section className="finance-card"><h4>Document details</h4><div className="finance-details">{fields.map(([label, key]) => <div className="finance-detail" key={key}><span className="finance-label">{label}</span><FinancialValue field={data[key]}/></div>)}</div></section>
      <section className="finance-card"><h4>Line items ({items.length})</h4>
        {items.length ? <div className="finance-table-wrap" tabIndex={0} aria-label="Scrollable line items table"><table className="finance-table"><thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Unit price</th><th scope="col">Amount</th></tr></thead><tbody>
          {items.map((item, i) => <tr key={i}>{["description","quantity","unit_price","amount"].map(key => <td key={key}><FinancialValue field={item?.[key]}/></td>)}</tr>)}
        </tbody></table></div> : <p className="finance-muted">No line items were extracted.</p>}
      </section>
      <section className="finance-card"><h4>Validation</h4><div className="finance-checks">
        <div className="finance-check"><div className="finance-check-head">Source references <span className={"finance-badge " + (sourceCheck?.passed === true ? "good" : sourceCheck?.passed === false ? "bad" : "neutral")}>{sourceStatus}</span></div>
          <p className="finance-muted">Checks citation IDs and literal text matches; not factual or semantic verification.</p>
          {Array.isArray(sourceCheck?.issues) && sourceCheck.issues.length > 0 && <ul className="finance-issues">{sourceCheck.issues.map((issue, i) => <li key={i}>{String(issue)}</li>)}</ul>}
        </div>
        <div className="finance-check"><div className="finance-check-head">Amount consistency <span className={"finance-badge " + (amountCheck?.status === "matched" ? "good" : amountCheck?.status === "mismatch" ? "bad" : "neutral")}>{amountStatus}</span></div>
          {amountCheck?.status === "matched" || amountCheck?.status === "mismatch" ? <><dl className="finance-arithmetic">{[["Reported total","reported_total"],["Calculated total","calculated_total"],["Difference","difference"]].map(([label,key]) => <div key={key}><dt>{label}</dt><dd>{amountCheck[key] ?? "Not available"}</dd></div>)}</dl><p className="finance-muted">{amountCheck.basis || "Reported amounts only."}{amountCheck.tax_reported === false ? " Tax not reported." : ""}{amountCheck.discount_reported === false ? " Discount not reported." : ""}</p></> : <p className="finance-muted">{amountCheck?.reason || "No supported arithmetic check was returned."}</p>}
        </div>
      </div></section>
    </>}
    {sources.length > 0 && <section className="finance-card"><h4>Source evidence ({sources.length})</h4><div className="finance-evidence">{sources.map((source, i) => <details className="finance-source" key={i}><summary>{source.source_id} · {source.source || result.filename} · Page {source.page ?? "unknown"}</summary><pre>{source.content}</pre></details>)}</div></section>}
    <p className="finance-footer-note">AI extraction may be inaccurate. Review the original document before using these values. This is not an authenticity or tax-compliance check.</p>
  </div>;
}

function FinancialPanel({ documents, selectedId, onSelect, onAnalyze, busy, analyzing, result, error, onUpload }) {
  return <section className="finance-scroll" aria-label="Financial analysis">
    <div className="finance-panel">
      <div className="finance-heading"><span className="finance-symbol" aria-hidden="true">▤</span><div><h2>Financial Analysis</h2><p>Extract amounts, line items and payment details from an invoice, bill or receipt.</p></div></div>
      <div className="finance-card">
        {documents.length ? <div className="finance-controls"><div className="finance-select-wrap"><label htmlFor="financial-document">Document</label><select id="financial-document" value={selectedId} disabled={busy} onChange={event => onSelect(event.target.value)}>{documents.map(doc => <option key={doc.id} value={doc.id}>{doc.filename}{doc.pages != null ? ` · ${doc.pages} page(s)` : ""} · {doc.id.slice(0, 8)}</option>)}</select></div><button className="primary" disabled={busy || !selectedId} onClick={onAnalyze}>{analyzing ? "Analyzing…" : "Analyze document"} <span aria-hidden="true">✦</span></button></div> :
          <div className="finance-state"><h3>Upload a document first</h3><p className="finance-muted">Add an invoice, bill or receipt (PDF or image) to this workspace.</p><div><button className="primary" disabled={busy} onClick={onUpload}>Add document</button></div></div>}
        <p className="finance-privacy">Analysis sends selected document text to the configured AI service. Use documents you are authorized to process. Results are not saved to chat history. The current backend supports up to 12,000 indexed text characters per analysis.</p>
      </div>
      {analyzing && <section className="finance-card finance-state" role="status" aria-live="polite"><div className="processing"><div className="spinner"/>Analyzing the selected document…</div><p className="finance-muted">Classifying, extracting and checking reported values.</p></section>}
      {error && <div className="finance-error" role="alert">{error}</div>}
      {result && !analyzing && <FinancialReport result={result}/>}
    </div>
  </section>;
}

function DocumentStudio({token,user,onLogout,onExpired,onOpenAdmin}) {
  const [sessionId, setSessionId] = useState("");
  const [workspaces,setWorkspaces]=useState([]);
  const [workspaceError,setWorkspaceError]=useState("");
  const [initializing,setInitializing]=useState(true);
  const [workspaceTitle,setWorkspaceTitle]=useState("");
  const onExpiredRef=useRef(onExpired);onExpiredRef.current=onExpired;
  const client=useMemo(()=>{
    const instance=axios.create({baseURL:BASE_URL,headers:authHeaders(token),timeout:REQUEST_TIMEOUT_MS});
    instance.interceptors.response.use(r=>r,e=>{if(e?.response?.status===401)onExpiredRef.current();return Promise.reject(e);});
    return instance;
  },[token]);
  const sessionHeaders=id=>({...authHeaders(token),"X-Session-ID":id});
  const [resetting, setResetting] = useState(false);
  const busyRef = useRef(false);
  const uploadInputRef = useRef(null);
  const [pdfMeta, setPdfMeta] = useState(null);
  const [workspaceView, setWorkspaceView] = useState("chat");
  const [financialDocumentId, setFinancialDocumentId] = useState("");
  const [financialResult, setFinancialResult] = useState(null);
  const [financialError, setFinancialError] = useState("");
  const [analyzingFinancial, setAnalyzingFinancial] = useState(false);
  const financialRequestRef = useRef(null);
  const financialDocs = pdfMeta?.documents || [];
  const selectedFinancialId = financialDocs.some(doc => doc.id === financialDocumentId) ? financialDocumentId : financialDocs[0]?.id || "";
  const [question, setQuestion] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [language, setLanguage] = useState("English");
  const [thinking, setThinking] = useState(false);
  const [thinkingLabel, setThinkingLabel] = useState("");
  const [images, setImages] = useState([]);
  const [showDocumentImages, setShowDocumentImages] = useState(false);
  const [messages, setMessages] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [dark, setDark] = useState(initialDarkMode);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const mobileToggleRef = useRef(null);
  const mobileCloseRef = useRef(null);
  const chatEndRef = useRef(null);
  const chatScrollRef = useRef(null);
  const lastMessageRef = useRef(null);
  const composerRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const previousMessageCount = useRef(0);
  const busy = initializing || thinking || uploading || resetting || analyzingFinancial;

  useEffect(() => () => financialRequestRef.current?.abort(), []);

  useEffect(() => {
    const oldTitle = document.title;
    document.title = "✦ DocuMind AI — AI-Powered Document Intelligence";
    return () => { document.title = oldTitle; };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(THEME_KEY, dark ? "dark" : "light"); }
    catch { /* theme still works when storage is unavailable */ }
  }, [dark]);

  // Keyboard-friendly mobile navigation. Escape returns focus to its trigger.
  useEffect(() => {
    if (!mobileNavOpen) return;
    mobileCloseRef.current?.focus();
    const onKey = (event) => {
      if (event.key === "Escape") {
        setMobileNavOpen(false);
        mobileToggleRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileNavOpen]);

  // Keep a new quiz at its beginning; avoid dragging readers down mid-response.
  useEffect(() => {
    if (workspaceView !== "chat") return;
    const isNew = messages.length > previousMessageCount.current;
    previousMessageCount.current = messages.length;
    if (isNew && messages.at(-1)?.type === "quiz") {
      stickToBottomRef.current = false;
      const el = chatScrollRef.current;
      const row = lastMessageRef.current;
      if (el && row) el.scrollTo({ top: el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - 12, behavior: "smooth" });
    } else if (isNew || stickToBottomRef.current) {
      const el = chatScrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: thinking ? "auto" : "smooth" });
    }
    if (!messages.length) {
      stickToBottomRef.current = true;
      setShowJump(false);
    }
  }, [messages, thinking, workspaceView]);

  // ── Toast ─────────────────────────────────────────────────────────────────────
  const showToast = (message, type = "info") => {
    const id = createSessionId();
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3000);
  };

  // The server owns conversation memory. Never send UI messages as history.
  // Lock competing actions synchronously, including Enter and double clicks.
  const beginAction = () => {
    if (busyRef.current) return false;
    busyRef.current = true;
    return true;
  };
  const endAction = () => { busyRef.current = false; };

  const listAllWorkspaces=async(signal)=>{
    const all=[]; let offset=0;
    while(true){
      const {data}=await client.get("/workspaces",{params:{limit:100,offset},signal});
      const page=data.workspaces||[];all.push(...page);
      if(!data.has_more||!page.length)return all;
      offset+=page.length;
    }
  };
  const loadDocuments=async(id,signal)=>{
    const {data}=await client.get(`/workspaces/${id}/documents`,{signal});
    const docs=(data.documents||[]).filter(d=>d.status==="ready");
    if(!docs.length)return null;
    const names=docs.map(d=>d.filename);
    const bytes=docs.reduce((sum,d)=>sum+(d.bytes||0),0);
    return {documents:docs,images:Array.isArray(data.images)?data.images:[],names,name:names.join(", "),bytes,size:`${(bytes/1048576).toFixed(2)} MB`,pages:docs.reduce((sum,d)=>sum+(d.pages||0),0)};
  };
  const loadWorkspace=async(item,signal)=>{
    let cursor;
    const documentsPromise=loadDocuments(item.id,signal);
    const historyPromise=(async()=>{
      const chunks=[];
      while(true){
        const {data}=await client.get(`/workspaces/${item.id}/messages`,{params:{limit:100,before_id:cursor},signal});
        chunks.unshift(data.messages||[]);
        if(!data.has_more||!data.next_before_id||data.next_before_id===cursor)break;
        cursor=data.next_before_id;
      }
      return chunks.flat();
    })();
    const [meta,history]=await Promise.all([documentsPromise,historyPromise]);
    if(signal?.aborted)return;
    setSessionId(item.id);setWorkspaceTitle(item.title);setPdfMeta(meta);
    setWorkspaceView("chat");setFinancialDocumentId("");setFinancialResult(null);setFinancialError("");
    try{sessionStorage.setItem("documind.workspace."+user.account_id,item.id);}catch{}
    setMessages(history.map(restoreMessage));setQuestion("");
    setImages(meta?.images||[]);
    setUploadError("");
    setShowDocumentImages(false);
    stickToBottomRef.current=true;previousMessageCount.current=0;
  };
  useEffect(()=>{
    const controller=new AbortController();
    async function startup(){
      try{
        const items=await listAllWorkspaces(controller.signal);
        if(controller.signal.aborted)return;
        setWorkspaces(items);
        let lastId="";try{lastId=sessionStorage.getItem("documind.workspace."+user.account_id)||"";}catch{}
        if(items.length)await loadWorkspace(items.find(w=>w.id===lastId)||items[0],controller.signal);
      }catch(e){if(!controller.signal.aborted)setWorkspaceError(apiError(e,"Could not load workspaces."));}
      finally{if(!controller.signal.aborted)setInitializing(false);}
    }
    startup();return()=>controller.abort();
  },[client]);
  const openWorkspace=async(item)=>{
    if(item.id===sessionId||!beginAction())return;
    setResetting(true);setWorkspaceError("");
    try{await loadWorkspace(item);setMobileNavOpen(false);}
    catch(e){showToast(apiError(e,"Could not open workspace."),"error");}
    finally{setResetting(false);endAction();}
  };
  const refreshWorkspaces=async()=>{
    if(!beginAction())return;
    setResetting(true);setWorkspaceError("");
    try {
      const items=await listAllWorkspaces();
      setWorkspaces(items);
      if(!sessionId&&items.length)await loadWorkspace(items[0]);
      else if(sessionId&&items.some(item=>item.id===sessionId)){
        const meta=await loadDocuments(sessionId);
        setPdfMeta(meta);setImages(meta?.images||[]);setUploadError("");
      }
    } catch(e){setWorkspaceError(apiError(e,"Could not refresh chat history."));}
    finally{setResetting(false);endAction();}
  };
  const renameWorkspace=async()=>{
    if(!sessionId||busyRef.current)return;
    const title=window.prompt("Workspace title",workspaceTitle);
    if(!title?.trim()||!beginAction())return;
    setResetting(true);
    try{
      const {data}=await client.patch(`/workspaces/${sessionId}`,{title:title.trim()});
      setWorkspaceTitle(data.title);setWorkspaces(prev=>prev.map(w=>w.id===data.id?data:w));showToast("Workspace renamed.","success");
    }catch(e){showToast(apiError(e,"Rename failed."),"error");}
    finally{setResetting(false);endAction();}
  };
  const deleteWorkspace=async(item)=>{
    if(busy||busyRef.current||!item?.id)return;
    if(!window.confirm(`Permanently delete "${item.title}" and all its documents, messages and AI memory? This cannot be undone.`))return;
    if(!beginAction())return;
    setResetting(true);
    try{
      const {data}=await client.delete(`/workspaces/${item.id}`);
      const remaining=workspaces.filter(w=>w.id!==item.id);
      setWorkspaces(remaining);
      if(sessionId===item.id){
        // Remove deleted content from the screen before loading another workspace.
        setSessionId("");setWorkspaceTitle("");setPdfMeta(null);setImages([]);
        setMessages([]);setQuestion("");setWorkspaceView("chat");
        setFinancialDocumentId("");setFinancialResult(null);setFinancialError("");
        setUploadError("");setShowDocumentImages(false);
        try{sessionStorage.removeItem("documind.workspace."+user.account_id);}catch{}
        if(remaining.length){
          try{await loadWorkspace(remaining[0]);}
          catch(e){setWorkspaceError(apiError(e,"Workspace deleted. Could not load the next workspace."));}
        }
      }
      if(data.cleanup_pending){
        setWorkspaceError("Workspace deleted, but some stored files require administrator cleanup.");
        showToast("Workspace deleted; storage cleanup needs attention.","error");
      }else{
        showToast("Workspace permanently deleted.","success");
      }
    }catch(e){showToast(apiError(e,"Could not delete workspace."),"error");}
    finally{setResetting(false);endAction();}
  };
  const signOut=async()=>{
    if(!beginAction())return;
    setResetting(true);
    await onLogout();
  };
  const validateFiles = (files) => {
    if (files.length > MAX_FILES) {
      showToast(`⚠️ Max ${MAX_FILES} files per upload`, "error");
      return false;
    }
    if (files.some((f) => !/\.(pdf|jpe?g|png)$/i.test(f.name))) {
      showToast("⚠️ Only PDF, JPG, JPEG and PNG files are supported.", "error");
      return false;
    }
    const oversized = files.find((f) => f.size > MAX_FILE_SIZE_BYTES);
    if (oversized) {
      showToast(`⚠️ "${oversized.name}" exceeds ${MAX_FILE_SIZE_MB}MB limit`, "error");
      return false;
    }
    return true;
  };

  // ── Upload documents (background job + non-overlapping polling) ──────────────────
  const pollJobStatus = async (jobId, requestSessionId) => {
    const deadline = Date.now() + MAX_POLL_MS;
    while (Date.now() < deadline) {
      await wait(1500);
      const res = await client.get(`${BASE_URL}/upload/status/${jobId}`, {
        headers: sessionHeaders(requestSessionId),
        timeout: 15000,
      });
      const { status, result, error } = res.data;

      if (status === "failed") {
        throw new Error(error || "Upload failed. Please try again.");
      }

      if (status === "completed") {
        if (!result) throw new Error("Upload completed without a result.");
        const indexed = result.indexed_files || [];
        const duplicates = result.skipped_duplicates || [];
        if (indexed.length === 0 && duplicates.length === 0) {
          throw new Error("No documents were indexed.");
        }

        // Reload the complete durable document list and preview addresses.
        const nextMeta=await loadDocuments(requestSessionId);
        setPdfMeta(nextMeta);
        setImages(nextMeta?.images||[]);
        setUploadError("");
        setMobileNavOpen(false);

        if (indexed.length === 0) {
          showToast("Already indexed — duplicate documents skipped.", "info");
        } else if (duplicates.length) {
          showToast(`${indexed.length} document(s) indexed; ${duplicates.length} duplicate(s) skipped.`, "success");
        } else {
          showToast(`✅ ${indexed.length} document(s) added to this workspace`, "success");
        }
        return true;
      }

      if (status !== "processing") throw new Error("Unexpected upload status.");
    }
    throw new Error("Upload is taking longer than expected. It may still be processing on the server.");
  };

  const uploadDocuments = async (selectedFiles) => {
    if (!sessionId || !selectedFiles?.length || !validateFiles(selectedFiles) || !beginAction()) return;
    setUploadError("");
    const requestSessionId = sessionId;
    const formData = new FormData();
    selectedFiles.forEach((f) => formData.append("files", f));
    try {
      setUploading(true);
      const response = await client.post(`${BASE_URL}/upload`, formData, {
        // Axios sets the multipart boundary automatically in the browser.
        headers: sessionHeaders(requestSessionId),
        timeout: 60000,
      });
      if (!response.data.job_id) throw new Error("Unexpected upload response.");
      return await pollJobStatus(response.data.job_id, requestSessionId);
    } catch (error) {
      const message=apiError(error, "Upload failed. Please try again.");
      setUploadError(message);
      showToast(`⚠️ ${message}`, "error");
      return false;
    } finally {
      setUploading(false);
      if (uploadInputRef.current) uploadInputRef.current.value = "";
      endAction();
    }
  };

  const requireDocument = () => {
    if (!pdfMeta) {
      showToast("⚠️ Please upload a document first.", "error");
      return false;
    }
    return true;
  };

  // New workspace never deletes the previous workspace or its history.
  const newChat=async()=>{
    if(!beginAction())return;
    setResetting(true);setWorkspaceError("");
    try{
      const {data}=await client.post("/workspaces",{title:"New workspace"});
      setWorkspaces(prev=>[data,...prev]);await loadWorkspace(data);setMobileNavOpen(false);
      showToast("New workspace created.","success");
    }catch(e){showToast(apiError(e,"Could not create workspace."),"error");}
    finally{setResetting(false);endAction();}
  };
  const clearChat=async()=>{
    if(!sessionId||!window.confirm("Permanently delete all messages in this workspace? Uploaded documents will be kept.")||!beginAction())return;
    setResetting(true);
    try{
      await client.post("/query/reset",{}, {headers:sessionHeaders(sessionId)});
      setMessages([]);setQuestion("");showToast("Conversation cleared. Documents retained.","success");
    }catch(e){showToast(apiError(e,"Could not clear conversation."),"error");}
    finally{setResetting(false);endAction();}
  };

  const deleteMessage=async(msg)=>{
    if(busy||!sessionId||!Number.isSafeInteger(msg.savedId))return;
    if(!window.confirm("Permanently delete this message? Other messages and documents will remain. AI follow-up memory will reset."))return;
    if(!beginAction())return;
    setResetting(true);
    try{
      const {data}=await client.delete(`/workspaces/${sessionId}/messages/${msg.savedId}`);
      if(data.deleted_message_id!==msg.savedId)throw new Error("Unexpected deletion response.");
      setMessages(prev=>prev.filter(m=>m.savedId!==msg.savedId));
      showToast("Message deleted. AI follow-up memory reset.","success");
    }catch(e){showToast(apiError(e,"Could not delete message. Reopen the workspace if needed."),"error");}
    finally{setResetting(false);endAction();}
  };
  const editAndResend=(msg)=>{
    if(busy||!ready)return;
    if(msg.content.length>MAX_QUESTION_LENGTH){showToast("This question exceeds the current 500 character limit.","error");return;}
    if(question.trim()&&!window.confirm("Replace your unsent draft with this question?"))return;
    setQuestion(msg.content);
    composerRef.current?.focus();
    showToast("Edit the question below and send it as a new message.","info");
  };
  const messageActions=(msg)=><div className="message-actions">
    {typeof msg.content==="string"&&msg.content&&<button className="text-link" onClick={()=>copyText(msg.content)}>Copy</button>}
    {msg.role==="user"&&typeof msg.content==="string"&&<><button className="text-link" disabled={busy||!ready} onClick={()=>editAndResend(msg)}>Edit & resend</button><button className="text-link" disabled={busy||!ready||msg.content.length>MAX_QUESTION_LENGTH} onClick={()=>askQuestionStream(msg.content)}>Ask again</button></>}
    {Number.isSafeInteger(msg.savedId)&&<button className="text-link delete-action" disabled={busy} onClick={()=>deleteMessage(msg)}>Delete</button>}
  </div>;

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      askQuestionStream();
    }
  };

  // ── Ask Question (streaming) ────────────────────────────────────────────────
  const askQuestionStream = async (overrideQuestion) => {
    const isRetry = typeof overrideQuestion === "string";
    const currentQuestion = (isRetry ? overrideQuestion : question).trim();
    if (!currentQuestion || !requireDocument() || !beginAction()) return;

    const requestSessionId = sessionId;
    const answerId = createSessionId();
    const questionId = createSessionId();
    let savedIds = null;
    const wantsImages = /diagram|image|figure|chart/i.test(currentQuestion);
    setMessages((prev) => [
      ...prev,
      { id: questionId, role: "user", content: currentQuestion },
      { id: answerId, role: "ai", type: "query", content: "", sources: [], streaming: true },
    ]);
    if (!isRetry) setQuestion("");
    setThinking(true);
    setThinkingLabel("Thinking");
    stickToBottomRef.current = true;

    let answerText = "";
    let sourcesReceived = false;
    let studyResult = null;
    const updateAnswer = (changes) => setMessages((prev) =>
      prev.map((m) => m.id === answerId ? { ...m, ...changes } : m)
    );

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(`${BASE_URL}/query/stream`, {
        signal: controller.signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...sessionHeaders(requestSessionId),
        },
        body: JSON.stringify({ question: currentQuestion, language }),
      });

      if(response.status===401){onExpiredRef.current();return;}
      await consumeQueryStream(response, (payload) => {
        if (Number.isSafeInteger(payload.user_message_id) && Number.isSafeInteger(payload.assistant_message_id)) {
          savedIds = { user: payload.user_message_id, assistant: payload.assistant_message_id };
        }
        if (payload.type === "sources") {
          sourcesReceived = true;
          updateAnswer({
            sources: Array.isArray(payload.sources) ? payload.sources : [],
            standaloneQuestion: payload.standalone_question || "",
          });
        } else if (payload.type === "token") {
          answerText += payload.content || "";
          // Ordinary RAG announces sources before tokens. Study responses
          // send a compatibility token first; wait for the tagged result.
          if (sourcesReceived) updateAnswer({ content: answerText });
        } else if (payload.type === "citations") {
          // The server normalizes citation brackets only after receiving
          // the complete answer, so replace raw streamed text with that answer.
          if (typeof payload.answer === "string") answerText = payload.answer;
          updateAnswer({ content: answerText, citationValidation: payload.citation_validation || null });
        } else if (payload.type === "study_result") {
          studyResult = payload;
        }
      });
      if (studyResult) {
        const message = studyResultToMessage(studyResult, currentQuestion);
        updateAnswer({ ...message, streaming: false });
        if (message.type !== "quiz-error" && message.type !== "clarification" &&
            message.language && languageMismatch(message.content, message.language)) {
          showToast(`The AI may not have used ${message.language}. Please regenerate if needed.`, "info");
        }
      } else {
        if (!answerText.trim()) throw new Error("The AI returned an empty response.");
        updateAnswer({ content: answerText, streaming: false });
      }

      if(savedIds){
        setMessages(prev=>prev.map(m=>m.id===questionId?{...m,savedId:savedIds.user}:m.id===answerId?{...m,savedId:savedIds.assistant}:m));
      }else{
        showToast("Message IDs unavailable. Reopen this workspace before deleting.","info");
      }
      if (!studyResult && wantsImages && images.length > 0) {
        setMessages((prev) => [...prev, { id: createSessionId(), role: "ai", type: "images", images }]);
      }
    } catch (error) {
      const message = error?.name === "AbortError" ? "The answer took too long to complete. Please try again." : apiError(error, "Could not generate an answer. Please try again.");
      updateAnswer({
        content: sourcesReceived && answerText ? `${answerText}\n\n⚠️ Answer incomplete: ${message}` : `⚠️ ${message}`,
        incomplete: true, streaming: false,
      });
      showToast(message, "error");
    } finally {
      clearTimeout(timeoutId);
      setThinking(false);
      setThinkingLabel("");
      endAction();
    }
  };

  // ── Summary and quiz (same session, but not conversation memory) ─────────────
  const generateSummary = async () => {
    if (!requireDocument() || !beginAction()) return;
    try {
      setThinking(true);
      setThinkingLabel("Generating Summary");
      setWorkspaceView("chat");
      const res = await client.post(`${BASE_URL}/summarize`, { language }, {
        headers: sessionHeaders(sessionId), timeout: REQUEST_TIMEOUT_MS,
      });
      if (typeof res.data.summary !== "string" || !res.data.summary.trim()) throw new Error("Summary response was empty.");
      setMessages((prev) => [...prev, {id:createSessionId(),savedId:res.data.user_message_id,role:"user",content:"Summarize the document"}, { id: createSessionId(), savedId:res.data.assistant_message_id, role: "ai", content: res.data.summary, type: "summary" }]);
      if (languageMismatch(res.data.summary, language)) showToast(`The AI may not have used ${language}. Please regenerate if needed.`, "info");
      setMobileNavOpen(false);
    } catch (error) {
      showToast(apiError(error, "Summary generation failed."), "error");
    } finally {
      setThinking(false);
      setThinkingLabel("");
      endAction();
    }
  };

  const generateQuiz = async () => {
    if (!requireDocument() || !beginAction()) return;
    try {
      setThinking(true);
      setThinkingLabel("Generating Quiz");
      setWorkspaceView("chat");
      const res = await client.post(`${BASE_URL}/quiz`, { language }, {
        headers: sessionHeaders(sessionId), timeout: REQUEST_TIMEOUT_MS,
      });
      const parsed = parseQuiz(res.data.quiz);
      if (!parsed || !parsed.mcqs.length) {
        setMessages(prev => [...prev, {id:createSessionId(),savedId:res.data.user_message_id,role:"user",content:"Generate a practice quiz"}, { id: createSessionId(), savedId:res.data.assistant_message_id, role: "ai", content: "The AI returned a quiz in an unexpected format. Generate a new quiz to try again.", type: "quiz-error" }]);
        setMobileNavOpen(false);
        return;
      }
      setMessages((prev) => [...prev, {id:createSessionId(),savedId:res.data.user_message_id,role:"user",content:"Generate a practice quiz"}, { id: createSessionId(), savedId:res.data.assistant_message_id, role: "ai", content: { mcqs: parsed.mcqs, interview_questions: parsed.interviews }, type: "quiz" }]);
      if (languageMismatch(parsed, language)) showToast(`The AI may not have used ${language}. Please regenerate if needed.`, "info");
      setMobileNavOpen(false);
    } catch (error) {
      showToast(apiError(error, "Quiz generation failed."), "error");
    } finally {
      setThinking(false);
      setThinkingLabel("");
      endAction();
    }
  };

  // ── Financial analysis (one explicitly selected owned document) ──────────
  const selectFinancialDocument = id => {
    setFinancialDocumentId(id);
    setFinancialResult(null);
    setFinancialError("");
  };

  const analyzeFinancialDocument = async () => {
    if (!sessionId || !selectedFinancialId || !beginAction()) return;
    const requestSessionId = sessionId;
    const requestDocumentId = selectedFinancialId;
    const controller = new AbortController();
    financialRequestRef.current = controller;
    setAnalyzingFinancial(true);
    setFinancialResult(null);
    setFinancialError("");
    try {
      const { data } = await client.post("/financial/analyze", { document_id: requestDocumentId }, {
        headers: sessionHeaders(requestSessionId),
        timeout: REQUEST_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!data || data.document_id !== requestDocumentId || !["completed","unsupported"].includes(data.status) ||
          (data.status === "completed" && (!data.analysis || typeof data.analysis !== "object"))) {
        throw new Error("Unexpected financial analysis response. Please try again.");
      }
      setFinancialResult(data);
    } catch (error) {
      if (!controller.signal.aborted) {
        setFinancialError(apiError(error, "Financial analysis failed. Please try again."));
      }
    } finally {
      if (financialRequestRef.current === controller) financialRequestRef.current = null;
      if (!controller.signal.aborted) setAnalyzingFinancial(false);
      endAction();
    }
  };

  const openFinancial = () => {
    if (busyRef.current || initializing) return;
    setWorkspaceView("financial");
    setMobileNavOpen(false);
  };

  // ── Export PDF ─────────────────────────────────────────────────────────────
  const exportPDF = async () => {
    const textMessages = messages.filter(m => typeof m.content === "string" && m.type !== "images" && m.type !== "quiz" && m.type !== "quiz-error" && m.content);
    if (!textMessages.length) { showToast("No text conversation to export.", "error"); return; }
    // jsPDF's built-in fonts do not support every script (including Kannada/Hindi).
    // Native browser printing uses the available system fonts for those scripts.
    if (textMessages.some(m => /[^\x00-\xFF]/.test(m.content))) {
      const printWindow = window.open("", "_blank", "width=800,height=700");
      if (!printWindow) { showToast("Allow pop-ups to export multilingual text.", "error"); return; }
      printWindow.opener = null;
      printWindow.document.title = "DocuMind AI — Chat export";
      const style = printWindow.document.createElement("style");
      style.textContent = "body{font:15px/1.7 system-ui,sans-serif;margin:32px;color:#161b2c}h1{font-size:22px}article{break-inside:auto;margin:16px 0}h2{font-size:13px;color:#526079}p{white-space:pre-wrap;overflow-wrap:anywhere}";
      printWindow.document.head.appendChild(style);
      const heading = printWindow.document.createElement("h1");
      heading.textContent = "DocuMind AI — Conversation";
      printWindow.document.body.appendChild(heading);
      textMessages.forEach(m => {
        const article = printWindow.document.createElement("article");
        const label = printWindow.document.createElement("h2");
        label.textContent = m.role === "user" ? "You" : "DocuMind AI";
        const text = printWindow.document.createElement("p");
        text.textContent = m.content;
        article.append(label, text); printWindow.document.body.appendChild(article);
      });
      printWindow.focus();
      printWindow.print();
      showToast("Choose Save as PDF in the print dialog.", "info");
      return;
    }
    try {
    const { jsPDF } = await import("jspdf");
    const doc = new jsPDF();
    let y = 15;
    for (const msg of textMessages) {
      const lines = doc.splitTextToSize(`${msg.role === "user" ? "YOU" : "DOCUMIND"}: ${msg.content}`, 180);
      for (const line of lines) {
        if (y > 278) { doc.addPage(); y = 15; }
        doc.text(line, 15, y);
        y += 7;
      }
      y += 8;
    }
    doc.save("chat.pdf");
    showToast("Chat exported as PDF", "success");
    } catch {
      showToast("Could not export PDF. Please retry.", "error");
    }
  };

  // ─── Render ─────────────────────────────────────────────────────────────────
  const ready = Boolean(sessionId && pdfMeta);
  const exportReady = messages.some(m => typeof m.content === "string" && m.type !== "quiz-error" && m.content);
  const jumpToLatest = () => {
    stickToBottomRef.current = true;
    chatScrollRef.current?.scrollTo({top: chatScrollRef.current.scrollHeight, behavior:"smooth"});
    setShowJump(false);
  };
  const prompts = ["What are the main concepts?", "Explain the key topics with examples.", "List important exam questions."];
  const fillPrompt = (value) => { setQuestion(value); composerRef.current?.focus(); };
  const copyText = async (content) => {
    try { await navigator.clipboard.writeText(content); showToast("Copied to clipboard", "success"); }
    catch { showToast("Clipboard unavailable. Select and copy the text.", "error"); }
  };
  return (
    <div className={"sda"+(dark?" dark":"")+(mobileNavOpen?" nav-open":"")}>
      <style>{PREMIUM_STYLES+ACCOUNT_STYLES+FINANCIAL_STYLES}</style>
      <Toast toasts={toasts}/>
      {mobileNavOpen && <button className="nav-backdrop" aria-label="Close document sidebar" onClick={()=>setMobileNavOpen(false)}/>}
      <aside className="sidebar" id="document-sidebar" aria-label="Document and study tools">
        <button ref={mobileCloseRef} className="mobile-close" aria-label="Close document tools" onClick={()=>{setMobileNavOpen(false);mobileToggleRef.current?.focus();}}>×</button>
        <div className="brand"><div className="brand-icon"><span>✦</span></div><div><strong>DocuMind AI</strong><small>AI-Powered Document Intelligence</small></div></div>
        <button className="primary new-session" disabled={busy} onClick={newChat}><Mark name="+"/> New workspace</button>
        <section className="history-panel" aria-labelledby="history-heading">
          <div className="history-heading"><h2 id="history-heading">Previous chats</h2><span className="history-count" aria-label={`${workspaces.length} saved workspaces`}>{workspaces.length}</span><button type="button" className="history-refresh" disabled={busy} title="Refresh chat history" aria-label="Refresh chat history" onClick={refreshWorkspaces}>↻</button></div>
          <div className="work-list" aria-label="Saved workspaces">
            {workspaces.map(item=>{
              const current=sessionId===item.id;
              const date=new Date(item.updated_at||item.created_at);
              const time=Number.isNaN(date.getTime())?"":date.toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
              return <div className="work-row" key={item.id}><button type="button" className={"work-item"+(current?" active":"")} disabled={busy} aria-current={current?"page":undefined} onClick={()=>openWorkspace(item)}><span className="work-icon" aria-hidden="true">▤</span><span className="work-info"><strong title={item.title}>{item.title}</strong><small>{current?"Current workspace":time||"Saved workspace"}</small></span>{current&&<span className="current-mark" aria-hidden="true">✓</span>}</button><button type="button" className="workspace-delete" disabled={busy} title="Delete workspace" aria-label={`Delete workspace ${item.title}`} onClick={()=>deleteWorkspace(item)}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v6M14 10v6"/></svg></button></div>;
            })}
          </div>
          {!workspaces.length&&!workspaceError&&<p className="sidebar-empty">{initializing?"Loading saved chats…":"No saved chats yet. Create a workspace to begin."}</p>}
          {workspaceError&&<p className="sidebar-empty" role="alert">{workspaceError} <button type="button" className="logout-btn" disabled={busy} onClick={refreshWorkspaces}>Retry</button></p>}
          {sessionId&&<button type="button" className="logout-btn" disabled={busy} onClick={renameWorkspace}>Rename current workspace</button>}
        </section>
        <div className="sidebar-label">DOCUMENTS</div>
        <input id="pdf-upload" ref={uploadInputRef} type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" multiple disabled={busy||!sessionId} onChange={e=>{const files=Array.from(e.target.files);e.target.value=""; if(files.length)uploadDocuments(files);}}/>
        <button className={"upload-zone"+(dragActive?" dragging":"")} disabled={busy||!sessionId} onClick={()=>uploadInputRef.current?.click()}
          onDragOver={e=>{e.preventDefault(); if(!busy&&sessionId)setDragActive(true);}}
          onDragLeave={()=>setDragActive(false)}
          onDrop={e=>{e.preventDefault();setDragActive(false);if(!busy&&sessionId)uploadDocuments(Array.from(e.dataTransfer.files));}}>
          <span className="upload-symbol"><Mark name="↑"/></span><span><strong>{uploading?"Processing documents…":ready?"Add documents":"Upload documents"}</strong><small>Click or drop · PDF, JPG, PNG · 3 per upload · 10 MB each</small></span><span className="upload-arrow" aria-hidden="true">→</span>
        </button>
        {uploadError&&<div className="upload-error" role="alert">{uploadError}</div>}
        {pdfMeta ? <div className="document-stack">
          {(pdfMeta.names || [pdfMeta.name]).map((name,i)=><div className="document-item" key={i}><span className="file-symbol">{name.split(".").pop().toUpperCase()}</span><span title={name}>{name}</span><span className="ready-tick" aria-label="Ready">✓</span></div>)}
          <div className="document-stats"><span>{pdfMeta.documents?.length||0} documents · {pdfMeta.size}</span>{pdfMeta.pages != null && <span>{pdfMeta.pages} pages</span>}</div>
          {images.length > 0 && <details key={sessionId} className="sidebar-image-details" open={showDocumentImages} onToggle={e=>setShowDocumentImages(e.currentTarget.open)}><summary>Document images ({images.length})</summary>{showDocumentImages && <div className="image-grid">{images.map((src,i)=><ProtectedImage key={src} src={src} index={i} token={token} workspaceId={sessionId}/>)}</div>}</details>}
        </div>:<p className="sidebar-empty">No documents added yet.</p>}
        <div className="sidebar-label">STUDY TOOLS</div>
        <button className="nav-action" disabled={busy||!ready} onClick={generateSummary}><span className="nav-icon">≡</span><span><strong>Summarize</strong><small>Key concepts & revision notes</small></span><span className="nav-arrow">›</span></button>
        <button className="nav-action" disabled={busy||!ready} onClick={generateQuiz}><span className="nav-icon quiz-icon">?</span><span><strong>Practice quiz</strong><small>MCQs & interview questions</small></span><span className="nav-arrow">›</span></button>
        <label className="language-label" htmlFor="answer-language">Study tools language</label>
        <select id="answer-language" disabled={busy} value={language} onChange={e=>setLanguage(e.target.value)}><option>English</option><option>Kannada</option><option>Hindi</option></select>
        <div className="sidebar-label">DOCUMENT ANALYSIS</div>
        <button className={"nav-action finance-nav"+(workspaceView==="financial"?" active":"")} disabled={busy} aria-pressed={workspaceView==="financial"} onClick={openFinancial}><span className="nav-icon finance-icon" aria-hidden="true">▤</span><span><strong>Financial analysis</strong><small>Invoices, bills & receipts</small></span><span className="nav-arrow">›</span></button>
        <div className="sidebar-bottom">
          <button className="nav-action compact" disabled={busy||!exportReady} onClick={exportPDF}><span className="nav-icon">↓</span> Export chat as PDF</button>
          <button className="nav-action compact" disabled={busy||!sessionId||!messages.length} onClick={clearChat}><span className="nav-icon">×</span> Clear conversation</button>
          {onOpenAdmin&&<button className="nav-action compact" disabled={busy} onClick={onOpenAdmin}><span className="nav-icon">▦</span> Administrator dashboard</button>}
          <div className="account-box"><div className="account-badge">{user.role==="admin"?"A":user.role==="guest"?"G":"U"}</div><div className="account-info"><strong title={user.account_id}>{user.account_id}</strong><small>{user.role}</small></div><button className="logout-btn" disabled={busy} onClick={signOut}>Sign out</button></div>
        </div>
      </aside>
      <main className="workspace">
        <header className="topbar">
          <div className="topbar-title">
            <button ref={mobileToggleRef} className="mobile-menu" onClick={()=>setMobileNavOpen(open=>!open)} aria-label="Toggle document tools" aria-expanded={mobileNavOpen} aria-controls="document-sidebar">☰</button>
            <div><div className="breadcrumb">DocuMind AI <span>/</span> Workspace</div><h1><span className="title-spark" aria-hidden="true">✦</span> <span className="workspace-title">{workspaceTitle||"Document Studio"}</span></h1></div>
          </div>
          <div className="topbar-actions">{sessionId&&<button type="button" className="primary topbar-upload" disabled={busy} onClick={()=>uploadInputRef.current?.click()} aria-label="Add documents to current workspace">＋ <span>Add documents</span></button>}<span className={"status-pill "+(ready?"ready":"")}><span className="status-dot"/>{uploading?"Indexing":ready?"Documents ready":"Awaiting upload"}</span><button className="theme-toggle" onClick={()=>setDark(d=>!d)} aria-label={dark?"Switch to light mode":"Switch to dark mode"} aria-pressed={dark} title={dark?"Light mode":"Dark mode"}>{dark?"☀":"☾"}</button></div>
        </header>
        <div className="workbar">
          <nav className="workspace-tabs" aria-label="Workspace views">
            <button className={"workspace-tab"+(workspaceView==="chat"?" active":"")} disabled={busy} aria-pressed={workspaceView==="chat"} onClick={()=>setWorkspaceView("chat")}><span aria-hidden="true">✦</span> AI conversation</button>
            <button className={"workspace-tab"+(workspaceView==="financial"?" active":"")} disabled={busy} aria-pressed={workspaceView==="financial"} onClick={openFinancial}><span aria-hidden="true">▤</span> Financial analysis</button>
          </nav>
          <div className="memory-caption"><span className="memory-dot"/> {workspaceView==="chat"?"Saved conversations":"Document analysis"}</div>
        </div>
        {sessionId&&workspaceView==="chat"&&<div className="workspace-notice">Your chat history is saved. Selected document excerpts and conversation context may be sent to the configured AI service.</div>}
        {workspaceView==="financial"&&<FinancialPanel documents={financialDocs} selectedId={selectedFinancialId} onSelect={selectFinancialDocument} onAnalyze={analyzeFinancialDocument} busy={busy} analyzing={analyzingFinancial} result={financialResult?.document_id===selectedFinancialId?financialResult:null} error={financialError} onUpload={()=>sessionId?uploadInputRef.current?.click():newChat()}/>}
        <div ref={chatScrollRef} hidden={workspaceView!=="chat"} className="chat-scroll" aria-label="Conversation" onScroll={()=>{const el=chatScrollRef.current;if(el){const near=el.scrollHeight-el.scrollTop-el.clientHeight<100;stickToBottomRef.current=near;setShowJump(!near && messages.length>0);}}}>
          {!messages.length && <div className="welcome">
            <div className="hero-icon"><span>✦</span><span className="mini-star">✧</span></div>
            <h2>{ready?"What would you like to explore?":"Turn documents into understanding."}</h2>
            <p>{ready?"Ask a question about your uploaded documents, follow up naturally, or create study material.":"Upload a PDF or image to ask grounded questions, generate summaries and test your knowledge."}</p>
            {!ready ? <button className="primary welcome-upload" disabled={busy} onClick={()=>sessionId?uploadInputRef.current?.click():newChat()}><span>{sessionId?"↑":"+"}</span> {sessionId?"Upload your first document":"Create your first workspace"}</button> :
              <div className="suggestion-grid">{prompts.map((prompt,i)=><button className="suggestion" key={prompt} disabled={busy} onClick={()=>fillPrompt(prompt)}><span className="suggestion-icon">{["✦","≡","?"][i]}</span><span>{prompt}</span><span className="suggestion-arrow">↗</span></button>)}</div>}
            
          </div>}
          {messages.length>0 && <div className="conversation">
            {messages.map((msg,i)=>{
              const last = i===messages.length-1;
              if(msg.type==="quiz-error")return <div className="message-row ai-row" key={msg.id} ref={last?lastMessageRef:null}><div className="avatar ai-avatar">✦</div><div className="message-body"><div className="message-label">DocuMind AI <span>· {msg.studyIntent === "interview" ? "Interview preparation" : "Practice quiz"}</span></div><div className="quiz-invalid" role="status"><strong>Study questions unavailable</strong><p>{msg.content}</p><button className="secondary small" disabled={busy} onClick={()=>msg.request ? askQuestionStream(msg.request) : generateQuiz()}>Try again</button></div>{messageActions(msg)}</div></div>;
              if(msg.type==="quiz" || msg.type==="interview")return <div className="message-row ai-row" key={msg.id||i} ref={last?lastMessageRef:null}><div className="avatar ai-avatar">✦</div><div className="message-body"><div className="message-label">DocuMind AI <span>· {msg.type === "interview" ? "Interview preparation" : "Practice quiz"}</span></div><QuizCard content={msg.content}/>{messageActions(msg)}</div></div>;
              if(msg.type==="images")return <div className="message-row ai-row" key={msg.id||i} ref={last?lastMessageRef:null}><div className="avatar ai-avatar">✦</div><div className="message-body"><div className="message-label">DocuMind AI <span>· Document images</span></div><div className="image-grid">{msg.images.map((img,j)=><ProtectedImage key={j} src={img} index={j} token={token} workspaceId={sessionId}/>)}</div></div></div>;
              const isUser=msg.role==="user";
              return <div key={msg.id||i} className={"message-row "+(isUser?"user-row":"ai-row")} ref={last?lastMessageRef:null}>
                <div className={"avatar "+(isUser?"user-avatar":"ai-avatar")}>{isUser?"Y":"✦"}</div>
                <div className="message-body"><div className="message-label">{isUser?"You":"DocuMind AI"}{!isUser&&msg.incomplete&&<span> · Incomplete response</span>}{msg.type==="summary"&&<span> · Summary</span>}{msg.type==="clarification"&&<span> · Clarification</span>}</div>
                  {msg.type === "query" ? <CitationAnswer msg={msg}/> : <div className={"message-content markdown "+(isUser?"user-bubble":"answer-bubble")}>{msg.content?<SafeMarkdown>{msg.content}</SafeMarkdown>:<div className="typing-dots"><i/><i/><i/></div>}</div>}
                  {!msg.streaming&&msg.content&&messageActions(msg)}
                </div>
              </div>;
            })}
          </div>}
          {thinking&&thinkingLabel!=="Thinking"&&<div className="processing"><div className="spinner"/>{thinkingLabel}…</div>}
          {resetting&&<div className="processing"><div className="spinner"/>Updating workspace…</div>}
          <div ref={chatEndRef}/>
        </div>
        <footer className="composer-area" hidden={workspaceView!=="chat"}>
          {showJump&&messages.length>0&&<button className="jump-button" onClick={jumpToLatest}>↓ Latest message</button>}
          <div className="composer">
            <textarea ref={composerRef} rows={2} value={question} maxLength={MAX_QUESTION_LENGTH} onChange={e=>setQuestion(e.target.value)} onKeyDown={handleKeyDown} disabled={busy||!ready} placeholder={ready?"Ask anything about your documents…":"Upload a document to start asking questions…"} aria-label="Ask about your documents"/>
            <div className="composer-bottom"><div className="composer-hint"><span className="context-chip">✦ Context enabled</span><span className="keyboard-hint">Enter to send · Shift+Enter for newline</span></div><div className="composer-controls"><span className="character-count">{question.length}/{MAX_QUESTION_LENGTH}</span><button className="primary send-button" disabled={busy||!ready||!question.trim()} onClick={askQuestionStream}>{thinking&&thinkingLabel==="Thinking"?"Thinking…":"Send"} <span aria-hidden="true">↑</span></button></div></div>
          </div>
          <div className="composer-note">AI-generated answers may be inaccurate. Review the retrieved sources.</div>
        </footer>
      </main>
    </div>
  );
}
