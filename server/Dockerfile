FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy \
    PATH=/app/.venv/bin:$PATH
WORKDIR /app

# M17: install the LOCKED dependency set from uv.lock (was: unpinned
# `pip install <latest>` of every dep). uv itself is version-pinned.
RUN pip install --no-cache-dir uv==0.13.5

# Project metadata first (better layer caching), then source, then sync.
COPY server/pyproject.toml server/uv.lock server/README.md server/alembic.ini ./
COPY server/app ./app
COPY server/alembic ./alembic
COPY server/main.py ./main.py

RUN uv sync --locked --no-dev

# Non-root runtime user
RUN useradd -m appuser && chown -R appuser /app
USER appuser

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/ready').read()"

# Run migrations then start the API (single worker; scale via Render instances).
# Migrations are idempotent (`alembic upgrade head` on an up-to-date DB is a
# no-op apart from the version-table read).
CMD ["sh", "-c", "python -m alembic upgrade head && python main.py --host 0.0.0.0 --port 8000"]
