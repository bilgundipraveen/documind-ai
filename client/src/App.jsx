import { useState, useRef, useEffect } from "react";
import axios from "axios";
import jsPDF from "jspdf";
import ReactMarkdown from "react-markdown";

// ─── Constants ─────────────────────────────────────────────────────────────────
const BASE_URL = "http://127.0.0.1:8000/api/v1";
const MAX_QUESTION_LENGTH = 500;

// ─── Toast ─────────────────────────────────────────────────────────────────────
function Toast({ toasts }) {
  return (
    <div style={{ position: "fixed", top: "20px", right: "20px", zIndex: 9999, display: "flex", flexDirection: "column", gap: "8px" }}>
      {toasts.map((t) => (
        <div key={t.id} style={{
          padding: "12px 20px", borderRadius: "12px",
          background: t.type === "success" ? "#16a34a" : t.type === "error" ? "#dc2626" : "#4f46e5",
          color: "white", fontWeight: "600", fontSize: "14px",
          boxShadow: "0 4px 16px rgba(0,0,0,0.2)", animation: "slideIn 0.3s ease",
        }}>
          {t.message}
        </div>
      ))}
    </div>
  );
}

// ─── Typing Indicator ──────────────────────────────────────────────────────────
function TypingIndicator() {
  return (
    <div style={{ display: "flex", justifyContent: "flex-start", marginBottom: "18px" }}>
      <div style={{ padding: "14px 20px", borderRadius: "20px", background: "var(--card)", border: "1px solid var(--border)", boxShadow: "0 2px 8px rgba(0,0,0,0.06)", display: "flex", gap: "5px", alignItems: "center" }}>
        {[0, 1, 2].map((i) => (
          <div key={i} style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#a5b4fc", animation: "bounce 1.2s infinite", animationDelay: `${i * 0.2}s` }} />
        ))}
      </div>
    </div>
  );
}

// ─── Loading Skeleton — Fix #2 ─────────────────────────────────────────────────
function LoadingSkeleton({ label }) {
  return (
    <div style={{ display: "flex", justifyContent: "flex-start", marginBottom: "16px" }}>
      <div style={{ maxWidth: "85%", padding: "16px 20px", borderRadius: "20px", background: "var(--card)", border: "1px solid var(--border)", boxShadow: "0 2px 8px rgba(0,0,0,0.06)", width: "420px" }}>
        <div style={{ fontSize: "13px", color: "var(--muted)", marginBottom: "12px", fontWeight: "600" }}>
          ✨ {label}…
        </div>
        {[100, 85, 92, 70, 88].map((w, i) => (
          <div key={i} style={{
            height: "12px", borderRadius: "6px", background: "var(--skeleton)",
            marginBottom: "10px", width: `${w}%`,
            animation: "shimmer 1.5s infinite", animationDelay: `${i * 0.15}s`,
          }} />
        ))}
      </div>
    </div>
  );
}

// ─── Empty State ───────────────────────────────────────────────────────────────
function EmptyState() {
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "12px", padding: "40px", textAlign: "center" }}>
      <div style={{ fontSize: "52px" }}>📄</div>
      <p style={{ fontSize: "18px", fontWeight: "700", color: "var(--text)", margin: 0 }}>
        Upload a PDF to get started
      </p>
      <p style={{ fontSize: "14px", margin: 0, maxWidth: "320px", lineHeight: "1.6", color: "var(--muted)" }}>
        Ask questions, generate a summary, or take an interactive quiz from your document.
      </p>
      <div style={{ display: "flex", gap: "10px", marginTop: "8px", flexWrap: "wrap", justifyContent: "center" }}>
        {["💬 Ask questions", "📝 Summarize", "🧠 Interactive Quiz"].map((hint) => (
          <span key={hint} style={{ padding: "8px 14px", borderRadius: "20px", background: "var(--chip)", fontSize: "13px", color: "var(--muted)", fontWeight: "500" }}>
            {hint}
          </span>
        ))}
      </div>
    </div>
  );
}

// ─── PDF Metadata Bar — Fix #9 ────────────────────────────────────────────────
function PdfMetaBar({ meta, dark }) {
  if (!meta) return null;
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: "16px",
      padding: "10px 16px", borderRadius: "14px",
      background: dark ? "#1e293b" : "#f0f9ff",
      border: `1px solid ${dark ? "#334155" : "#bae6fd"}`,
      marginBottom: "16px", fontSize: "13px",
      color: dark ? "#7dd3fc" : "#0369a1",
      fontWeight: "500", flexWrap: "wrap",
    }}>
      <span>📄 <strong>{meta.name}</strong></span>
      <span>📏 {meta.size}</span>
      {meta.pages && <span>📖 {meta.pages} pages</span>}
      <span style={{ marginLeft: "auto", color: dark ? "#4ade80" : "#16a34a" }}>✅ Ready</span>
    </div>
  );
}

// ─── Interactive Quiz — Fix #8 ────────────────────────────────────────────────
function InteractiveQuiz({ content }) {
  const [answers, setAnswers] = useState({});
  const [revealed, setRevealed] = useState({});

  // Parse MCQs
  const mcqBlocks = [];
  const mcqRegex = /\*\*Q(\d+)\.\s(.+?)\*\*\n((?:[A-D]\).+\n?)+)\n?✅\s\*\*Answer:\*\*\s(.+)/g;
  let m;
  while ((m = mcqRegex.exec(content)) !== null) {
    const opts = [];
    const optRegex = /([A-D])\)\s(.+)/g;
    let om;
    while ((om = optRegex.exec(m[3])) !== null) opts.push({ letter: om[1], text: om[2].trim() });
    mcqBlocks.push({ num: m[1], question: m[2].trim(), options: opts, answer: m[4].trim() });
  }

  // Parse interview questions
  const interviewBlocks = [];
  const ivRegex = /\*\*Q(\d+)\.\s(.+?)\*\*\n💡\s\*\*Answer:\*\*\s([\s\S]+?)(?=\n\*\*Q\d+\.|$)/g;
  while ((m = ivRegex.exec(content)) !== null) {
    interviewBlocks.push({ num: m[1], question: m[2].trim(), answer: m[3].trim() });
  }

  // Fallback to plain markdown if parsing fails
  if (mcqBlocks.length === 0 && interviewBlocks.length === 0) {
    return <ReactMarkdown>{content}</ReactMarkdown>;
  }

  return (
    <div style={{ width: "100%" }}>
      {mcqBlocks.length > 0 && (
        <>
          <p style={{ fontWeight: "700", fontSize: "15px", marginBottom: "14px", color: "var(--text)" }}>
            📝 Multiple Choice Questions
          </p>
          {mcqBlocks.map((q) => {
            const selected = answers[q.num];
            const isRevealed = revealed[q.num];
            const correctLetter = q.answer.split(")")[0].trim();
            return (
              <div key={q.num} style={{ marginBottom: "18px", padding: "16px", borderRadius: "16px", background: "var(--chip)", border: "1px solid var(--border)" }}>
                <p style={{ fontWeight: "600", marginBottom: "12px", color: "var(--text)", fontSize: "14px" }}>
                  Q{q.num}. {q.question}
                </p>
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {q.options.map((opt) => {
                    let bg = "var(--card)";
                    let border = "1px solid var(--border)";
                    if (isRevealed) {
                      if (opt.letter === correctLetter) { bg = "#dcfce7"; border = "1.5px solid #16a34a"; }
                      else if (opt.letter === selected && selected !== correctLetter) { bg = "#fee2e2"; border = "1.5px solid #dc2626"; }
                    } else if (selected === opt.letter) {
                      bg = "#ede9fe"; border = "1.5px solid #7c3aed";
                    }
                    return (
                      <button key={opt.letter}
                        onClick={() => !isRevealed && setAnswers((p) => ({ ...p, [q.num]: opt.letter }))}
                        style={{ textAlign: "left", padding: "10px 14px", borderRadius: "10px", border, background: bg, cursor: isRevealed ? "default" : "pointer", fontSize: "14px", color: "var(--text)", fontFamily: "inherit", transition: "all 0.2s" }}>
                        <strong>{opt.letter})</strong> {opt.text}
                      </button>
                    );
                  })}
                </div>
                {!isRevealed && selected && (
                  <button onClick={() => setRevealed((p) => ({ ...p, [q.num]: true }))}
                    style={{ marginTop: "10px", padding: "7px 16px", borderRadius: "10px", border: "none", background: "linear-gradient(135deg, #4f46e5, #7c3aed)", color: "white", cursor: "pointer", fontSize: "13px", fontWeight: "600", fontFamily: "inherit" }}>
                    Check Answer
                  </button>
                )}
                {isRevealed && (
                  <p style={{ marginTop: "10px", fontSize: "13px", color: selected === correctLetter ? "#16a34a" : "#dc2626", fontWeight: "600" }}>
                    {selected === correctLetter ? "✅ Correct!" : `❌ Incorrect — Correct answer: ${q.answer}`}
                  </p>
                )}
              </div>
            );
          })}
        </>
      )}

      {interviewBlocks.length > 0 && (
        <>
          <p style={{ fontWeight: "700", fontSize: "15px", margin: "18px 0 14px", color: "var(--text)" }}>
            🎤 Interview Questions
          </p>
          {interviewBlocks.map((q) => (
            <div key={q.num} style={{ marginBottom: "14px", padding: "14px 16px", borderRadius: "14px", background: "var(--chip)", border: "1px solid var(--border)" }}>
              <p style={{ fontWeight: "600", marginBottom: "8px", color: "var(--text)", fontSize: "14px" }}>
                Q{q.num}. {q.question}
              </p>
              {revealed[`iv_${q.num}`]
                ? <p style={{ fontSize: "14px", color: "var(--muted)", lineHeight: "1.7" }}>💡 {q.answer}</p>
                : <button onClick={() => setRevealed((p) => ({ ...p, [`iv_${q.num}`]: true }))}
                    style={{ padding: "7px 14px", borderRadius: "10px", border: "1px solid var(--border)", background: "var(--card)", color: "var(--muted)", cursor: "pointer", fontSize: "13px", fontWeight: "600", fontFamily: "inherit" }}>
                    Show Answer
                  </button>
              }
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ─── Main App ──────────────────────────────────────────────────────────────────
export default function App() {
  const [file, setFile] = useState(null);
  const [pdfMeta, setPdfMeta] = useState(null);
  const [question, setQuestion] = useState("");
  const [uploading, setUploading] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [thinkingLabel, setThinkingLabel] = useState("");
  const [images, setImages] = useState([]);
  const [messages, setMessages] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [dark, setDark] = useState(false);
  const chatEndRef = useRef(null);
  const isFirstRender = useRef(true);

  // ── Dark mode CSS vars — Fix #10 ─────────────────────────────────────────────
  useEffect(() => {
    const r = document.documentElement;
    if (dark) {
      r.style.setProperty("--bg",       "linear-gradient(135deg, #0f172a, #1e1b4b)");
      r.style.setProperty("--surface",  "#0f172a");
      r.style.setProperty("--card",     "#1e293b");
      r.style.setProperty("--border",   "#334155");
      r.style.setProperty("--text",     "#f1f5f9");
      r.style.setProperty("--muted",    "#94a3b8");
      r.style.setProperty("--chip",     "#1e293b");
      r.style.setProperty("--input-bg", "#1e293b");
      r.style.setProperty("--skeleton", "#334155");
    } else {
      r.style.setProperty("--bg",       "linear-gradient(135deg, #667eea, #764ba2)");
      r.style.setProperty("--surface",  "#ffffff");
      r.style.setProperty("--card",     "#ffffff");
      r.style.setProperty("--border",   "#e5e7eb");
      r.style.setProperty("--text",     "#1e293b");
      r.style.setProperty("--muted",    "#64748b");
      r.style.setProperty("--chip",     "#f1f5f9");
      r.style.setProperty("--input-bg", "#ffffff");
      r.style.setProperty("--skeleton", "#e2e8f0");
    }
  }, [dark]);

  // ── Auto-scroll (skip initial render) ────────────────────────────────────────
  useEffect(() => {
    if (isFirstRender.current) { isFirstRender.current = false; return; }
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, thinking]);

  // ── Toast ─────────────────────────────────────────────────────────────────────
  const showToast = (message, type = "info") => {
    const id = Date.now();
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3000);
  };

  // ── Build history for backend — Fix #1 ───────────────────────────────────────
  const buildHistory = () =>
    messages
      .filter((m) => (m.role === "user" || m.role === "ai") && m.content)
      .slice(-12)
      .map((m) => ({ role: m.role === "ai" ? "assistant" : "user", content: m.content }));

  // ── Upload PDF ───────────────────────────────────────────────────────────────
  const uploadPDF = async (selectedFile) => {
    if (!selectedFile) return;
    const formData = new FormData();
    formData.append("file", selectedFile);
    try {
      setUploading(true);
      const response = await axios.post(`${BASE_URL}/upload`, formData, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      setImages(response.data.images || []);
      // Fix #9 — store metadata
      setPdfMeta({
        name: selectedFile.name,
        size: `${(selectedFile.size / (1024 * 1024)).toFixed(2)} MB`,
        pages: response.data.pages || null,
      });
      showToast("✅ PDF uploaded successfully", "success");
    } catch {
      showToast("❌ Upload failed. Please try again.", "error");
    } finally {
      setUploading(false);
    }
  };

  // ── Guard ─────────────────────────────────────────────────────────────────────
  const requirePDF = () => {
    if (!file) { showToast("⚠️ Please upload a PDF first.", "error"); return false; }
    return true;
  };

  // ── New Chat — Fix #5 ─────────────────────────────────────────────────────────
  const newChat = () => {
    setMessages([]);
    setQuestion("");
    setFile(null);
    setPdfMeta(null);
    setImages([]);
    showToast("🆕 New chat started", "info");
  };

  // ── Ask Question — Fix #1 sends history ──────────────────────────────────────
  const askQuestion = async () => {
    if (!question.trim()) return;
    if (!requirePDF()) return;
    const wantsImages = /diagram|image|figure|chart/i.test(question);
    const userMsg = { role: "user", content: question };
    setMessages((prev) => [...prev, userMsg]);
    setQuestion("");
    try {
      setThinking(true);
      setThinkingLabel("Thinking");
      const res = await axios.post(`${BASE_URL}/query`, {
        question: userMsg.content,
        history: buildHistory(),   // Fix #1
      });
      setMessages((prev) => [...prev, { role: "ai", content: res.data.answer }]);
      if (wantsImages && images.length > 0) {
        setMessages((prev) => [...prev, { role: "ai", type: "images", images }]);
      }
    } catch {
      setMessages((prev) => [...prev, { role: "ai", content: "⚠️ Could not generate an answer. Please try again." }]);
    } finally {
      setThinking(false);
      setThinkingLabel("");
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); askQuestion(); }
  };

  // ── Summary — Fix #2 skeleton ─────────────────────────────────────────────────
  const generateSummary = async () => {
    if (!requirePDF()) return;
    try {
      setThinking(true);
      setThinkingLabel("Generating Summary");
      const res = await axios.post(`${BASE_URL}/summarize`);
      setMessages((prev) => [...prev, { role: "ai", content: res.data.summary }]);
    } catch {
      showToast("❌ Summary generation failed.", "error");
    } finally {
      setThinking(false);
      setThinkingLabel("");
    }
  };

  // ── Quiz — Fix #2 skeleton + Fix #8 interactive ───────────────────────────────
  const generateQuiz = async () => {
    if (!requirePDF()) return;
    try {
      setThinking(true);
      setThinkingLabel("Generating Quiz");
      const res = await axios.post(`${BASE_URL}/quiz`);
      setMessages((prev) => [...prev, { role: "ai", content: res.data.quiz, type: "quiz" }]);
    } catch {
      showToast("❌ Quiz generation failed.", "error");
    } finally {
      setThinking(false);
      setThinkingLabel("");
    }
  };

  // ── Export PDF ────────────────────────────────────────────────────────────────
  const exportPDF = () => {
    if (messages.length === 0) { showToast("⚠️ Nothing to export yet.", "error"); return; }
    const doc = new jsPDF();
    let y = 10;
    messages.forEach((msg) => {
      if (msg.type === "images" || msg.type === "quiz") return;
      const text = `${msg.role.toUpperCase()}: ${msg.content}`;
      const split = doc.splitTextToSize(text, 180);
      doc.text(split, 10, y);
      y += split.length * 7 + 10;
      if (y > 270) { doc.addPage(); y = 10; }
    });
    doc.save("chat.pdf");
    showToast("✅ Chat exported as PDF", "success");
  };

  // ─── Render ──────────────────────────────────────────────────────────────────
  return (
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&display=swap');
        * { box-sizing: border-box; margin: 0; padding: 0; }
        :root {
          --bg: linear-gradient(135deg, #667eea, #764ba2);
          --surface: #ffffff; --card: #ffffff; --border: #e5e7eb;
          --text: #1e293b; --muted: #64748b; --chip: #f1f5f9;
          --input-bg: #ffffff; --skeleton: #e2e8f0;
        }
        body {
          font-family: 'DM Sans', sans-serif;
          background: var(--bg);
          min-height: 100vh;
          transition: background 0.4s;
        }

        @keyframes slideIn  { from { transform: translateX(40px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
        @keyframes bounce   { 0%,80%,100% { transform: translateY(0); opacity:.4; } 40% { transform: translateY(-6px); opacity:1; } }
        @keyframes shimmer  { 0%,100% { opacity: 0.4; } 50% { opacity: 1; } }

        ::-webkit-scrollbar { width: 6px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 99px; }

        .btn {
          padding: 10px 18px; border-radius: 12px; border: none; color: white;
          cursor: pointer; font-weight: 600; font-size: 14px;
          font-family: 'DM Sans', sans-serif;
          transition: opacity 0.15s, transform 0.15s;
        }
        .btn:hover  { opacity: 0.88; transform: translateY(-1px); }
        .btn:active { opacity: 1;    transform: translateY(0); }
        .btn:disabled { opacity: 0.45; cursor: not-allowed; transform: none; }

        .msg-ai p  { margin-bottom: 8px; line-height: 1.75; color: var(--text); }
        .msg-ai ul, .msg-ai ol { padding-left: 20px; margin-bottom: 8px; text-align: left; }
        .msg-ai li { margin-bottom: 4px; line-height: 1.7; text-align: left; color: var(--text); }
        .msg-ai h1,.msg-ai h2,.msg-ai h3 { margin: 10px 0 6px; color: var(--text); }
        .msg-ai strong { color: var(--text); }
        .msg-ai code { background: var(--chip); padding: 2px 6px; border-radius: 6px; font-size: 13px; }
        .msg-ai pre  { background: var(--chip); padding: 12px; border-radius: 10px; overflow-x: auto; margin-bottom: 8px; }
        .msg-user p  { margin-bottom: 8px; line-height: 1.75; }

        .file-label {
          display: inline-flex; align-items: center; gap: 8px;
          padding: 10px 18px; border-radius: 12px;
          background: var(--chip); border: 1.5px dashed var(--border);
          cursor: pointer; font-size: 14px; font-weight: 600; color: var(--muted);
          transition: background 0.15s;
        }
        .file-label:hover { opacity: 0.85; }
        input[type="file"] { display: none; }
      `}</style>

      <Toast toasts={toasts} />

      <div style={{ minHeight: "100vh", display: "flex", justifyContent: "center", alignItems: "center", padding: "20px" }}>
        <div style={{
          width: "100%", maxWidth: "900px", height: "92vh",
          background: "var(--surface)", borderRadius: "28px", padding: "28px",
          display: "flex", flexDirection: "column",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)", transition: "background 0.4s",
        }}>

          {/* ── Header ── */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "16px" }}>
            <div>
              <h1 style={{ color: "#4f46e5", fontSize: "22px", fontWeight: "700" }}>🤖 Smart Document Analyzer</h1>
              <p style={{ color: "var(--muted)", fontSize: "13px", marginTop: "2px" }}>Upload a PDF and start exploring its content</p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>

              {/* Dark mode toggle — Fix #10 */}
              <button onClick={() => setDark((d) => !d)} title="Toggle dark mode"
                style={{ padding: "9px 14px", borderRadius: "12px", border: "1.5px solid var(--border)", background: "var(--chip)", cursor: "pointer", fontSize: "16px", lineHeight: 1, color: "var(--text)" }}>
                {dark ? "☀️" : "🌙"}
              </button>

              {/* New Chat — Fix #5 */}
              {messages.length > 0 && (
                <button onClick={newChat} className="btn"
                  style={{ background: "linear-gradient(135deg, #64748b, #94a3b8)", fontSize: "13px", padding: "9px 14px" }}>
                  🆕 New Chat
                </button>
              )}

              {/* File upload */}
              <label htmlFor="pdf-upload" className="file-label">
                {uploading ? "⏳ Uploading…" : file ? `📄 ${file.name.length > 18 ? file.name.slice(0, 16) + "…" : file.name}` : "📎 Upload PDF"}
              </label>
              <input id="pdf-upload" type="file" accept=".pdf"
                onChange={(e) => { const f = e.target.files[0]; if (!f) return; setFile(f); uploadPDF(f); }} />
            </div>
          </div>

          {/* ── PDF Metadata Bar — Fix #9 ── */}
          <PdfMetaBar meta={pdfMeta} dark={dark} />

          {/* ── Action Buttons ── */}
          <div style={{ display: "flex", gap: "10px", marginBottom: "16px" }}>
            <button className="btn" onClick={generateSummary} disabled={thinking || uploading}
              style={{ background: "linear-gradient(135deg, #0ea5e9, #38bdf8)" }}>
              📝 Summary
            </button>
            <button className="btn" onClick={generateQuiz} disabled={thinking || uploading}
              style={{ background: "linear-gradient(135deg, #f59e0b, #fbbf24)" }}>
              🧠 Quiz
            </button>
            <button className="btn" onClick={exportPDF} disabled={messages.length === 0}
              style={{ background: "linear-gradient(135deg, #16a34a, #22c55e)", marginLeft: "auto" }}>
              ⬇️ Export PDF
            </button>
          </div>

          {/* ── Chat Area ── */}
          <div style={{ flex: 1, overflowY: "auto", padding: "18px", background: dark ? "#0f172a" : "#f8fafc", borderRadius: "20px", display: "flex", flexDirection: "column", transition: "background 0.4s" }}>

            {messages.length === 0 ? <EmptyState /> : messages.map((msg, i) => {

              // Images
              if (msg.type === "images") return (
                <div key={i} style={{ marginBottom: "20px", background: "var(--card)", padding: "16px", borderRadius: "18px", border: "1px solid var(--border)" }}>
                  <h3 style={{ marginBottom: "14px", fontSize: "15px", color: "var(--text)" }}>📊 Extracted Diagrams</h3>
                  <div style={{ display: "flex", gap: "12px", overflowX: "auto" }}>
                    {msg.images.map((img, idx) => (
                      <img key={idx} src={img} alt={`diagram-${idx + 1}`} onClick={() => window.open(img)}
                        style={{ width: "180px", height: "220px", objectFit: "cover", borderRadius: "14px", border: "1px solid var(--border)", cursor: "pointer", flexShrink: 0, transition: "transform 0.2s" }}
                        onMouseOver={(e) => e.currentTarget.style.transform = "scale(1.05)"}
                        onMouseOut={(e) => e.currentTarget.style.transform = "scale(1)"} />
                    ))}
                  </div>
                </div>
              );

              // Interactive quiz — Fix #8
              if (msg.type === "quiz") return (
                <div key={i} style={{ display: "flex", justifyContent: "flex-start", marginBottom: "16px" }}>
                  <div className="msg-ai" style={{ width: "100%", maxWidth: "95%", padding: "18px", borderRadius: "20px", background: "var(--card)", border: "1px solid var(--border)", boxShadow: "0 2px 8px rgba(0,0,0,0.07)" }}>
                    <InteractiveQuiz content={msg.content} />
                  </div>
                </div>
              );

              // Normal message
              const isUser = msg.role === "user";
              return (
                <div key={i} style={{ display: "flex", justifyContent: isUser ? "flex-end" : "flex-start", marginBottom: "16px" }}>
                  <div className={isUser ? "msg-user" : "msg-ai"} style={{
                    maxWidth: "85%", padding: "14px 18px", borderRadius: "20px",
                    background: isUser ? "linear-gradient(135deg, #4f46e5, #7c3aed)" : "var(--card)",
                    color: isUser ? "white" : "var(--text)",
                    border: isUser ? "none" : "1px solid var(--border)",
                    lineHeight: "1.75", wordBreak: "break-word",
                    boxShadow: "0 2px 8px rgba(0,0,0,0.07)", fontSize: "15px",
                  }}>
                    <ReactMarkdown>{msg.content}</ReactMarkdown>
                    {!isUser && (
                      <button onClick={() => { navigator.clipboard.writeText(msg.content); showToast("📋 Copied to clipboard", "success"); }}
                        style={{ marginTop: "10px", padding: "5px 12px", borderRadius: "8px", border: "none", background: "var(--chip)", cursor: "pointer", fontSize: "12px", color: "var(--muted)", fontWeight: "600", fontFamily: "inherit" }}>
                        📋 Copy
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Fix #2 — skeleton for Summary/Quiz, dots for question */}
            {thinking && thinkingLabel !== "Thinking"
              ? <LoadingSkeleton label={thinkingLabel} />
              : thinking && <TypingIndicator />
            }
            <div ref={chatEndRef} />
          </div>

          {/* ── Input Bar ── */}
          <div style={{ marginTop: "16px" }}>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: "5px" }}>
              <span style={{ fontSize: "12px", color: question.length > MAX_QUESTION_LENGTH * 0.8 ? "#f59e0b" : "var(--muted)" }}>
                {question.length} / {MAX_QUESTION_LENGTH}
              </span>
            </div>
            <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
              <input
                value={question}
                onChange={(e) => e.target.value.length <= MAX_QUESTION_LENGTH && setQuestion(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Ask about your PDF… (Enter to send)"
                disabled={thinking || uploading}
                style={{
                  flex: 1, padding: "14px 20px", borderRadius: "30px",
                  border: "1.5px solid var(--border)", outline: "none",
                  fontSize: "15px", fontFamily: "inherit", color: "var(--text)",
                  background: thinking || uploading ? "var(--chip)" : "var(--input-bg)",
                  transition: "border-color 0.2s, background 0.3s",
                }}
                onFocus={(e) => e.target.style.borderColor = "#818cf8"}
                onBlur={(e) => e.target.style.borderColor = "var(--border)"}
              />
              <button className="btn" onClick={askQuestion}
                disabled={thinking || uploading || !question.trim()}
                style={{
                  background: (thinking || uploading || !question.trim()) ? "#c7d2fe" : "linear-gradient(135deg, #4f46e5, #7c3aed)",
                  padding: "14px 26px", borderRadius: "30px", flexShrink: 0,
                  color: "white", transition: "background 0.2s",
                }}>
                {thinking && thinkingLabel === "Thinking" ? "⏳" : "Send ➤"}
              </button>
            </div>
          </div>

        </div>
      </div>
    </>
  );
}