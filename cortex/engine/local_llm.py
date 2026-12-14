"""Local Ollama client for zero-cost tiny-model inference.

Strict policy:
  - Local / private Ollama endpoints only (default ``http://127.0.0.1:11434``).
  - ZERO paid cloud API calls, ZERO silent fallback to cloud models.
  - Handles Qwen3 / Qwen3.5 ``think: false`` and strips ``<think>...</think>``
    blocks cleanly so small-model responses stay fast and crisp.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Protocol

DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434"
DEFAULT_LOCAL_MODEL = "qwen3:1.7b"

_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>\s*", re.DOTALL | re.IGNORECASE)
_UNCLOSED_THINK_RE = re.compile(r"<think>.*$", re.DOTALL | re.IGNORECASE)
_EMBED_MODEL_RE = re.compile(r"(?:embed|bge-|e5-|minilm|rerank)", re.IGNORECASE)


def _validate_local_ollama_url(base_url: str) -> str:
    """Ensure the Ollama base URL points to a local or private/Tailscale host."""
    parsed = urllib.parse.urlparse(base_url.strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Unsupported Ollama URL scheme: {parsed.scheme!r}")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("Ollama URL must include a host")
    if host in ("localhost", "127.0.0.1", "::1"):
        return base_url.rstrip("/")
    try:
        ip = ipaddress.ip_address(host)
        # Allow loopback, RFC1918 private LAN, and Tailscale CGNAT (100.64.0.0/10)
        tailscale_net = ipaddress.ip_network("100.64.0.0/10")
        if ip.is_loopback or ip.is_private or (ip.version == 4 and ip in tailscale_net):
            return base_url.rstrip("/")
    except ValueError:
        pass
    raise ValueError(
        f"Refusing non-local Ollama host {host!r}; Cortex enforces $0 local inference only."
    )


def strip_thinking(text: str) -> tuple[str, str]:
    """Strip ``<think>...</think>`` blocks and return ``(clean_text, thinking_text)``."""
    if not text:
        return "", ""
    thoughts: list[str] = []

    def _collect(match: re.Match[str]) -> str:
        inner = re.sub(r"</?think>", "", match.group(0), flags=re.IGNORECASE).strip()
        if inner:
            thoughts.append(inner)
        return ""

    cleaned = _THINK_BLOCK_RE.sub(_collect, text)
    if "<think>" in cleaned.lower():
        cleaned = _UNCLOSED_THINK_RE.sub(_collect, cleaned)
    return cleaned.strip(), "\n".join(thoughts).strip()


@dataclass
class LLMResponse:
    """Normalized response from a local tiny-model inference call."""

    text: str
    model: str
    latency_ms: int
    tokens_in: int = 0
    tokens_out: int = 0
    raw_thinking: str = ""
    ok: bool = True
    error: str | None = None


class LLMClient(Protocol):
    """Protocol for injectable LLM clients (real Ollama or unit-test mock)."""

    def is_available(self) -> bool: ...

    def list_models(self) -> list[str]: ...

    def generate(
        self,
        prompt: str,
        *,
        model: str = DEFAULT_LOCAL_MODEL,
        system: str = "",
        temperature: float = 0.2,
        max_tokens: int = 512,
        json_mode: bool = False,
    ) -> LLMResponse: ...


class LocalOllamaClient:
    """Zero-dependency HTTP client for local Ollama inference."""

    def __init__(
        self,
        base_url: str | None = None,
        timeout_s: float = 90.0,
        default_model: str | None = None,
    ) -> None:
        raw_url = base_url or os.environ.get("OLLAMA_HOST") or DEFAULT_OLLAMA_HOST
        if not raw_url.startswith(("http://", "https://")):
            raw_url = f"http://{raw_url}"
        self.base_url = _validate_local_ollama_url(raw_url)
        self.timeout_s = timeout_s
        self.default_model = (
            default_model or os.environ.get("CORTEX_DEFAULT_MODEL") or DEFAULT_LOCAL_MODEL
        )

    def _http_json(
        self,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        data = None
        headers = {"Accept": "application/json"}
        method = "GET"
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
            method = "POST"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=timeout_s or self.timeout_s) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return json.loads(body) if body else {}

    def is_available(self) -> bool:
        try:
            self._http_json("/api/tags", timeout_s=2.0)
            return True
        except Exception:
            return False

    def list_models(self, include_embeddings: bool = False) -> list[str]:
        try:
            data = self._http_json("/api/tags", timeout_s=3.0)
        except Exception:
            return []
        models: list[str] = []
        for entry in data.get("models", []):
            name = str(entry.get("name") or "").strip()
            if not name:
                continue
            if not include_embeddings and _EMBED_MODEL_RE.search(name):
                continue
            models.append(name)
        return models

    def pick_default_model(self) -> str:
        available = self.list_models()
        if not available:
            return self.default_model
        for preferred in (
            self.default_model,
            "qwen3:1.7b",
            "qwen3:0.6b",
            "qwen3.5:2b",
            "qwen3.5:0.8b",
        ):
            if preferred in available:
                return preferred
        return available[0]

    def generate(
        self,
        prompt: str,
        *,
        model: str = DEFAULT_LOCAL_MODEL,
        system: str = "",
        temperature: float = 0.2,
        max_tokens: int = 512,
        json_mode: bool = False,
    ) -> LLMResponse:
        t0 = time.perf_counter()
        messages: list[dict[str, str]] = []
        if system.strip():
            messages.append({"role": "system", "content": system.strip()})
        messages.append({"role": "user", "content": prompt})

        payload: dict[str, Any] = {
            "model": model or self.default_model,
            "messages": messages,
            "stream": False,
            "think": False,
            "options": {
                "temperature": temperature,
                "num_predict": max_tokens,
            },
        }
        if json_mode:
            payload["format"] = "json"

        try:
            data = self._http_json("/api/chat", payload=payload)
        except urllib.error.HTTPError as exc:
            # Older Ollama builds or non-thinking models may reject the ``think`` field.
            if exc.code == 400 and "think" in payload:
                payload.pop("think", None)
                try:
                    data = self._http_json("/api/chat", payload=payload)
                except Exception as retry_exc:
                    latency_ms = int((time.perf_counter() - t0) * 1000)
                    return LLMResponse(
                        text="",
                        model=model,
                        latency_ms=latency_ms,
                        ok=False,
                        error=f"Ollama HTTP error: {retry_exc}",
                    )
            else:
                latency_ms = int((time.perf_counter() - t0) * 1000)
                return LLMResponse(
                    text="",
                    model=model,
                    latency_ms=latency_ms,
                    ok=False,
                    error=f"Ollama HTTP error {exc.code}: {exc.reason}",
                )
        except Exception as exc:
            latency_ms = int((time.perf_counter() - t0) * 1000)
            return LLMResponse(
                text="",
                model=model,
                latency_ms=latency_ms,
                ok=False,
                error=f"Ollama unavailable: {exc}",
            )

        latency_ms = int((time.perf_counter() - t0) * 1000)
        msg = data.get("message") or {}
        raw_content = str(msg.get("content") or "")
        raw_thinking = str(msg.get("thinking") or "")
        cleaned, extracted_think = strip_thinking(raw_content)
        combined_think = "\n".join(p for p in (raw_thinking, extracted_think) if p).strip()

        return LLMResponse(
            text=cleaned,
            model=str(data.get("model") or model),
            latency_ms=latency_ms,
            tokens_in=int(data.get("prompt_eval_count") or 0),
            tokens_out=int(data.get("eval_count") or 0),
            raw_thinking=combined_think,
            ok=True,
            error=None,
        )
