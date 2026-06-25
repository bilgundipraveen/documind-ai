import logging
import os
import re

from dotenv import load_dotenv
from fastapi import APIRouter, HTTPException
from groq import Groq
from langchain_community.vectorstores import FAISS
from langchain_huggingface import HuggingFaceEmbeddings
from pydantic import BaseModel

# ─── Logging ───────────────────────────────────────────────────────────────────
logger = logging.getLogger(__name__)

# ─── Load ENV ──────────────────────────────────────────────────────────────────
load_dotenv(dotenv_path=".env")

router = APIRouter()

# ─── Groq Client ───────────────────────────────────────────────────────────────
api_key = os.getenv("GROQ_API_KEY")

if not api_key:
    raise ValueError("GROQ_API_KEY is missing in .env")

client = Groq(api_key=api_key)

# ─── Embedding Model ───────────────────────────────────────────────────────────
# Loaded once at startup with proper error reporting
try:
    embedding_model = HuggingFaceEmbeddings(
        model_name="sentence-transformers/all-MiniLM-L6-v2"
    )
    logger.info("Embedding model loaded successfully.")
except Exception as e:
    logger.error(f"Failed to load embedding model: {e}")
    raise RuntimeError(f"Embedding model load failed: {e}") from e

# ─── Constants ─────────────────────────────────────────────────────────────────
FAISS_INDEX_PATH = "faiss_index"
MAX_CONTEXT_CHARS = 6000   # ~1500 tokens; keeps prompts within safe limits
RETRIEVAL_K = 6
FETCH_K = 20


# ─── Vector DB Loader ──────────────────────────────────────────────────────────
# Returns the DB or raises HTTPException — kept as a helper but only
# called from inside route handlers so FastAPI can catch it correctly.
def load_vector_db() -> FAISS:
    if not os.path.exists(FAISS_INDEX_PATH):
        raise HTTPException(
            status_code=400,
            detail="No PDF uploaded yet. Please upload a document first.",
        )
    try:
        return FAISS.load_local(
            FAISS_INDEX_PATH,
            embedding_model,
            allow_dangerous_deserialization=True,
        )
    except Exception as e:
        logger.error(f"Failed to load FAISS index: {e}")
        raise HTTPException(status_code=500, detail="Failed to load vector database.")


# ─── Clean Text ────────────────────────────────────────────────────────────────
# FIX: Removed the unicode_escape encode/decode — it was corrupting
# Unicode characters (emojis, accented letters) and was being
# called twice (once here, once at the call site).
# FIX: No longer strips markdown symbols (#, *, `) because the
# frontend uses ReactMarkdown to render them properly.
def clean_text(text: str) -> str:
    if not text:
        return ""
    # Collapse multiple spaces/tabs into one
    text = re.sub(r"[ \t]+", " ", text)
    # Collapse 3+ consecutive newlines into two (preserve paragraph breaks)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


# ─── Retrieve Chunks ───────────────────────────────────────────────────────────
def retrieve_chunks(vector_db: FAISS, query: str) -> list:
    """Use MMR search with fallback to similarity search."""
    try:
        return vector_db.max_marginal_relevance_search(
            query, k=RETRIEVAL_K, fetch_k=FETCH_K, lambda_mult=0.7
        )
    except Exception:
        logger.warning("MMR search failed, falling back to similarity search.")
        return vector_db.similarity_search(query, k=RETRIEVAL_K)


# ─── Build Context ─────────────────────────────────────────────────────────────
def build_context(docs: list) -> str:
    """Join and truncate chunks to stay within token budget."""
    chunks = [clean_text(doc.page_content) for doc in docs if doc.page_content]
    context = "\n\n".join(filter(None, chunks))
    # Truncate if too long to avoid silent token-limit failures
    if len(context) > MAX_CONTEXT_CHARS:
        context = context[:MAX_CONTEXT_CHARS] + "\n\n[Context truncated for length]"
    return context


# ─── Build Sources ─────────────────────────────────────────────────────────────
def build_sources(docs: list) -> list:
    sources = []
    for doc in docs:
        meta = doc.metadata or {}
        sources.append({
            "page": meta.get("page", "unknown"),
            "source": meta.get("source", "unknown"),
            "content": clean_text(doc.page_content[:150]),
        })
    return sources


# ─── LLM Call ──────────────────────────────────────────────────────────────────
def generate_response(system_prompt: str, user_prompt: str, history: list = None) -> str:
    """
    Call Groq with an optional conversation history for multi-turn support.
    FIX: history is now actually used instead of being silently ignored.
    """
    messages = [{"role": "system", "content": system_prompt}]

    # Inject prior conversation turns (up to last 6 to manage token usage)
    if history:
        for turn in history[-6:]:
            role = turn.get("role", "")
            content = turn.get("content", "")
            if role in ("user", "assistant") and content:
                messages.append({"role": role, "content": content})

    messages.append({"role": "user", "content": user_prompt})

    response = client.chat.completions.create(
        model="llama-3.3-70b-versatile",
        messages=messages,
        temperature=0.1,
        max_tokens=800,
    )
    return response.choices[0].message.content


# ─── Request Model ─────────────────────────────────────────────────────────────
class QueryRequest(BaseModel):
    question: str
    history: list = []   # Each item: {"role": "user"|"assistant", "content": "..."}


# ─── /query ────────────────────────────────────────────────────────────────────
@router.post("/query")
def ask_question(data: QueryRequest):
    try:
        vector_db = load_vector_db()

        docs = retrieve_chunks(vector_db, data.question.lower().strip())

        if not docs:
            raise HTTPException(
                status_code=404,
                detail="No relevant content found in the PDF.",
            )

        context = build_context(docs)
        sources = build_sources(docs)

        system_prompt = (
            "You are a Smart Document Analyzer AI assistant. "
            "Answer ONLY from the provided context. "
            "Use clear, student-friendly language. "
            "Format answers with markdown (bullet points, bold, headers) where helpful. "
            "If the answer is not in the context, say: "
            "'The document does not contain enough information about this.'"
        )

        user_prompt = f"""Context:
{context}

Question:
{data.question}

Generate a clean, well-formatted answer."""

        answer = generate_response(system_prompt, user_prompt, history=data.history)

        return {
            "question": data.question,
            "answer": clean_text(answer),
            "sources": sources,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"QUERY ERROR: {e}")
        raise HTTPException(status_code=500, detail=f"Query failed: {str(e)}")


# ─── /summarize ────────────────────────────────────────────────────────────────
@router.post("/summarize")
def summarize_document():
    try:
        vector_db = load_vector_db()

        docs = vector_db.similarity_search(
            "important concepts summary overview", k=8
        )

        context = build_context(docs)

        system_prompt = (
            "You are a Smart Document Analyzer AI. "
            "Summarize documents clearly using markdown formatting."
        )

        user_prompt = f"""Summarize the document into these sections:

## 1. Key Concepts
## 2. Important Topics
## 3. Quick Revision Notes

Rules:
- Use bullet points
- Be concise
- Use proper markdown formatting

Context:
{context}"""

        # FIX: Removed the double unicode_escape decode that was corrupting output
        summary = generate_response(system_prompt, user_prompt)

        return {"summary": clean_text(summary)}

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"SUMMARY ERROR: {e}")
        raise HTTPException(status_code=500, detail=f"Summary failed: {str(e)}")


# ─── /quiz ─────────────────────────────────────────────────────────────────────
@router.post("/quiz")
def generate_quiz():
    try:
        vector_db = load_vector_db()

        docs = vector_db.similarity_search(
            "important concepts questions answers", k=8
        )

        context = build_context(docs)

        system_prompt = (
            "You are a Smart Document Analyzer AI. "
            "Generate quizzes strictly from the provided context using clean markdown."
        )

        # FIX: Removed the broken regex formatter that used raw-string double-escapes
        # (r"(\\d+\\.)" never matched anything). The LLM now formats directly via prompt.
        user_prompt = f"""Generate a quiz with this exact markdown format:

## Multiple Choice Questions

**Q1. [Question]**
A) Option
B) Option
C) Option
D) Option

✅ **Answer:** [Correct option]

---

(Repeat for Q2 through Q5)

## Interview Questions

**Q1. [Question]**
💡 **Answer:** [Answer]

(Repeat for Q2 and Q3)

Rules:
- Use only information from the context below
- Keep questions student-friendly and concise
- Do not add any preamble or closing remarks

Context:
{context}"""

        # FIX: Removed double unicode_escape decode and broken string replacements
        quiz = generate_response(system_prompt, user_prompt)

        return {"quiz": clean_text(quiz)}

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"QUIZ ERROR: {e}")
        raise HTTPException(status_code=500, detail=f"Quiz generation failed: {str(e)}")