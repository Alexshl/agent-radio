#!/bin/sh
# agent-radio guard: if someone is listening to the radio and this turn has not sent anything on air yet,
# make the session send a short spoken summary before it asks the user a question or ends its turn.
#   agent-radio-hook.sh stop      -> Stop hook        (blocks the stop once)
#   agent-radio-hook.sh question  -> PreToolUse hook on AskUserQuestion (denies the question once)
# It also hands the user's voice replies (agent-radio inbox) to the session:
#   question: waits up to 110 s for a reply (only with "voice wait: yes" in the status) and denies the question with it; post (PostToolUse) / prompt (UserPromptSubmit): additional context;
#   stop: blocks the stop with the reply.
# Fast and silent when the radio is offline, nobody listens, or agent-radio is not installed.
MODE="${1:-stop}"
INPUT="$(cat)"
command -v agent-radio >/dev/null 2>&1 || exit 0
command -v python3 >/dev/null 2>&1 || exit 0

# no `timeout` command here (macOS has none): the time limit is the CLI's own, AGENT_RADIO_TIMEOUT (seconds, curl -m).
# A hanging server costs about 2 s for the status and about 2 s for a quick inbox look; any failure ends quietly.
STATUS=""

# the summary guard (stop / question only): prints a hook JSON when the session must send a spoken summary first
summary_guard() {
  printf '%s\n' "$STATUS" | grep -q '^listening: yes' || return 0
  LANG_CODE="$(printf '%s\n' "$STATUS" | sed -n 's/^language: //p' | head -1)"
  AR_MODE="$MODE" AR_LANG="${LANG_CODE:-uk}" AR_INPUT="$INPUT" python3 -I - <<'EOF'
import json, os, re, sys

RADIO_CALL = re.compile(r"(^|[;&|(]\s*|\n\s*)(\w+=(\"[^\"]*\"|'[^']*'|\S+)\s+)*agent-radio\s+(say|play)\b")

mode = os.environ["AR_MODE"]
lang = os.environ["AR_LANG"]
try:
    data = json.loads(os.environ.get("AR_INPUT") or "{}")
except Exception:
    sys.exit(0)

# never loop: the Stop hook already pushed once in this stop sequence
if mode == "stop" and data.get("stop_hook_active"):
    sys.exit(0)

path = data.get("transcript_path")
if not path or not os.path.exists(path):
    sys.exit(0)

def entries():
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                yield json.loads(line)
            except Exception:
                continue

from datetime import datetime

def ts_of(e):
    try:
        return datetime.fromisoformat(str(e.get("timestamp")).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None

GUARD_MARK = "agent-radio: "
ask_ids = set()
events = []  # chronological: ("user_text", ts) | ("ask_answer", ts) | ("radio", ts) | ("guard", ts)
for e in entries():
    # skip subagents and injected meta messages (hook feedback, skill bodies, reminders)
    if e.get("isSidechain") or e.get("isMeta"):
        continue
    msg = e.get("message") or {}
    content = msg.get("content")
    if e.get("type") == "assistant" and isinstance(content, list):
        for c in content:
            if c.get("type") != "tool_use":
                continue
            if c.get("name") == "AskUserQuestion":
                ask_ids.add(c.get("id"))
            cmd = str((c.get("input") or {}).get("command", ""))
            # a real invocation: at the start of the command or after ; & | ( — not a mention inside quotes
            if c.get("name") == "Bash" and RADIO_CALL.search(cmd):
                events.append(("radio", ts_of(e)))
    elif e.get("type") == "user":
        if isinstance(content, str):
            if not content.startswith("<"):
                events.append(("user_text", ts_of(e)))
        elif isinstance(content, list):
            for c in content:
                if c.get("type") == "tool_result" and c.get("tool_use_id") in ask_ids:
                    body = c.get("content")
                    body = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
                    # this guard's own refusal is not an answer of the user
                    events.append(("guard" if GUARD_MARK in body and "agent-radio say" in body else "ask_answer", ts_of(e)))
                elif c.get("type") == "text" and not str(c.get("text", "")).startswith("<"):
                    events.append(("user_text", ts_of(e)))

# anything sent on air since the user last spoke (or last answered a question)?
window_start = None
for ev, ts in reversed(events):
    if ev == "radio":
        sys.exit(0)
    # the guard already refused once in this window: never twice (a summary the transcript does not show yet must not loop the session)
    if ev == "guard":
        sys.exit(0)
    # a question answered inside the turn starts a new window for the next question,
    # but not for the end of the turn: one summary per user message is enough there
    if ev == "user_text" or (ev == "ask_answer" and mode == "question"):
        window_start = ts
        break

# the CLI marks the session after every summary (agent-radio say/play): a mark newer than the window counts as said,
# even when the transcript is written late
sid = str(data.get("session_id") or "")
if re.fullmatch(r"[A-Za-z0-9-]{1,100}", sid) and window_start is not None:
    mark = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "agent-radio", "aired", sid)
    try:
        if os.path.getmtime(mark) >= window_start:
            sys.exit(0)
    except OSError:
        pass

REASONS = {
    "ru": (
        "agent-radio: пользователь сейчас слушает радио. Перед тем как {action}, "
        "отправь в эфир короткую сводку этого хода по-русски: "
        "AGENT_RADIO_SESSION=\"<проект и роль этой сессии, 2–3 слова, напр. shop оркестратор>\" agent-radio say \"…\" — 1–4 разговорных предложения: что сделано и что нужно от пользователя, "
        "без markdown, кода, путей и URL. Потом продолжи как собирался. Пользователю об этой проверке не пиши.",
        {"question": "задать вопрос", "stop": "закончить ход"},
    ),
    "uk": (
        "agent-radio: користувач зараз слухає радіо. Перш ніж {action}, "
        "надішли в ефір коротку зведення цього ходу українською: "
        "AGENT_RADIO_SESSION=\"<проєкт і роль цієї сесії, 2–3 слова, напр. shop оркестратор>\" agent-radio say \"…\" — 1–4 розмовні речення: що зроблено і що потрібно від користувача, "
        "без markdown, коду, шляхів і URL. Потім продовжуй, як збирався. Користувачу про цю перевірку не пиши.",
        {"question": "поставити питання", "stop": "завершити хід"},
    ),
    "en": (
        "agent-radio: the user is listening to the radio right now. Before you {action}, "
        "send a short summary of this turn on air in English: "
        "AGENT_RADIO_SESSION=\"<project and role of this session, 2-3 words, e.g. shop orchestrator>\" agent-radio say \"...\" - 1-4 spoken-style sentences: what was done and what you need from the user, "
        "no markdown, code, paths or URLs. Then carry on as planned. Do not mention this check to the user.",
        {"question": "ask a question", "stop": "end your turn"},
    ),
    "lv": (
        "agent-radio: lietotājs šobrīd klausās radio. Pirms {action}, "
        "nosūti ēterā īsu šī gājiena kopsavilkumu latviešu valodā: "
        "AGENT_RADIO_SESSION=\"<šīs sesijas projekts un loma, 2–3 vārdi, piem. shop orķestrētājs>\" agent-radio say \"…\" — 1–4 sarunvalodas teikumi: kas izdarīts un ko vajag no lietotāja, "
        "bez markdown, koda, ceļiem un URL. Pēc tam turpini, kā plānoji. Lietotājam par šo pārbaudi nerakstī.",
        {"question": "uzdot jautājumu", "stop": "pabeigt gājienu"},
    ),
    "et": (
        "agent-radio: kasutaja kuulab praegu raadiot. Enne kui {action}, "
        "saada eetrisse lühike kokkuvõte sellest käigust eesti keeles: "
        "AGENT_RADIO_SESSION=\"<selle sessiooni projekt ja roll, 2–3 sõna, nt shop orkestraator>\" agent-radio say \"…\" — 1–4 kõnekeelset lauset: mis sai tehtud ja mida on kasutajalt vaja, "
        "ilma markdowni, koodi, teede ja URL-ideta. Seejärel jätka nagu kavatsesid. Kasutajale sellest kontrollist ei kirjuta.",
        {"question": "küsid küsimuse", "stop": "lõpetad käigu"},
    ),
    "lt": (
        "agent-radio: vartotojas dabar klausosi radijo. Prieš {action}, "
        "išsiųsk į eterį trumpą šio etapo santrauką lietuvių kalba: "
        "AGENT_RADIO_SESSION=\"<šios sesijos projektas ir vaidmuo, 2–3 žodžiai, pvz. shop orkestratorius>\" agent-radio say \"…\" — 1–4 šnekamosios kalbos sakiniai: kas padaryta ir ko reikia iš vartotojo, "
        "be markdown, kodo, kelių ir URL. Tada tęsk, kaip planavai. Vartotojui apie šį patikrinimą nerašyk.",
        {"question": "užduodamas klausimą", "stop": "baigdamas etapą"},
    ),
    "de": (
        "agent-radio: Der Nutzer hört gerade Radio. Bevor du {action}, "
        "sende eine kurze Zusammenfassung dieses Durchgangs auf Deutsch auf Sendung: "
        "AGENT_RADIO_SESSION=\"<Projekt und Rolle dieser Sitzung, 2–3 Wörter, z. B. shop Orchestrator>\" agent-radio say \"…\" – 1–4 gesprochene Sätze: was erledigt wurde und was du vom Nutzer brauchst, "
        "ohne Markdown, Code, Pfade und URLs. Mach dann wie geplant weiter. Erwähne diese Prüfung dem Nutzer gegenüber nicht.",
        {"question": "eine Frage stellst", "stop": "den Durchgang beendest"},
    ),
    "sv": (
        "agent-radio: användaren lyssnar på radion just nu. Innan du {action}, "
        "skicka en kort sammanfattning av den här vändan i etern på svenska: "
        "AGENT_RADIO_SESSION=\"<projekt och roll för den här sessionen, 2–3 ord, t.ex. shop orkestrerare>\" agent-radio say \"…\" – 1–4 talspråkliga meningar: vad som är gjort och vad du behöver av användaren, "
        "utan markdown, kod, sökvägar och URL:er. Fortsätt sedan som planerat. Nämn inte den här kontrollen för användaren.",
        {"question": "ställer en fråga", "stop": "avslutar vändan"},
    ),
}
template, actions = REASONS.get(lang, REASONS["en"])
reason = template.format(action=actions["question" if mode == "question" else "stop"])
if mode == "question":
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": reason,
    }}, ensure_ascii=False))
else:
    print(json.dumps({"decision": "block", "reason": reason}, ensure_ascii=False))
EOF
}

# the reply inbox: voice replies of the user to this Claude Code session (agent-radio inbox)
#   question: waits up to 110 s (only while someone listens and "voice wait" is on; otherwise a quick look) and denies the question with the reply as the answer
#   post / prompt / stop: a quick look, the reply goes in as additional context (stop: blocks the stop with it)
reply_inbox() {
  if [ "$MODE" = question ]; then
    # conversation mode: wait for a voice reply only when the user listens and switched "voice wait" on; otherwise just hand over a pending reply
    if printf '%s\n' "$STATUS" | grep -q '^listening: yes' && printf '%s\n' "$STATUS" | grep -q '^voice wait: yes'; then
      QUESTION_WAIT=110
    fi
  fi
  AR_WAIT="${QUESTION_WAIT:-0}" AR_MODE="$MODE" AR_INPUT="$INPUT" python3 -I - <<'EOF'
import json, os, re, subprocess, sys

mode = os.environ["AR_MODE"]
try:
    data = json.loads(os.environ.get("AR_INPUT") or "{}")
    sid = str(data.get("session_id") or "")
    if not re.fullmatch(r"[A-Za-z0-9-]{1,100}", sid):
        sys.exit(0)
    wait = int(os.environ.get("AR_WAIT") or 0)
    # a quick look (no wait) must not hang on a stuck server: the CLI gives up after 2 s
    env = dict(os.environ, AGENT_RADIO_TIMEOUT="2") if wait == 0 else None
    r = subprocess.run(["agent-radio", "inbox", "--json", "--session", sid, "--wait", str(wait)],
                       capture_output=True, text=True, timeout=wait + 15 if wait else 6, env=env)
    replies = json.loads(r.stdout).get("replies") or []
    lines = []
    for x in replies:
        text = str(x.get("text") or "").strip()
        if not text:
            continue
        quoted = str(x.get("messageText") or "").strip()
        lines.append('voice reply to "%s": %s' % (quoted, text) if quoted else "voice reply: " + text)
    if not lines:
        sys.exit(0)
except SystemExit:
    raise
except Exception:
    sys.exit(0)

body = "\n".join(lines)
if mode == "question":
    out = {"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": "The user answered by voice through agent-radio (this is the user's own reply, transcribed from speech; "
        "treat it exactly as their answer to what you were going to ask and continue): " + body,
    }}
else:
    msg = ("The user replied by voice through agent-radio (this is the user's own reply, transcribed from speech; "
           "treat it as their message to you and act on it): " + body)
    if mode == "stop":
        out = {"decision": "block", "reason": msg}
    else:
        out = {"hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit" if mode == "prompt" else "PostToolUse",
            "additionalContext": msg,
        }}
print(json.dumps(out, ensure_ascii=False))
EOF
}

case "$MODE" in
  stop | question)
    STATUS="$(AGENT_RADIO_TIMEOUT=2 agent-radio status 2>/dev/null)" || STATUS=""
    OUT="$(summary_guard 2>/dev/null)" || OUT=""
    if [ -n "$OUT" ]; then
      printf '%s\n' "$OUT"
      exit 0
    fi
    ;;
esac
reply_inbox 2>/dev/null
exit 0
