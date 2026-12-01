FROM python:3.12-slim
WORKDIR /app
ARG ASK_PRESCRIPTIONS_DEMO_ENABLED=false
COPY requirements.txt requirements-agent.txt ./
RUN if [ "$ASK_PRESCRIPTIONS_DEMO_ENABLED" = "true" ]; then \
      pip install --no-cache-dir -r requirements.txt -r requirements-agent.txt; \
    else \
      pip install --no-cache-dir -r requirements.txt; \
    fi
COPY prescription_agent_demo.py .
COPY app ./app
CMD ["uvicorn","app.main:app","--host","0.0.0.0","--port","8001"]
