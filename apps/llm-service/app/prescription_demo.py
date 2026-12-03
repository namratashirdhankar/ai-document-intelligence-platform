import asyncio
import json
import logging
import os
from datetime import date
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, StringConstraints, ValidationError

from prescription_agent_demo import build_agent

router = APIRouter(prefix='/prescription-demo')
DEMO_USER = 'alice'  # The web demo never accepts a profile selector.
logger = logging.getLogger(__name__)


def demo_timeout_errors() -> tuple[type[BaseException], ...]:
    # Imported here so the app still loads when the optional demo dependencies are absent.
    errors: list[type[BaseException]] = [TimeoutError, asyncio.TimeoutError]
    try:
        from openai import APITimeoutError
        errors.append(APITimeoutError)
    except ImportError:
        pass
    try:
        from httpx import TimeoutException
        errors.append(TimeoutException)
    except ImportError:
        pass
    return tuple(errors)


class DemoQuestion(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]


async def read_question(request: Request) -> str:
    if request.headers.get('content-type', '').split(';', 1)[0].strip().lower() != 'application/json':
        raise HTTPException(415, 'Use application/json')
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 16 * 1024:
            raise HTTPException(413, 'Demo request is too large')
        body.extend(chunk)
    try:
        return DemoQuestion.model_validate_json(body).question
    except ValidationError:
        raise HTTPException(400, 'Send only a question of 1-2000 characters') from None


def make_demo_model():
    api_key = os.getenv('OPENAI_API_KEY')
    if not api_key:
        raise HTTPException(503, 'The prescription demo is not configured')

    from langchain_openai import ChatOpenAI

    return ChatOpenAI(
        api_key=api_key, model=os.getenv('OPENAI_MODEL', 'gpt-4o-mini'),
        temperature=0, timeout=8, max_retries=0, max_tokens=500,
    )


def source_record_ids(messages):
    ids = {}
    for message in messages:
        if message.type != 'tool' or message.status != 'success':
            continue
        try:
            rows = json.loads(message.content)
        except (TypeError, ValueError):
            continue
        for row in rows if isinstance(rows, list) else [rows]:
            if isinstance(row, dict) and isinstance(row.get('record_id'), str):
                ids[row['record_id']] = None
    return list(ids)


@router.post('/chat')
async def chat(request: Request):
    if os.getenv('ASK_PRESCRIPTIONS_DEMO_ENABLED') != 'true':
        raise HTTPException(404, 'Prescription demo is disabled')
    question = await read_question(request)
    try:
        model = make_demo_model()
        from langsmith import tracing_context

        with tracing_context(enabled=False):
            agent = build_agent(model, DEMO_USER, date.today())
            result = await asyncio.wait_for(
                agent.ainvoke(
                    {'messages': [{'role': 'user', 'content': question}]},
                    config={'recursion_limit': 8},
                ),
                timeout=18,
            )
        answer = result['messages'][-1].text.strip()
        if not answer or len(answer) > 4000:
            raise ValueError('Invalid demo answer length')
    except HTTPException:
        raise
    except Exception as error:
        if isinstance(error, demo_timeout_errors()):
            logger.warning('Prescription demo request timed out: %s', type(error).__name__)
            raise HTTPException(504, 'The prescription demo timed out') from None
        logger.exception('Prescription demo request failed')
        raise HTTPException(502, 'The prescription demo is unavailable') from None
    return {'answer': answer, 'sourceRecordIds': source_record_ids(result['messages'])}
