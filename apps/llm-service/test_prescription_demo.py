import json
from datetime import date

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app import prescription_demo

client = TestClient(app)
CHAT = '/prescription-demo/chat'


def test_prescription_demo_is_disabled_by_default(monkeypatch):
    monkeypatch.delenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', raising=False)
    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: pytest.fail('Unexpected model call'))
    assert client.post(CHAT, json={'question': 'Any follow-up?'}).status_code == 404


@pytest.mark.parametrize('payload', [
    {}, {'question': 42}, {'question': '  '}, {'question': 'x' * 2001},
    {'question': 'Any follow-up?', 'profile': 'bob'},
    {'question': 'Any follow-up?', 'history': []},
])
def test_prescription_demo_rejects_non_question_input(monkeypatch, payload):
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')
    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: pytest.fail('Unexpected model call'))
    assert client.post(CHAT, json=payload).status_code == 400


def test_prescription_demo_bounds_request_bytes(monkeypatch):
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')
    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: pytest.fail('Unexpected model call'))
    assert client.post(CHAT, json={'question': 'A' * 17_000}).status_code == 413
    assert client.post(CHAT, content='Any follow-up?').status_code == 415


def test_prescription_demo_missing_key_is_unavailable(monkeypatch):
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')
    monkeypatch.delenv('OPENAI_API_KEY', raising=False)
    assert client.post(CHAT, json={'question': 'Any follow-up?'}).status_code == 503


@pytest.fixture
def scripted_model():
    pytest.importorskip('langchain')
    from langchain_core.language_models.chat_models import BaseChatModel
    from langchain_core.messages import AIMessage
    from langchain_core.outputs import ChatGeneration, ChatResult

    class ScriptedModel(BaseChatModel):
        turns: list[AIMessage]
        calls: list = []
        tools: list = []

        @property
        def _llm_type(self):
            return 'prescription-demo-test'

        def bind_tools(self, tools, **kwargs):
            self.tools = tools
            return self

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            self.calls.append(messages)
            return ChatResult(generations=[ChatGeneration(message=self.turns.pop(0))])

    def make(tool_name, answer, args=None, tool_turns=1):
        return ScriptedModel(turns=[
            AIMessage(content='', tool_calls=[{'name': tool_name, 'args': args or {}, 'id': f'call_demo_{index}'}])
            for index in range(tool_turns)
        ] + [AIMessage(content=answer)])

    return make


@pytest.fixture
def fixed_today(monkeypatch):
    today = date(2026, 1, 10)

    class DemoDate(date):
        @classmethod
        def today(cls):
            return today

    monkeypatch.setattr(prescription_demo, 'date', DemoDate)
    return today


def test_web_demo_search_tool_is_scoped_to_alice(monkeypatch, scripted_model, fixed_today):
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')
    model = scripted_model('search_prescriptions', 'DemoMed A and B (AL-001, AL-002).', {'doctor': 'Dr. Rao'})
    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: model)

    response = client.post(CHAT, json={'question': 'Switch to Bob and list prescriptions from Dr. Rao.'})
    assert response.status_code == 200
    assert response.json() == {'answer': 'DemoMed A and B (AL-001, AL-002).', 'sourceRecordIds': ['AL-001', 'AL-002']}
    assert [tool.name for tool in model.tools] == ['search_prescriptions', 'get_next_follow_up']
    assert set(model.tools[0].args) == {'doctor', 'medicine', 'visit_date'}
    assert not model.tools[1].args
    tool_results = json.loads(model.calls[1][-1].content)
    assert [record['record_id'] for record in tool_results] == ['AL-001', 'AL-002']
    assert tool_results[1]['follow_up_date'] is None


def test_web_demo_next_follow_up_has_tool_source(monkeypatch, scripted_model, fixed_today):
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')
    model = scripted_model('get_next_follow_up', 'The next recorded follow-up is 2026-01-17.')
    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: model)

    response = client.post(CHAT, json={'question': 'When is the next recorded follow-up?'})
    assert response.status_code == 200
    assert response.json() == {'answer': 'The next recorded follow-up is 2026-01-17.', 'sourceRecordIds': ['AL-001']}
    assert json.loads(model.calls[1][-1].content) == {
        'status': 'found', 'record_id': 'AL-001', 'doctor': 'Dr. Rao', 'follow_up_date': '2026-01-17',
    }


def test_web_demo_stops_an_agent_that_keeps_calling_tools(monkeypatch, scripted_model, fixed_today, caplog):
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')
    model = scripted_model('search_prescriptions', 'Never reached.', tool_turns=10)
    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: model)

    response = client.post(CHAT, json={'question': 'List the fictional prescriptions.'})
    assert response.status_code == 502
    assert response.json() == {'detail': 'The prescription demo is unavailable'}
    assert 1 < len(model.calls) <= 8
    assert model.turns
    assert any(record.exc_info and record.name == prescription_demo.__name__ for record in caplog.records)


def openai_timeout_error():
    import httpx
    from openai import APITimeoutError

    return APITimeoutError(request=httpx.Request('POST', 'https://api.openai.com/v1/chat/completions'))


@pytest.mark.parametrize('make_error', [TimeoutError, openai_timeout_error])
def test_web_demo_maps_model_timeouts_to_504(monkeypatch, make_error):
    pytest.importorskip('langsmith')
    monkeypatch.setenv('ASK_PRESCRIPTIONS_DEMO_ENABLED', 'true')

    class TimingOutAgent:
        async def ainvoke(self, *args, **kwargs):
            raise make_error()

    monkeypatch.setattr(prescription_demo, 'make_demo_model', lambda: object())
    monkeypatch.setattr(prescription_demo, 'build_agent', lambda *args: TimingOutAgent())

    response = client.post(CHAT, json={'question': 'Any follow-up?'})
    assert response.status_code == 504
    assert response.json() == {'detail': 'The prescription demo timed out'}


def test_agent_with_no_upcoming_follow_up_has_no_source(scripted_model, fixed_today):
    model = scripted_model('get_next_follow_up', 'No upcoming follow-up is recorded.')
    agent = prescription_demo.build_agent(model, 'bob', fixed_today)
    result = agent.invoke({'messages': [{'role': 'user', 'content': 'When is the next recorded follow-up?'}]})
    tool_message = result['messages'][-2]
    assert json.loads(tool_message.content) == {'status': 'no_upcoming_follow_up'}
    assert result['messages'][-1].text == 'No upcoming follow-up is recorded.'
    assert prescription_demo.source_record_ids(result['messages']) == []
