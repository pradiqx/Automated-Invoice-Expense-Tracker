FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    STORAGE_DIR=/app/storage \
    STAGING_DIR=/app/storage/staging \
    UPLOADS_DIR=/app/storage/uploads \
    DATABASE_URL=sqlite:////app/storage/tracker.db

# Minimal system libraries required by OpenCV, ONNX Runtime, PDFium, and Pillow
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    libgomp1 \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Hugging Face Spaces requires non-root uid 1000
RUN useradd -m -u 1000 user

WORKDIR /app

COPY --chown=user:user requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY --chown=user:user backend /app/backend
COPY --chown=user:user frontend /app/frontend

RUN mkdir -p /app/storage/staging /app/storage/uploads \
    && chown -R user:user /app/storage

USER user

ENV PORT=7860

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-7860}/api/health" || exit 1

CMD ["sh", "-c", "uvicorn backend.main:app --host 0.0.0.0 --port ${PORT:-7860}"]
