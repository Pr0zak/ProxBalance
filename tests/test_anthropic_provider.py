"""Request shape and reply handling of the Anthropic provider (no network)."""
import pytest

import ai_provider
from ai_provider import ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_MODELS, AnthropicProvider


@pytest.mark.parametrize("model", [
    "claude-3-5-sonnet-20241022", "claude-3-7-sonnet-20250219", "claude-3-haiku-20240307",
    "claude-sonnet-4-5-20250929", "claude-sonnet-4-20250514", "claude-opus-4-1-20250805", "",
])
def test_retired_model_becomes_the_default(model):
    assert AnthropicProvider("k", model).model == ANTHROPIC_DEFAULT_MODEL


@pytest.mark.parametrize("model", ANTHROPIC_MODELS + ["claude-haiku-4-5-20251001", "claude-sonnet-4-6", "claude-opus-4-8"])
def test_current_model_is_kept_and_gets_no_temperature(model):
    provider = AnthropicProvider("k", model)
    assert provider.model == model
    assert "temperature" not in provider._payload("hi", 2000)


def test_effort_goes_only_to_models_that_take_it():
    new = AnthropicProvider("k", "claude-opus-5-6")._payload("hi", 2000)
    assert new["output_config"] == {"effort": "low"} and new["max_tokens"] > 2000
    old = AnthropicProvider("k", "claude-haiku-4-5-20251001")._payload("hi", 2000)
    assert "output_config" not in old and old["max_tokens"] == 2000


class _Reply:
    def __init__(self, body):
        self.body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


def _enhance(monkeypatch, body):
    monkeypatch.setattr(ai_provider.requests, "post", lambda *a, **k: _Reply(body))
    monkeypatch.setattr(AnthropicProvider, "_build_enhancement_prompt", lambda *a: "p")
    monkeypatch.setattr(ai_provider, "_record_ai_failure", lambda: None)
    return AnthropicProvider("k").enhance_recommendations([{"vmid": 1}], {})


def test_answer_after_a_thinking_block_is_read(monkeypatch):
    out = _enhance(monkeypatch, {"stop_reason": "end_turn", "content": [
        {"type": "thinking", "thinking": ""}, {"type": "text", "text": '{"success": true, "insights": []}'}]})
    assert out == {"success": True, "insights": []}


def test_refusal_is_an_error(monkeypatch):
    out = _enhance(monkeypatch, {"stop_reason": "refusal", "content": []})
    assert out["success"] is False and "declined" in out["error"]
