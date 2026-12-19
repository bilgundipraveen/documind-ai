
import logging
from threading import Lock

from langchain_core.embeddings import Embeddings
from langchain_huggingface import HuggingFaceEmbeddings

from app.config import EMBEDDING_MODEL


logger = logging.getLogger(__name__)


class SharedEmbeddings(Embeddings):

    def __init__(self):

        self._lock = Lock()

        logger.info(
            "Initializing embedding model: %s",
            EMBEDDING_MODEL,
        )

        self._model = HuggingFaceEmbeddings(
            model_name=EMBEDDING_MODEL
        )

        logger.info(
            "Embedding model initialized successfully."
        )

    def embed_documents(
        self,
        texts: list[str],
    ) -> list[list[float]]:

        with self._lock:
            return self._model.embed_documents(texts)

    def embed_query(
        self,
        text: str,
    ) -> list[float]:

        with self._lock:
            return self._model.embed_query(text)


# Create one shared instance per backend process.

embedding_model = SharedEmbeddings()
