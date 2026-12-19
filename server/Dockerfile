FROM python:3.11-slim-bookworm
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HF_HOME=/models/hf \
    DOCUMIND_DATA_ROOT=/data
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr tesseract-ocr-eng tesseract-ocr-hin tesseract-ocr-kan \
    poppler-utils libgomp1 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
# CPU-only Torch keeps the standard image suitable for CPU deployments.
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch \
    && pip install --no-cache-dir -r requirements.txt
RUN useradd --uid 10001 --create-home appuser \
    && mkdir -p /data /models/hf && chown -R appuser:appuser /data /models
COPY app ./app
USER appuser
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--proxy-headers", "--forwarded-allow-ips", "172.28.140.10"]
