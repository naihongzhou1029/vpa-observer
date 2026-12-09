FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Install dependencies first for layer caching
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source
COPY backend ./backend
COPY frontend ./frontend
COPY VERSION ./VERSION

# Data directory (mounted as volume at runtime)
RUN mkdir -p /app/data

EXPOSE 8050

CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8050"]
