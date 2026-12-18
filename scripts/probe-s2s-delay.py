"""s2s 投递延迟探针（只读）。

回答一个问题：一条 s2s 消息从**发出**到**进入目标会话日志**隔了多久，以及这段
等待由什么决定。

数据来源：会话 v4 日志里 `user/message`（`data.source.kind == 'dsh-s2s'`）事件。
- 发送时刻 = 该事件正文首行的 header 里 `at=<ISO>`
- 落地时刻 = 事件自身的 `time`
⇒ `time - at` 就是「排队 + 等轮结束」那段延迟的真实读数（进程外可复算）。

同时统计：该消息落在 turn 内部（有 turn/start 但无 turn/end）还是 turn 之外，
用来区分「被 steer 在轮中注入」与「等轮边界 queue 投递」。

日志是多帧 zstd：必须 read_across_frames=True（Node 只解第一帧，会得到假零）。
"""
import json
import os
import re
from statistics import median

import zstandard as zstd

WS = r"C:\Users\ZHAN_ZC\.dsh\sessions\--G-dsh-s2s-view--"
AT_RE = re.compile(r"\bat=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)")
MSGID_RE = re.compile(r"\bmsgId=(\S+)")

delays = []
inside_turn = 0
outside_turn = 0
per_session = {}
unparsed = 0
scanned = 0

for name in os.listdir(WS):
    if not name.startswith("session-"):
        continue
    path = os.path.join(WS, name, "session.v4.jsonl.zstd")
    if not os.path.exists(path):
        continue
    try:
        with open(path, "rb") as fh:
            text = zstd.ZstdDecompressor().stream_reader(fh, read_across_frames=True).read().decode("utf-8", "replace")
    except Exception:
        continue
    scanned += 1
    turn_open = False
    local = []
    for line in text.split("\n"):
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception:
            continue
        etype = event.get("type")
        if etype == "turn/start":
            turn_open = True
            continue
        if etype == "turn/end":
            turn_open = False
            continue
        if etype != "user/message":
            continue
        data = event.get("data") or {}
        if (data.get("source") or {}).get("kind") != "dsh-s2s":
            continue
        content = data.get("content")
        first = ""
        if isinstance(content, list) and content:
            first = (content[0] or {}).get("text") or ""
        first_line = first.split("\n")[0]
        at_match = AT_RE.search(first_line)
        if at_match is None or not isinstance(event.get("time"), (int, float)):
            unparsed += 1
            continue
        import datetime
        sent = datetime.datetime.strptime(at_match.group(1), "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=datetime.timezone.utc) if "." in at_match.group(1) else datetime.datetime.strptime(at_match.group(1), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
        sent_ms = sent.timestamp() * 1000
        delay = event["time"] - sent_ms
        delays.append(delay)
        local.append(delay)
        if turn_open:
            inside_turn += 1
        else:
            outside_turn += 1
    if local:
        per_session[name[:20]] = (len(local), round(median(local) / 1000, 2), round(max(local) / 1000, 2))

delays.sort()
n = len(delays)

# 轮时长分布：队列的等待上限≈目标当前轮还剩多久，所以这里要给出「一轮能跑多久」。
turn_durations = []
import datetime as _dt
for name in os.listdir(WS):
    if not name.startswith("session-"):
        continue
    path = os.path.join(WS, name, "session.v4.jsonl.zstd")
    if not os.path.exists(path):
        continue
    try:
        with open(path, "rb") as fh:
            text = zstd.ZstdDecompressor().stream_reader(fh, read_across_frames=True).read().decode("utf-8", "replace")
    except Exception:
        continue
    started = None
    for line in text.split("\n"):
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception:
            continue
        if event.get("type") == "turn/start":
            started = event.get("time")
        elif event.get("type") == "turn/end" and isinstance(started, (int, float)) and isinstance(event.get("time"), (int, float)):
            if event["time"] >= started:
                turn_durations.append(event["time"] - started)
            started = None
turn_durations.sort()
tn = len(turn_durations)


def t_pct(p):
    if tn == 0:
        return float("nan")
    return turn_durations[min(tn - 1, int(round((p / 100.0) * (tn - 1))))] / 1000.0


def pct(p):
    if n == 0:
        return float("nan")
    idx = min(n - 1, int(round((p / 100.0) * (n - 1))))
    return delays[idx] / 1000.0


buckets = {"<1s": 0, "1-10s": 0, "10-60s": 0, "1-5min": 0, ">5min": 0}
for d in delays:
    s = d / 1000.0
    if s < 1:
        buckets["<1s"] += 1
    elif s < 10:
        buckets["1-10s"] += 1
    elif s < 60:
        buckets["10-60s"] += 1
    elif s < 300:
        buckets["1-5min"] += 1
    else:
        buckets[">5min"] += 1

print("s2s 投递延迟探针（发出 → 进入目标日志）")
print("  扫描会话 = %d ｜ s2s 入站消息 = %d ｜ header 解析失败 = %d" % (scanned, n, unparsed))
if n:
    print("  中位 = %.2fs ｜ p75 = %.2fs ｜ p90 = %.2fs ｜ p99 = %.2fs ｜ 最大 = %.2fs" % (median(delays) / 1000, pct(75), pct(90), pct(99), delays[-1] / 1000))
    print("  分布 = %s" % buckets)
    print("  落在 turn 内部（轮中注入/steer 类）= %d ｜ 落在 turn 之外（轮边界/queue 类）= %d" % (inside_turn, outside_turn))
    worst = sorted(per_session.items(), key=lambda kv: -kv[1][2])[:5]
    print("  延迟最大的会话（条数 / 中位s / 最大s）：")
    for k, v in worst:
        print("    %s  %s" % (k, v))
if tn:
    print("  轮时长（turn/start→turn/end，n=%d）：中位 %.1fs ｜ p75 %.1fs ｜ p90 %.1fs ｜ p99 %.1fs ｜ 最大 %.1fs" % (tn, median(turn_durations) / 1000, t_pct(75), t_pct(90), t_pct(99), turn_durations[-1] / 1000))