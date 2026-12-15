"""C4 feasibility probe (READ-ONLY, Python).

Can an assistant answer be uniquely attributed to one inbound s2s request?
The logs are **concatenated zstd frames** (one per write), and Node's zstd
decoder stops at the first frame, so this uses python-zstandard's stream reader
with `read_across_frames=True` — the only way to see the whole session.

Measured per turn:
  - inbound s2s messages   (user/message with data.source.kind == 'dsh-s2s')
  - assistant messages     (assistant/message)

A turn with exactly one inbound AND exactly one assistant message is the only
shape where attribution is even conceivable; everything else needs a guess.
"""
import json
import os
from collections import Counter

import zstandard as zstd

WS = r"C:\Users\ZHAN_ZC\.dsh\sessions\--G-dsh-s2s-view--"

totals = Counter()
by_inbound = Counter()
by_assistant = Counter()
multi_samples = []
one_in_one_out = 0
sessions = [d for d in os.listdir(WS) if d.startswith("session-")]
scanned = 0

for name in sessions:
    path = os.path.join(WS, name, "session.v4.jsonl.zstd")
    if not os.path.exists(path):
        continue
    scanned += 1
    turn_seq = None
    inbound_this = 0
    assistant_this = 0
    inbound_in_session = 0
    turns = []
    try:
        with open(path, "rb") as fh:
            reader = zstd.ZstdDecompressor().stream_reader(fh, read_across_frames=True)
            text = reader.read().decode("utf-8", "replace")
    except Exception as exc:  # a damaged log must not abort the scan
        print("  [unreadable] %s: %s" % (name[:20], exc))
        continue
    for line in text.split("\n"):
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception:
            continue
        etype = event.get("type")
        if etype == "turn/start":
            turn_seq = event.get("seq")
            inbound_this = 0
            assistant_this = 0
        elif etype == "turn/end":
            if turn_seq is not None:
                turns.append((turn_seq, inbound_this, assistant_this))
            turn_seq = None
        elif etype == "user/message":
            source = (event.get("data") or {}).get("source") or {}
            if source.get("kind") != "dsh-s2s":
                continue
            totals["inbound"] += 1
            inbound_in_session += 1
            if turn_seq is None:
                totals["inbound_outside_turn"] += 1
            else:
                inbound_this += 1
        elif etype == "assistant/message":
            if turn_seq is not None:
                assistant_this += 1
    if inbound_in_session:
        totals["sessions_with_inbound"] += 1
    for seq, inbound, assistant in turns:
        totals["turns"] += 1
        if inbound == 0:
            continue
        totals["inbound_turns"] += 1
        by_inbound[inbound] += 1
        by_assistant[assistant] += 1
        if inbound > 1:
            totals["multi_inbound_turns"] += 1
            if len(multi_samples) < 8:
                multi_samples.append((name[:20], seq, inbound, assistant))
        if assistant == 0:
            totals["zero_assistant_inbound_turns"] += 1
        if inbound == 1 and assistant == 1:
            one_in_one_out += 1

print("C4 唯一归属探针（只读，工作区 --G-dsh-s2s-view--）")
print("  扫描会话（有 v4 日志）      = %d / %d" % (scanned, len(sessions)))
print("  收到过 s2s 消息的会话        = %d" % totals["sessions_with_inbound"])
print("  s2s 入站消息总数            = %d" % totals["inbound"])
print("    落在任何 turn 之外        = %d" % totals["inbound_outside_turn"])
print("  日志内 turn 总数            = %d" % totals["turns"])
print("  含入站消息的 turn            = %d" % totals["inbound_turns"])
print("  ── 每个 turn 的入站条数分布  = %s" % dict(sorted(by_inbound.items())))
print("  ── 这些 turn 的 assistant 条数分布 = %s" % dict(sorted(by_assistant.items())))
print("  一个 turn 含 ≥2 条入站      = %d" % totals["multi_inbound_turns"])
print("  入站 turn 却 0 条 assistant = %d" % totals["zero_assistant_inbound_turns"])
pct = "n/a" if totals["inbound_turns"] == 0 else "%.1f%%" % (100.0 * one_in_one_out / totals["inbound_turns"])
print("  ★ 1 入站 + 1 assistant（唯一归属候选） = %d / %d = %s" % (one_in_one_out, totals["inbound_turns"], pct))
for row in multi_samples:
    print("    多入站样本: %s turn#%s 入站=%d assistant=%d" % row)