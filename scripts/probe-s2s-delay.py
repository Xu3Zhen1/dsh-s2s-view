"""s2s 投递延迟探针（只读）——按「轮」与按「步」分开统计。

问题：一条 s2s 消息从发出到进入目标日志隔了多久？它等的是「轮结束」还是「步」？

日志里这两条路径可区分：
- **轮边界（queue / followup）**：消息是该轮被取走的**第一批**输入，出现在
  `turn/start` 之后、任何 assistant/tool 事件之前 ⇒ 当它出现时，本轮已发生事件数 = 0。
- **轮中注入（steer / inject）**：消息出现在轮**中间**，前面已有 assistant/tool 事件
  ⇒ 本轮已发生事件数 > 0。

延迟 = 事件自身 `time` − 正文首行 header 的 `at=`（发送时刻）；两者都在日志里，可复算。

日志是多帧 zstd：必须 read_across_frames=True（Node 只解第一帧，会得到假零）。
"""
import datetime
import json
import os
import re
from statistics import median

import zstandard as zstd

WS = r"C:\Users\ZHAN_ZC\.dsh\sessions\--G-dsh-s2s-view--"
AT_RE = re.compile(r"\bat=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)")


def parse_at(text):
    m = AT_RE.search(text)
    if m is None:
        return None
    raw = m.group(1)
    fmt = "%Y-%m-%dT%H:%M:%S.%fZ" if "." in raw else "%Y-%m-%dT%H:%M:%SZ"
    return datetime.datetime.strptime(raw, fmt).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000


boundary = []   # 轮边界投递（queue）
midturn = []    # 轮中注入（steer）
unparsed = 0
scanned = 0
turn_durations = []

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
    events_in_turn = 0
    turn_started = None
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
            events_in_turn = 0
            turn_started = event.get("time")
            continue
        if etype == "turn/end":
            if isinstance(turn_started, (int, float)) and isinstance(event.get("time"), (int, float)):
                if event["time"] >= turn_started:
                    turn_durations.append(event["time"] - turn_started)
            turn_open = False
            turn_started = None
            continue
        if etype == "user/message":
            data = event.get("data") or {}
            if (data.get("source") or {}).get("kind") != "dsh-s2s":
                continue
            content = data.get("content")
            first = ""
            if isinstance(content, list) and content:
                first = (content[0] or {}).get("text") or ""
            sent = parse_at(first.split("\n")[0])
            if sent is None or not isinstance(event.get("time"), (int, float)):
                unparsed += 1
                continue
            delay = event["time"] - sent
            # 判据：出现时本轮是否已有 assistant/tool 事件
            if turn_open and events_in_turn > 0:
                midturn.append(delay)
            else:
                boundary.append(delay)
            continue
        # 任何非 user/message 事件都算「步内已发生的事件」
        if isinstance(etype, str) and (etype.startswith("assistant") or etype.startswith("tool")):
            events_in_turn += 1


def stats(xs, label):
    if not xs:
        print("  %s：无样本" % label)
        return
    xs = sorted(xs)
    n = len(xs)

    def p(q):
        return xs[min(n - 1, int(round(q / 100.0 * (n - 1))))] / 1000.0

    buckets = {"<1s": 0, "1-10s": 0, "10-60s": 0, "1-5min": 0, ">5min": 0}
    for d in xs:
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
    print("  %s：n=%d ｜ 中位 %.2fs ｜ p75 %.2fs ｜ p90 %.2fs ｜ p99 %.2fs ｜ 最大 %.2fs" % (
        label, n, median(xs) / 1000, p(75), p(90), p(99), xs[-1] / 1000))
    print("     分布 %s" % buckets)


print("s2s 投递延迟探针（轮边界 queue vs 轮中 steer）")
print("  扫描会话 = %d ｜ 解析失败 = %d" % (scanned, unparsed))
total = len(boundary) + len(midturn)
print("  样本合计 = %d" % total)
stats(boundary, "轮边界投递（queue：等整轮结束）")
stats(midturn, "轮中注入（steer：等下一个 step）")
if total:
    print("  占比：轮边界 %.1f%% ｜ 轮中 %.1f%%" % (100.0 * len(boundary) / total, 100.0 * len(midturn) / total))
if turn_durations:
    ts = sorted(turn_durations)
    print("  轮时长（n=%d）：中位 %.1fs ｜ p90 %.1fs ｜ 最大 %.1fs" % (
        len(ts), median(ts) / 1000, ts[min(len(ts) - 1, int(0.9 * len(ts)))] / 1000, ts[-1] / 1000))