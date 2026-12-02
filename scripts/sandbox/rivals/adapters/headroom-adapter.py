"""
Ours, not Headroom's: the few lines that drive Headroom's library as a body
transformer for the sandbox. One JSON object a line on stdin, `{id, body}`;
one a line on stdout, `{id, body}` or `{id, error}`.

It calls `headroom.compress()` on the request's messages with the library's
defaults and nothing else, which is what Headroom's own documentation calls
the simplest way to use it. Checked on 0.45.0: the same history compresses to
the same bytes on the next request, so the provider's cached prefix holds.
(`frozen_message_count` is not passed: it is for a caller that keeps the
compressed history itself. Claude Code resends the original each time, and a
frozen prefix would then go out uncompressed and differ from the last request.)

Run by the python of Headroom's own environment, inside the sandbox: no
network, no credential stores. What it did to each request is written to
`stats.jsonl` in its throwaway home, which the runner keeps.
"""
import json
import os
import sys

# Headroom logs to stdout in places; our protocol owns stdout, so its prints go to stderr.
protocol = sys.stdout
sys.stdout = sys.stderr

from headroom import compress  # noqa: E402

DEFAULT_MODEL = "claude-sonnet-4-5-20250929"
stats_file = os.path.join(os.environ.get("HOME", "."), "stats.jsonl")


def answer(reply: dict) -> None:
    protocol.write(json.dumps(reply) + "\n")
    protocol.flush()


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request_id = None
    try:
        request = json.loads(line)
        request_id = request.get("id")
        body = request.get("body") or {}
        messages = body.get("messages") or []
        if not messages:
            answer({"id": request_id, "body": body})
            continue
        result = compress(messages, model=body.get("model") or DEFAULT_MODEL)
        try:
            with open(stats_file, "a") as out:
                out.write(json.dumps({
                    "messages": len(messages),
                    "tokens_before": result.tokens_before, "tokens_after": result.tokens_after,
                    "tokens_saved": result.tokens_saved, "transforms": list(result.transforms_applied),
                }) + "\n")
        except OSError:
            pass
        answer({"id": request_id, "body": {"messages": result.messages}})
    except Exception as error:  # the proxy fails the request; it never sends the original instead
        answer({"id": request_id, "error": f"{type(error).__name__}: {error}"})
