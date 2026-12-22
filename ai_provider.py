#!/usr/bin/env python3
"""AI Provider abstraction layer for ProxBalance migration recommendations"""

import json
import logging
import re
import requests
from datetime import datetime, timedelta
from typing import Dict, List, Optional, Any
from abc import ABC, abstractmethod

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Circuit breaker — disable AI temporarily after consecutive failures
# ---------------------------------------------------------------------------

_circuit_breaker: Dict[str, Any] = {"failures": 0, "open_until": None}

CIRCUIT_BREAKER_THRESHOLD = 3       # consecutive failures before opening
CIRCUIT_BREAKER_TIMEOUT = timedelta(minutes=5)


def _record_ai_success() -> None:
    """Reset the circuit breaker after a successful AI call."""
    _circuit_breaker["failures"] = 0
    _circuit_breaker["open_until"] = None


def _record_ai_failure() -> None:
    """Increment failure count and open the circuit if threshold reached."""
    _circuit_breaker["failures"] += 1
    if _circuit_breaker["failures"] >= CIRCUIT_BREAKER_THRESHOLD:
        _circuit_breaker["open_until"] = datetime.now() + CIRCUIT_BREAKER_TIMEOUT
        logger.warning(
            "AI circuit breaker OPEN — %d consecutive failures, "
            "disabling AI for %s",
            _circuit_breaker["failures"],
            CIRCUIT_BREAKER_TIMEOUT,
        )


def _circuit_is_open() -> bool:
    """Return True if the circuit breaker is currently open (AI disabled)."""
    open_until = _circuit_breaker["open_until"]
    if open_until is None:
        return False
    if datetime.now() >= open_until:
        # Half-open: allow the next request through to probe recovery
        _circuit_breaker["open_until"] = None
        _circuit_breaker["failures"] = 0
        logger.info("AI circuit breaker HALF-OPEN — allowing next request")
        return False
    return True


class AIProvider(ABC):
    """Abstract base class for AI providers"""

    @abstractmethod
    def get_recommendations(self, metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Generate migration recommendations based on cluster metrics"""
        pass

    @abstractmethod
    def enhance_recommendations(self, recommendations: List[Dict], cluster_metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Enhance algorithm-generated recommendations with AI insights"""
        pass

    def _summarize_metrics(self, metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Summarize metrics to reduce token count for AI analysis"""
        nodes = metrics.get("nodes", {})
        guests = metrics.get("guests", {})

        # Summarize node data - keep only essential fields
        summarized_nodes = {}
        for node_name, node_data in nodes.items():
            summarized_nodes[node_name] = {
                "cpu_percent": node_data.get("cpu_percent", 0),
                "memory_percent": node_data.get("mem_percent", node_data.get("memory_percent", 0)),
                "status": node_data.get("status", "unknown"),
                "total_memory_gb": node_data.get("total_mem_gb", round(node_data.get("total_memory", 0) / (1024**3), 1)),
                "total_cpu_cores": node_data.get("cpu_cores", node_data.get("total_cpu", 0))
            }

        # Summarize guest data - keep only running VMs/CTs with essential fields
        summarized_guests = {}
        for vmid, guest_data in guests.items():
            # Skip stopped/template guests to save tokens
            if guest_data.get("status") not in ["running", "paused"]:
                continue

            summarized_guests[vmid] = {
                "name": guest_data.get("name", f"vm-{vmid}"),
                "node": guest_data.get("node", "unknown"),
                "type": guest_data.get("type", "qemu"),
                "status": guest_data.get("status", "unknown"),
                "cpu_percent": guest_data.get("cpu_percent", 0),
                "memory_percent": guest_data.get("memory_percent", 0),
                "memory_gb": round(guest_data.get("memory", 0) / (1024**3), 1),
                "tags": guest_data.get("tags", {})
            }

        return {
            "nodes": summarized_nodes,
            "guests": summarized_guests,
            "summary": metrics.get("summary", {}),
            "period_description": metrics.get("period_description", "last 24 hours")
        }

    def _build_prompt(self, metrics: Dict[str, Any]) -> str:
        """Build analysis prompt from metrics - shared by all providers"""
        # Summarize metrics first to reduce token count
        summarized = self._summarize_metrics(metrics)

        # Extract valid node names and guest info for the prompt
        nodes = summarized.get("nodes", {})
        guests = summarized.get("guests", {})
        valid_nodes = list(nodes.keys())

        # Identify guests that should be excluded from recommendations
        ignored_guests = []
        exclude_groups = set()
        for vmid, guest in guests.items():
            tags = guest.get("tags", {})
            if tags.get("has_ignore", False):
                ignored_guests.append(f"{vmid} ({guest.get('name', 'unknown')})")
            for group in tags.get("exclude_groups", []):
                exclude_groups.add(group)

        # Get sample guest for example (not ignored)
        sample_vmid = None
        for vmid, guest in guests.items():
            if not guest.get("tags", {}).get("has_ignore", False):
                sample_vmid = vmid
                sample_guest = guest
                break

        if not sample_vmid:
            sample_vmid = list(guests.keys())[0] if guests else "100"
            sample_guest = guests.get(sample_vmid, {})

        sample_name = sample_guest.get("name", "example-vm")
        sample_node = sample_guest.get("node", valid_nodes[0] if valid_nodes else "node1")
        example_target = valid_nodes[1] if len(valid_nodes) > 1 else valid_nodes[0] if valid_nodes else "node2"

        analysis_period = metrics.get("period_description", "last 24 hours")

        ignore_section = ""
        if ignored_guests:
            ignore_section = f"\n\nIGNORED GUESTS (DO NOT RECOMMEND MIGRATION):\n{', '.join(ignored_guests)}"

        exclude_section = ""
        if exclude_groups:
            exclude_section = f"\n\nEXCLUDE GROUPS: Guests in these groups have affinity rules: {', '.join(exclude_groups)}"

        return f"""Analyze this Proxmox cluster state and provide migration recommendations.

╔════════════════════════════════════════════════════════════════════╗
║ ABSOLUTE FILTERING RULES - MUST BE FOLLOWED WITHOUT EXCEPTION     ║
╠════════════════════════════════════════════════════════════════════╣
║ 1. NEVER recommend guests with tags.has_ignore = true             ║
║ 2. Skip ignored guests completely - do not mention them at all    ║
║ 3. Even if an ignored guest causes imbalance, DO NOT recommend it ║
║ 4. Ignored guests are marked as such for critical operational     ║
║    reasons and MUST NOT be moved under any circumstances          ║
╚════════════════════════════════════════════════════════════════════╝

IMPORTANT: Only use node names that exist in the cluster data provided below.
Valid nodes in this cluster: {', '.join(valid_nodes)}

Analysis Time Frame: {analysis_period}
Focus your analysis on resource trends and patterns over the {analysis_period}.

Cluster Metrics:
{json.dumps(summarized, indent=2)}{ignore_section}{exclude_section}

Please analyze:
1. Current resource utilization (CPU, memory, load)
2. Resource trends and patterns over the {analysis_period}
3. Workload distribution across nodes
4. Anti-affinity compliance (check tags.exclude_groups - guests in same group MUST be on different nodes)
5. Predicted resource constraints based on observed trends

CRITICAL BALANCING RULES - MIGRATIONS MUST REDUCE LOAD:
- ONLY recommend migrations that move FROM high-load TO low-load nodes
- Target nodes MUST have LOWER utilization than source nodes
- DO NOT migrate TO a node with >60% CPU utilization (HARD LIMIT)
- DO NOT migrate TO a node with >70% memory utilization (HARD LIMIT)
- DO NOT migrate FROM low-utilization nodes TO high-utilization nodes
- Target must have BOTH lower CPU AND lower memory than source
- The goal is to REDUCE peak loads and improve balance
- Moving from 20% CPU to 60% CPU is WRONG - do not recommend

ANTI-AFFINITY RULES:
- Guests in the same exclude_group MUST be on DIFFERENT nodes (this is correct behavior)
- ONLY report as "violation" if guests in the same exclude_group are on the SAME node
- DO NOT report compliant configurations as violations

GUEST FILTERING REQUIREMENTS:
- NEVER recommend migration for guests with tags.has_ignore = true
- DO NOT recommend moving guests with exclude_groups tags unless it resolves an affinity violation
- Only recommend migrations that meaningfully improve cluster balance or fix actual violations
- NEVER recommend moving TO an already heavily loaded node (>60% CPU or >70% memory)

Provide recommendations in this JSON format:
{{
  "success": true,
  "analysis": "Brief summary of cluster state",
  "recommendations": [
    {{
      "vmid": {sample_vmid},
      "name": "{sample_name}",
      "source_node": "{sample_node}",
      "target_node": "{example_target}",
      "type": "VM",
      "priority": "high|medium|low",
      "reasoning": "Why this migration is recommended",
      "risk_score": 0.1,
      "estimated_impact": "Expected improvement"
    }}
  ],
  "predicted_issues": [
    {{
      "node": "{valid_nodes[0] if valid_nodes else 'node1'}",
      "metric": "cpu",
      "prediction": "Will exceed 80% in next 2 hours",
      "confidence": 0.85
    }}
  ]
}}

CRITICAL REMINDERS BEFORE GENERATING RESPONSE:
1. Filter OUT any guest where tags.has_ignore = true - do not include in recommendations array
2. Use actual VM/CT names from the guests data, not placeholders like "VM-name"
3. Use only the node names listed above: {', '.join(valid_nodes)}
4. Double-check: Is tags.has_ignore = true? If YES, skip this guest entirely
5. Ignored guests CANNOT be recommended even if they cause imbalance

VALIDATION CHECKLIST - Review each recommendation before including it:
For each migration you want to recommend, verify:
□ Is target_node CPU% < source_node CPU%? (If NO, reject - do not include)
□ Is target_node Memory% < source_node Memory%? (If NO, reject - do not include)
□ Is target_node CPU% < 60%? (If NO, reject - do not include)
□ Is target_node Memory% < 70%? (If NO, reject - do not include)
□ Does tags.has_ignore = true? (If YES, reject - do not include)

If ANY checkbox fails, DO NOT include that migration in your recommendations array.
Do not include rejected migrations with priority "skipped" - omit them completely.

Return valid JSON only."""

    @staticmethod
    def _extract_json_from_response(text):
        """Extract JSON from AI response, handling markdown code fences."""
        text = text.strip()
        json_match = re.search(r'```(?:json)?\s*([\s\S]*?)```', text)
        if json_match:
            text = json_match.group(1).strip()
        return text

    @staticmethod
    def _build_nodes_summary(cluster_metrics):
        """Build a summary of node metrics for enhancement prompts."""
        nodes_summary = {}
        for node_name, node in cluster_metrics.get("nodes", {}).items():
            metrics = node.get("metrics", {})
            nodes_summary[node_name] = {
                "avg_cpu_week": metrics.get("avg_cpu_week", metrics.get("avg_cpu", 0)),
                "max_cpu_week": metrics.get("max_cpu_week", metrics.get("max_cpu", 0)),
                "avg_mem_week": metrics.get("avg_mem_week", metrics.get("avg_mem", 0)),
                "cpu_trend": metrics.get("cpu_trend", "unknown"),
                "mem_trend": metrics.get("mem_trend", "unknown")
            }
        return nodes_summary

    def _build_enhancement_prompt(self, recommendations, cluster_metrics):
        """Build the enhancement prompt - shared by all providers."""
        nodes_summary = self._build_nodes_summary(cluster_metrics)

        return f"""Review these algorithm-generated migration recommendations and provide brief insights for each.

CLUSTER NODE STATUS (7-day averages):
{json.dumps(nodes_summary, indent=2)}

ALGORITHM RECOMMENDATIONS:
{json.dumps(recommendations[:5], indent=2)}

For each recommendation, provide a 1-2 sentence insight explaining:
- Why this target node is suitable (or potential concerns)
- Any historical patterns that support or question this choice
- Brief risk assessment based on 7-day trends

Return JSON format:
{{
  "success": true,
  "insights": [
    {{
      "vmid": 999,
      "insight": "orion is a good choice because...",
      "confidence_adjustment": 0  // -10 to +10 to adjust algorithm confidence
    }}
  ]
}}"""


class OpenAIProvider(AIProvider):
    """OpenAI GPT provider"""

    def __init__(self, api_key: str, model: str = "gpt-4o", base_url: str = "https://api.openai.com/v1"):
        self.api_key = api_key
        self.model = model
        self.base_url = base_url.rstrip('/')

    def get_recommendations(self, metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Generate recommendations using OpenAI API"""

        prompt = self._build_prompt(metrics)

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json"
        }

        payload = {
            "model": self.model,
            "messages": [
                {
                    "role": "system",
                    "content": "You are an expert Proxmox cluster administrator analyzing resource utilization and providing migration recommendations."
                },
                {
                    "role": "user",
                    "content": prompt
                }
            ],
            "temperature": 0.3,
            "response_format": {"type": "json_object"}
        }

        try:
            response = requests.post(
                f"{self.base_url}/chat/completions",
                headers=headers,
                json=payload,
                timeout=30
            )
            response.raise_for_status()

            result = response.json()
            content = result['choices'][0]['message']['content']
            parsed = json.loads(content)
            _record_ai_success()
            return parsed

        except Exception as e:
            _record_ai_failure()
            return {
                "success": False,
                "error": str(e),
                "recommendations": []
            }

    def enhance_recommendations(self, recommendations: List[Dict], cluster_metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Enhance algorithm-generated recommendations with AI insights"""
        if not recommendations:
            return {"success": True, "enhanced_recommendations": []}

        prompt = self._build_enhancement_prompt(recommendations, cluster_metrics)

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json"
        }

        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": "You are a Proxmox cluster expert providing brief, actionable insights."},
                {"role": "user", "content": prompt}
            ],
            "temperature": 0.3,
            "response_format": {"type": "json_object"}
        }

        try:
            response = requests.post(
                f"{self.base_url}/chat/completions",
                headers=headers,
                json=payload,
                timeout=15  # Shorter timeout for enhancement
            )
            response.raise_for_status()
            result = response.json()
            content = result['choices'][0]['message']['content']
            parsed = json.loads(content)
            _record_ai_success()
            return parsed
        except Exception as e:
            _record_ai_failure()
            # Fail gracefully - return recommendations without enhancement
            return {"success": False, "error": str(e), "insights": []}


ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-5-6"
# What the settings offer, checked against Anthropic's model list on 2026-12-21.
ANTHROPIC_MODELS = [
    "claude-sonnet-5-6",
    "claude-opus-5-6",
    "claude-fable-5-2",
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
]
# Claude 3.x, Sonnet 4 / 4.5 and Opus 4 / 4.1 are retired: the API answers 404 for them.
_ANTHROPIC_RETIRED = re.compile(r"claude-(?:3-|(?:sonnet|opus)-4-(?:0|2025\d{4})|sonnet-4-5|opus-4-1)")
# Claude 5 and later think before answering and take an effort level; Haiku 4.5 rejects one.
_ANTHROPIC_THINKS = re.compile(r"claude-[a-z]+-(?:[5-9]|\d\d)(?:-|$)")
_ANTHROPIC_THINKING_ROOM = 4096


class AnthropicProvider(AIProvider):
    """Anthropic Claude provider"""

    def __init__(self, api_key: str, model: str = ANTHROPIC_DEFAULT_MODEL, base_url: str = "https://api.anthropic.com/v1"):
        self.api_key = api_key
        if _ANTHROPIC_RETIRED.match(model or ""):
            logger.warning("Claude model %s is retired; using %s", model, ANTHROPIC_DEFAULT_MODEL)
            model = ANTHROPIC_DEFAULT_MODEL
        self.model = model or ANTHROPIC_DEFAULT_MODEL
        self.base_url = base_url.rstrip('/')

    def _payload(self, prompt: str, max_tokens: int) -> Dict[str, Any]:
        """Request body. No temperature: Claude 4.7 and later reject it."""
        payload = {
            "model": self.model,
            "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": prompt}],
        }
        if _ANTHROPIC_THINKS.match(self.model):
            # Thinking counts against max_tokens: keep it short and leave room for the answer.
            payload["output_config"] = {"effort": "low"}
            payload["max_tokens"] = max_tokens + _ANTHROPIC_THINKING_ROOM
        return payload

    @staticmethod
    def _answer(result: Dict[str, Any]) -> str:
        """The reply's text. Thinking blocks can come before it; a refusal has none."""
        text = "".join(b.get("text", "") for b in result.get("content") or [] if b.get("type") == "text")
        if result.get("stop_reason") == "refusal":
            raise ValueError("Claude declined the request")
        if not text:
            raise ValueError(f"Claude returned no text (stop reason: {result.get('stop_reason')})")
        return text

    def get_recommendations(self, metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Generate recommendations using Anthropic API"""

        prompt = self._build_prompt(metrics)

        headers = {
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json"
        }

        payload = self._payload(prompt, 4096)

        try:
            response = requests.post(
                f"{self.base_url}/messages",
                headers=headers,
                json=payload,
                timeout=30
            )
            response.raise_for_status()

            result = response.json()
            content = self._answer(result)

            # Extract JSON from response (Claude might wrap it in markdown)
            content = self._extract_json_from_response(content)

            # Try to parse JSON, with fallback for common issues
            try:
                parsed = json.loads(content)
                _record_ai_success()
                return parsed
            except json.JSONDecodeError as je:
                # Try to fix common JSON issues
                # Remove trailing commas before } or ]
                fixed_content = re.sub(r',(\s*[}\]])', r'\1', content)
                try:
                    parsed = json.loads(fixed_content)
                    _record_ai_success()
                    return parsed
                except (ValueError, TypeError):
                    # JSON parse failure after successful HTTP — count as failure
                    _record_ai_failure()
                    # If still failing, return error with original content snippet
                    return {
                        "success": False,
                        "error": f"Invalid JSON from AI: {str(je)}. Content preview: {content[:500]}",
                        "recommendations": []
                    }

        except requests.exceptions.HTTPError as e:
            _record_ai_failure()
            # Get detailed error from Anthropic API
            error_detail = str(e)
            try:
                error_json = e.response.json()
                error_detail = f"{e.response.status_code} {error_json.get('error', {}).get('type', 'Unknown')}: {error_json.get('error', {}).get('message', str(e))}"
            except (ValueError, KeyError):
                pass
            return {
                "success": False,
                "error": error_detail,
                "recommendations": []
            }
        except Exception as e:
            _record_ai_failure()
            return {
                "success": False,
                "error": str(e),
                "recommendations": []
            }

    def enhance_recommendations(self, recommendations: List[Dict], cluster_metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Enhance algorithm-generated recommendations with AI insights"""
        if not recommendations:
            return {"success": True, "insights": []}

        prompt = self._build_enhancement_prompt(recommendations, cluster_metrics)

        headers = {
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json"
        }

        payload = self._payload(prompt, 2000)

        try:
            response = requests.post(
                f"{self.base_url}/messages",
                headers=headers,
                json=payload,
                timeout=15
            )
            response.raise_for_status()
            result = response.json()
            content = self._answer(result)

            content = self._extract_json_from_response(content)

            parsed = json.loads(content)
            _record_ai_success()
            return parsed
        except Exception as e:
            _record_ai_failure()
            return {"success": False, "error": str(e), "insights": []}


class LocalLLMProvider(AIProvider):
    """Local LLM provider (Ollama)"""

    def __init__(self, base_url: str = "http://localhost:11434", model: str = "llama3.1:8b"):
        self.base_url = base_url.rstrip('/')
        self.model = model

    def get_recommendations(self, metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Generate recommendations using local LLM (Ollama)"""

        prompt = self._build_prompt(metrics)

        payload = {
            "model": self.model,
            "prompt": prompt,
            "stream": False,
            "format": "json"
        }

        try:
            response = requests.post(
                f"{self.base_url}/api/generate",
                json=payload,
                timeout=60
            )
            response.raise_for_status()

            result = response.json()
            content = result.get('response', '{}')
            parsed = json.loads(content)
            _record_ai_success()
            return parsed

        except Exception as e:
            _record_ai_failure()
            return {
                "success": False,
                "error": str(e),
                "recommendations": []
            }

    def enhance_recommendations(self, recommendations: List[Dict], cluster_metrics: Dict[str, Any]) -> Dict[str, Any]:
        """Enhance algorithm-generated recommendations with AI insights"""
        if not recommendations:
            return {"success": True, "insights": []}

        nodes_summary = self._build_nodes_summary(cluster_metrics)

        prompt = f"""Review these migration recommendations and provide brief insights.

NODES (7-day averages):
{json.dumps(nodes_summary, indent=2)}

RECOMMENDATIONS:
{json.dumps(recommendations[:5], indent=2)}

For each, explain why the target is suitable and any concerns. Return JSON:
{{"success": true, "insights": [{{"vmid": 999, "insight": "...", "confidence_adjustment": 0}}]}}"""

        payload = {
            "model": self.model,
            "prompt": prompt,
            "stream": False,
            "format": "json"
        }

        try:
            response = requests.post(
                f"{self.base_url}/api/generate",
                json=payload,
                timeout=30
            )
            response.raise_for_status()
            result = response.json()
            content = result.get('response', '{}')
            parsed = json.loads(content)
            _record_ai_success()
            return parsed
        except Exception as e:
            _record_ai_failure()
            return {"success": False, "error": str(e), "insights": []}


class AIProviderFactory:
    """Factory for creating AI provider instances"""

    @staticmethod
    def create_provider(config: Dict[str, Any]) -> Optional[AIProvider]:
        """Create AI provider based on configuration"""

        provider_type = config.get('ai_provider', 'none').lower()

        if provider_type == 'none' or not config.get('ai_recommendations_enabled', False):
            return None

        ai_config = config.get('ai_config', {})

        if provider_type == 'openai':
            openai_config = ai_config.get('openai', {})
            api_key = openai_config.get('api_key', '')
            if not api_key:
                raise ValueError("OpenAI API key is required")
            return OpenAIProvider(
                api_key=api_key,
                model=openai_config.get('model', 'gpt-4o'),
                base_url=openai_config.get('base_url', 'https://api.openai.com/v1')
            )

        elif provider_type == 'anthropic':
            anthropic_config = ai_config.get('anthropic', {})
            api_key = anthropic_config.get('api_key', '')
            if not api_key:
                raise ValueError("Anthropic API key is required")
            return AnthropicProvider(
                api_key=api_key,
                model=anthropic_config.get('model', ANTHROPIC_DEFAULT_MODEL),
                base_url=anthropic_config.get('base_url', 'https://api.anthropic.com/v1')
            )

        elif provider_type == 'local':
            local_config = ai_config.get('local', {})
            return LocalLLMProvider(
                base_url=local_config.get('base_url', 'http://localhost:11434'),
                model=local_config.get('model', 'llama3.1:8b')
            )

        else:
            raise ValueError(f"Unknown AI provider: {provider_type}")


def get_ai_provider() -> Optional[AIProvider]:
    """
    Get configured AI provider instance.

    Returns None when the circuit breaker is open (AI provider has had
    too many consecutive failures).

    Returns:
        AIProvider instance if configured, None otherwise
    """
    if _circuit_is_open():
        logger.info("AI provider skipped — circuit breaker is open")
        return None

    from proxbalance.config_manager import load_config
    config = load_config()
    return AIProviderFactory.create_provider(config)
