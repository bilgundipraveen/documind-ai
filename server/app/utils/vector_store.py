from langchain_community.vectorstores import FAISS
from langchain_huggingface import HuggingFaceEmbeddings

# Load embedding model once
embedding_model = HuggingFaceEmbeddings(
    model_name="sentence-transformers/all-MiniLM-L6-v2"
)


def create_vector_store(texts, metadatas):
    """
    Create FAISS vector store with metadata (page, source)
    """

    vector_db = FAISS.from_texts(
        texts=texts,
        embedding=embedding_model,
        metadatas=metadatas   # 🔥 IMPORTANT ADDITION
    )

    vector_db.save_local("faiss_index")

    return vector_db