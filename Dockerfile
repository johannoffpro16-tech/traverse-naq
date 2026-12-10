FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --system --uid 10001 traverse
COPY --chown=traverse:traverse transit transit
COPY --chown=traverse:traverse web web
COPY --chown=traverse:traverse config config
RUN mkdir -p /var/data && chown traverse:traverse /var/data
USER traverse
ENV PORT=10000 TRAVERSE_DB=/var/data/region.sqlite TRAVERSE_ALIASES=/var/data/aliases.json
EXPOSE 10000
CMD ["sh", "-c", "python -m transit.bootstrap && exec gunicorn --bind 0.0.0.0:${PORT} --workers 1 --threads 4 --timeout 120 transit.server:application"]
