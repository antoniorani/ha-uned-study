"""Ingress HTTP application for UNED Study."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import html
import json
import mimetypes
import os
import random
from pathlib import Path
import uuid
from typing import Any

from aiohttp import web

from .config import DATA_DIR, AppConfig, load_config
from .content import ContentManager
from .exam import build_exam_state, expired as exam_expired, score as score_exam
from .models import StudyItem, Subject
from .scheduler import priority, schedule_flashcard, schedule_test
from .storage import Storage

STATIC_DIR = Path(__file__).parent / "static"
INGRESS_PROXY_IP = "172.30.32.2"
APP_VERSION = os.environ.get("UNED_STUDY_VERSION", "dev")


def _user_id(request: web.Request) -> str:
    value = request.headers.get("X-Remote-User-Id")
    if value:
        return value
    config: AppConfig = request.app["config"]
    if config.dev_mode:
        return request.headers.get("X-Debug-User-Id", "dev-user")
    raise web.HTTPUnauthorized(text="Home Assistant user header missing")


def _display_name(request: web.Request) -> str:
    return (
        request.headers.get("X-Remote-User-Display-Name")
        or request.headers.get("X-Remote-User-Name")
        or "Usuario"
    )


@web.middleware
async def ingress_only(request: web.Request, handler):
    config: AppConfig = request.app["config"]
    if request.path != "/health" and not config.dev_mode:
        if request.remote != INGRESS_PROXY_IP:
            raise web.HTTPForbidden(text="Ingress access required")
    return await handler(request)


def _item_payload(item: StudyItem, *, reveal: bool = False) -> dict[str, Any]:
    if item.item_type == "mcq":
        value: dict[str, Any] = {
            "id": item.id,
            "type": "test",
            "topic": item.topic,
            "importance": item.importance,
            "exam_history": list(item.exam_history),
            "question_md": item.question_md,
            "answers": [
                {"id": answer.id, "text_md": answer.text_md}
                for answer in item.answers
            ],
        }
        if reveal:
            value["correct_answer"] = item.correct_answer
            value["explanation_md"] = item.explanation_md
        return value

    return {
        "id": item.id,
        "type": "flashcard",
        "topic": item.topic,
        "importance": item.importance,
        "exam_history": list(item.exam_history),
        "front_md": item.front_md,
        "back_md": item.back_md,
        "hint_md": item.hint_md,
        "mnemonic_md": item.mnemonic_md,
    }


def _exam_available(subject: Subject) -> bool:
    exam = subject.exam
    questions = exam.get("questions")
    duration = exam.get("duration_minutes")
    penalty = exam.get("wrong_answer_penalty")
    return (
        subject.subject_type == "test"
        and bool(subject.items)
        and isinstance(questions, int)
        and not isinstance(questions, bool)
        and questions > 0
        and isinstance(duration, int)
        and not isinstance(duration, bool)
        and duration > 0
        and isinstance(penalty, (int, float))
        and not isinstance(penalty, bool)
        and penalty >= 0
    )


def _statistics(
    subject: Subject,
    progress: dict[str, Any],
) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    overall = {
        "total": len(subject.items),
        "studied": 0,
        "new": 0,
        "due": 0,
        "correct": 0,
        "incorrect": 0,
        "mastery_sum": 0.0,
    }
    topics = {
        topic.id: {
            "id": topic.id,
            "title": topic.title,
            "total": 0,
            "studied": 0,
            "new": 0,
            "due": 0,
            "correct": 0,
            "incorrect": 0,
            "mastery_sum": 0.0,
        }
        for topic in subject.topics
    }

    for item in subject.items:
        stats = topics[item.topic]
        stats["total"] += 1
        item_progress = progress.get(item.id)
        if item_progress is None or item_progress.times_seen == 0:
            overall["new"] += 1
            stats["new"] += 1
            continue

        overall["studied"] += 1
        stats["studied"] += 1
        overall["correct"] += item_progress.correct_count
        overall["incorrect"] += item_progress.incorrect_count
        stats["correct"] += item_progress.correct_count
        stats["incorrect"] += item_progress.incorrect_count
        overall["mastery_sum"] += item_progress.mastery
        stats["mastery_sum"] += item_progress.mastery

        due = item_progress.next_review_at
        if due is not None and due <= now:
            overall["due"] += 1
            stats["due"] += 1

    def finish(value: dict[str, Any]) -> dict[str, Any]:
        attempts = value["correct"] + value["incorrect"]
        total = value["total"]
        result = dict(value)
        result["accuracy"] = value["correct"] / attempts if attempts else None
        result["mastery"] = value["mastery_sum"] / total if total else 0.0
        result.pop("mastery_sum", None)
        return result

    return {
        "overall": finish(overall),
        "topics": [finish(topics[topic.id]) for topic in subject.topics],
    }


async def health(request: web.Request) -> web.Response:
    return web.json_response({"ok": True})


async def index(request: web.Request) -> web.Response:
    template = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    base = request.headers.get("X-Ingress-Path", "/")
    if not base.startswith("/"):
        base = "/" + base
    if not base.endswith("/"):
        base += "/"
    page = template.replace(
        "__BASE_PATH__",
        html.escape(base, quote=True),
    ).replace(
        "__STATIC_VERSION__",
        html.escape(APP_VERSION, quote=True),
    )
    return web.Response(
        text=page,
        content_type="text/html",
        headers={"Cache-Control": "no-store"},
    )


async def static_file(request: web.Request) -> web.FileResponse:
    name = request.match_info["name"]
    if "/" in name or ".." in name:
        raise web.HTTPNotFound
    path = STATIC_DIR / name
    if not path.is_file():
        raise web.HTTPNotFound
    return web.FileResponse(
        path,
        headers={
            "Cache-Control": "no-store, max-age=0",
            "Pragma": "no-cache",
        },
    )


async def dashboard(request: web.Request) -> web.Response:
    user = _user_id(request)
    storage: Storage = request.app["storage"]
    content: ContentManager = request.app["content"]

    # Serve the local snapshot immediately; coalesce concurrent dashboard refreshes.
    task = request.app.get("dashboard_sync_task")
    if request.query.get("refresh", "1") != "0" and (task is None or task.done()):
        task = asyncio.create_task(content.sync())
        request.app["dashboard_sync_task"] = task

    preferences, sort_mode = await asyncio.gather(
        asyncio.to_thread(storage.preferences, user),
        asyncio.to_thread(storage.sort_mode, user),
    )

    subjects = []
    for subject in list(content.subjects.values()):
        progress, sessions, failed = await asyncio.gather(
            asyncio.to_thread(storage.progress_map, user, subject.id),
            asyncio.to_thread(storage.resumable_sessions, user, subject.id),
            asyncio.to_thread(storage.last_failed_ids, user, subject.id),
        )
        active = next((session for session in sessions if session["state"] == "active"), None)
        stats = _statistics(subject, progress)["overall"]
        pref = preferences.get(subject.id, {})
        subjects.append(
            {
                "id": subject.id,
                "title": subject.title,
                "type": subject.subject_type,
                "favorite": bool(pref.get("favorite", False)),
                "favorite_order": pref.get("favorite_order"),
                "progress": stats,
                "archived": bool(pref.get("archived")),
                "display_order": pref.get("display_order"),
                "last_studied_at": pref.get("last_studied_at"),
                "failed_count": sum(item.id in failed for item in subject.items if item.item_type == "mcq"),
                "sessions": [_session_summary(session, subject) for session in sessions],
                "active_session": (
                    {
                        "session_id": active["session_id"],
                        "kind": active["kind"],
                        "topic_id": active["topic_id"],
                    }
                    if active
                    else None
                ),
                "exam_available": _exam_available(subject),
                "exam_question_count": sum(
                    1 for item in subject.items if item.exam_history
                ),
            }
        )

    subjects.sort(
        key=lambda item: (
            0 if item["favorite"] else 1,
            item["favorite_order"]
            if item["favorite_order"] is not None
            else 1_000_000,
            item["title"].casefold(),
        )
    )

    return web.json_response(
        {
            "app": {"version": APP_VERSION},
            "user": {
                "id": user,
                "name": _display_name(request),
            },
            "subjects": subjects,
            "sort_mode": sort_mode,
            "content": {
                "syncing": bool(task and not task.done()),
                "last_sync": content.last_sync,
                "last_error": content.last_error,
            },
        }
    )


async def subject_detail(request: web.Request) -> web.Response:
    user = _user_id(request)
    subject_id = request.match_info["subject_id"]
    storage: Storage = request.app["storage"]
    content: ContentManager = request.app["content"]
    subject = content.subjects.get(subject_id)
    if subject is None:
        raise web.HTTPNotFound(text="Subject not found")

    progress = await asyncio.to_thread(
        storage.progress_map,
        user,
        subject.id,
    )
    stats = _statistics(subject, progress)
    sessions = await asyncio.to_thread(storage.resumable_sessions, user, subject.id)
    return web.json_response(
        {
            "id": subject.id,
            "title": subject.title,
            "type": subject.subject_type,
            "degree": subject.degree,
            "course": subject.course,
            "content_version": subject.content_version,
            "topics": [
                {"id": topic.id, "title": topic.title}
                for topic in subject.topics
            ],
            "statistics": stats,
            "sessions": [_session_summary(session, subject) for session in sessions],
            "exam": subject.exam,
        }
    )


async def set_favorite(request: web.Request) -> web.Response:
    user = _user_id(request)
    subject_id = request.match_info["subject_id"]
    content: ContentManager = request.app["content"]
    storage: Storage = request.app["storage"]
    if subject_id not in content.subjects:
        raise web.HTTPNotFound(text="Subject not found")

    body = await request.json()
    favorite = bool(body.get("favorite"))
    await asyncio.to_thread(
        storage.set_favorite,
        user,
        subject_id,
        favorite,
    )
    return web.json_response({"ok": True})


def _session_summary(session: dict[str, Any], subject: Subject | None = None) -> dict[str, Any]:
    data = session["data"]
    item_ids = data.get("item_ids")
    total = data.get("plan_start", 0) + len(item_ids) if isinstance(item_ids, list) else None
    topic_id = session["topic_id"]
    topic = subject.topics_by_id.get(topic_id) if subject and topic_id else None
    return {
        "session_id": session["session_id"], "kind": session["kind"],
        "subject_id": session["subject_id"], "topic_id": topic_id,
        "topic_title": topic.title if topic else None,
        "state": session["state"], "question_count": total,
        "answered_count": session["answered_count"] if session["kind"] != "exam" else len(data.get("answers", {})),
        "correct_count": session["correct_count"], "incorrect_count": session["incorrect_count"],
    }


async def set_archived(request: web.Request) -> web.Response:
    user = _user_id(request)
    subject_id = request.match_info["subject_id"]
    if subject_id not in request.app["content"].subjects:
        raise web.HTTPNotFound(text="Subject not found")
    body = await request.json()
    if not isinstance(body.get("archived"), bool):
        raise web.HTTPBadRequest(text="Invalid archive value")
    await asyncio.to_thread(request.app["storage"].set_archived, user, subject_id, body["archived"])
    return web.json_response({"ok": True})


async def set_dashboard_order(request: web.Request) -> web.Response:
    user = _user_id(request)
    body = await request.json()
    mode, ids = body.get("mode"), body.get("ids")
    if mode not in {"favorites", "name", "recent", "progress", "manual"}:
        raise web.HTTPBadRequest(text="Invalid sort mode")
    if ids is not None and (
        mode != "manual" or not isinstance(ids, list)
        or any(not isinstance(value, str) or value not in request.app["content"].subjects for value in ids)
        or len(set(ids)) != len(ids)
        or set(ids) != set(request.app["content"].subjects)
    ):
        raise web.HTTPBadRequest(text="Invalid subject order")
    await asyncio.to_thread(request.app["storage"].set_order, user, mode, ids)
    return web.json_response({"ok": True})


def _question_limit(body: dict[str, Any]) -> int | None:
    count = body.get("count", 20)
    if count == "all":
        return None
    if type(count) is not int or count < 1 or count > 500:
        raise web.HTTPBadRequest(text="Invalid question count")
    return count


def _plan(items: list[StudyItem], progress: dict[str, Any], recent: set[str], limit: int | None) -> list[str]:
    # Weighted order without replacement. Recently seen questions are deferred, not discarded.
    rng = random.Random()
    ranked = sorted(items, key=lambda item: (
        item.id in recent,
        rng.expovariate(priority(item, progress.get(item.id))),
    ))
    return [item.id for item in ranked[:limit]]


async def _start_study(request: web.Request, kind: str) -> web.Response:
    user = _user_id(request)
    subject_id = request.match_info["subject_id"]
    storage: Storage = request.app["storage"]
    subject = request.app["content"].subjects.get(subject_id)
    if subject is None:
        raise web.HTTPNotFound(text="Subject not found")
    body = await request.json() if request.can_read_body else {}
    topic_id = body.get("topic_id") if kind == "topic" else None
    if kind == "topic" and (not isinstance(topic_id, str) or topic_id not in subject.topics_by_id):
        raise web.HTTPBadRequest(text="Unknown topic")
    if kind == "failed" and subject.subject_type != "test":
        raise web.HTTPBadRequest(text="Only tests support last failed questions")
    limit = _question_limit(body)
    items = list(subject.items)
    if kind == "topic":
        items = [item for item in items if item.topic == topic_id]
    if kind == "failed":
        failed = await asyncio.to_thread(storage.last_failed_ids, user, subject_id)
        items = [item for item in items if item.id in failed and item.item_type == "mcq"]
    if not items:
        raise web.HTTPBadRequest(text="No hay preguntas disponibles para esta sesión.")
    progress, recent = await asyncio.gather(
        asyncio.to_thread(storage.progress_map, user, subject_id),
        asyncio.to_thread(storage.recent_item_ids, user, subject_id, 10),
    )
    plan = _plan(items, progress, recent, limit)
    session = await asyncio.to_thread(storage.create_session,
        session_id=str(uuid.uuid4()), user_id=user, subject_id=subject_id,
        kind=kind, topic_id=topic_id, data={"item_ids": plan})
    return web.json_response(_session_summary(session, subject))


async def continue_subject(request: web.Request) -> web.Response:
    return await _start_study(request, "adaptive")


async def start_topic(request: web.Request) -> web.Response:
    return await _start_study(request, "topic")


async def start_failed(request: web.Request) -> web.Response:
    return await _start_study(request, "failed")


async def resume_session(request: web.Request) -> web.Response:
    user = _user_id(request)
    storage: Storage = request.app["storage"]
    session_id = request.match_info["session_id"]
    previous = await asyncio.to_thread(storage.get_session, user, session_id)
    if previous is None or previous["state"] not in {"active", "paused"}:
        raise web.HTTPNotFound(text="Session not found")
    subject = request.app["content"].subjects.get(previous["subject_id"])
    if subject is None:
        raise web.HTTPConflict(text="Subject content is unavailable")
    session = await asyncio.to_thread(storage.resume_session, user, session_id)
    if session is None:
        raise web.HTTPNotFound(text="Session not found")
    return web.json_response(_session_summary(session, subject))


async def pause_session(request: web.Request) -> web.Response:
    user = _user_id(request)
    ok = await asyncio.to_thread(request.app["storage"].pause_session, user, request.match_info["session_id"])
    if not ok:
        raise web.HTTPNotFound(text="Session not found")
    return web.json_response({"ok": True})


def _study_session(
    request: web.Request,
    user: str,
    session_id: str,
    *,
    allow_completed: bool = False,
) -> tuple[dict[str, Any], Subject]:
    storage: Storage = request.app["storage"]
    content: ContentManager = request.app["content"]
    session = storage.get_session(user, session_id)
    if (
        session is None
        or (session["state"] != "active" and not (allow_completed and session["state"] == "completed"))
        or session["kind"] not in {"adaptive", "topic", "failed"}
    ):
        raise web.HTTPNotFound(text="Active study session not found")
    subject = content.subjects.get(session["subject_id"])
    if subject is None:
        raise web.HTTPConflict(text="Subject content is unavailable")
    return session, subject


async def next_item(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    storage: Storage = request.app["storage"]

    session, subject = await asyncio.to_thread(
        _study_session,
        request,
        user,
        session_id, allow_completed=True,
    )
    if session["state"] == "completed":
        return web.json_response({"complete": True, "session": _session_summary(session, subject)})

    data = session["data"]
    # Existing 0.2.1 sessions have no finite plan. Preserve their current
    # question and counters, then select remaining questions without repeats.
    if "item_ids" not in data:
        reviewed = await asyncio.to_thread(storage.session_reviewed_ids, user, session_id)
        current = session["current_item_id"]
        items = [item for item in subject.items
                 if (item.id not in reviewed or item.id == current) and (session["kind"] != "topic" or item.topic == session["topic_id"])]
        ids = [current] if any(item.id == current for item in items) else []
        progress = await asyncio.to_thread(storage.progress_map, user, subject.id)
        ids += _plan([item for item in items if item.id != current], progress, set(), max(0, 20-len(ids)))
        data = {"item_ids": ids, "plan_start": session["answered_count"]}
        await asyncio.to_thread(storage.update_session_data, user, session_id, data)
        session["data"] = data

    summary = _session_summary(session, subject)
    if data.get("feedback"):
        return web.json_response({"feedback": data["feedback"], "session": summary})

    index = session["answered_count"] - data.get("plan_start", 0)
    ids = data["item_ids"]
    if index >= len(ids):
        await asyncio.to_thread(storage.complete_session, user, session_id)
        return web.json_response({"complete": True, "session": summary | {"state": "completed"}})
    item = subject.items_by_id.get(ids[index])
    if item is None:
        raise web.HTTPConflict(text="El contenido de esta sesión ha cambiado. Puedes terminarla y empezar otra.")
    if session["current_item_id"] != item.id:
        claimed = await asyncio.to_thread(storage.claim_current_item, user, session_id, item.id, session["answered_count"])
        if not claimed:
            return await next_item(request)
    return web.json_response({"item": _item_payload(item), "session": summary})


async def advance_study(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    body = await request.json()
    if not isinstance(body.get("item_id"), str):
        raise web.HTTPBadRequest(text="Invalid question")
    storage: Storage = request.app["storage"]
    if not await asyncio.to_thread(storage.advance_feedback, user, session_id, body["item_id"]):
        session = await asyncio.to_thread(storage.get_session, user, session_id)
        if not session or session["state"] != "completed":
            raise web.HTTPConflict(text="La pregunta ya no está disponible.")
    return await next_item(request)


async def finish_study_session(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    storage: Storage = request.app["storage"]
    session = await asyncio.to_thread(
        storage.get_session,
        user,
        session_id,
    )
    if (
        session is None
        or session["state"] not in {"active", "paused", "completed"}
        or session["kind"] not in {"adaptive", "topic", "failed"}
    ):
        raise web.HTTPNotFound(text="Study session not found")

    await asyncio.to_thread(
        storage.complete_session,
        user,
        session_id,
    )
    return web.json_response({"session": _session_summary(session) | {"state": "completed"}})


async def answer_question(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    storage: Storage = request.app["storage"]
    body = await request.json()
    item_id = body.get("item_id")
    answer_id = body.get("answer_id")
    request_id = body.get("request_id")

    if not all(isinstance(value, str) and value for value in (
        item_id,
        answer_id,
        request_id,
    )):
        raise web.HTTPBadRequest(text="Missing answer fields")

    session, subject = await asyncio.to_thread(
        _study_session,
        request,
        user,
        session_id,
    )
    item = subject.items_by_id.get(item_id)
    if item is None or item.item_type != "mcq":
        raise web.HTTPBadRequest(text="Item is not a test question")

    previous_request = await asyncio.to_thread(
        storage.review_request,
        user,
        request_id,
    )
    if previous_request is not None:
        if (
            previous_request["session_id"] != session_id
            or previous_request["item_id"] != item_id
            or previous_request["answer_id"] != answer_id
        ):
            raise web.HTTPConflict(text="request_id already used")
        return web.json_response(
            {
                "duplicate": True,
                "correct": previous_request["result"] == "correct",
                "item": _item_payload(item, reveal=True),
                "answer_id": answer_id,
                "session": _session_summary(session, subject),
            }
        )

    if session["current_item_id"] != item.id:
        raise web.HTTPConflict(text="Question is no longer current")
    if answer_id not in {answer.id for answer in item.answers}:
        raise web.HTTPBadRequest(text="Unknown answer")

    progress = await asyncio.to_thread(
        storage.progress_map,
        user,
        subject.id,
    )
    correct = answer_id == item.correct_answer
    decision = schedule_test(
        importance=item.importance,
        correct=correct,
        previous=progress.get(item.id),
    )
    feedback = {
        "correct": correct, "answer_id": answer_id,
        "item": _item_payload(item, reveal=True),
        "next_review_at": decision.next_review_at.isoformat(),
    }
    try:
        recorded = await asyncio.to_thread(
            storage.record_review,
            request_id=request_id, user_id=user, subject_id=subject.id,
            item_id=item.id, session_id=session_id,
            result="correct" if correct else "incorrect", answer_id=answer_id,
            rating=None, response_ms=body.get("response_ms") if isinstance(body.get("response_ms"), int) else None,
            decision=decision, require_current=True, feedback=feedback,
        )
    except ValueError as exc:
        raise web.HTTPConflict(text=str(exc))
    updated = await asyncio.to_thread(storage.get_session, user, session_id)
    if not recorded:
        previous = await asyncio.to_thread(storage.review_request, user, request_id)
        if not previous or previous["session_id"] != session_id or previous["item_id"] != item.id or previous["answer_id"] != answer_id:
            raise web.HTTPConflict(text="request_id already used")
    return web.json_response(feedback | {"session": _session_summary(updated, subject)})



async def rate_card(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    storage: Storage = request.app["storage"]
    body = await request.json()
    item_id = body.get("item_id")
    rating = body.get("rating")
    request_id = body.get("request_id")

    if (
        not isinstance(item_id, str)
        or rating not in {"again", "hard", "good", "easy"}
        or not isinstance(request_id, str)
        or not request_id
    ):
        raise web.HTTPBadRequest(text="Invalid flashcard rating")

    session, subject = await asyncio.to_thread(
        _study_session,
        request,
        user,
        session_id,
    )
    item = subject.items_by_id.get(item_id)
    if item is None or item.item_type != "flashcard":
        raise web.HTTPBadRequest(text="Item is not a flashcard")

    previous_request = await asyncio.to_thread(
        storage.review_request,
        user,
        request_id,
    )
    if previous_request is not None:
        if (
            previous_request["session_id"] != session_id
            or previous_request["item_id"] != item_id
            or previous_request["rating"] != rating
        ):
            raise web.HTTPConflict(text="request_id already used")
        return web.json_response({"duplicate": True})

    if session["current_item_id"] != item.id:
        raise web.HTTPConflict(text="Card is no longer current")

    progress = await asyncio.to_thread(
        storage.progress_map,
        user,
        subject.id,
    )
    decision = schedule_flashcard(
        importance=item.importance,
        rating=rating,
        previous=progress.get(item.id),
    )
    correct = rating in {"good", "easy"}
    try:
        await asyncio.to_thread(
            storage.record_review,
            request_id=request_id,
            user_id=user,
            subject_id=subject.id,
            item_id=item.id,
            session_id=session_id,
            result="correct" if correct else "incorrect",
            answer_id=None,
            rating=rating,
            response_ms=body.get("response_ms")
            if isinstance(body.get("response_ms"), int)
            else None,
            decision=decision, require_current=True,
        )
    except ValueError as exc:
        raise web.HTTPConflict(text=str(exc))
    return web.json_response(
        {"next_review_at": decision.next_review_at.isoformat()}
    )


def _exam_session(
    request: web.Request,
    user: str,
    session_id: str,
    *,
    allow_completed: bool = False,
) -> tuple[dict[str, Any], Subject]:
    storage: Storage = request.app["storage"]
    content: ContentManager = request.app["content"]
    session = storage.get_session(user, session_id)
    if (
        session is None
        or session["kind"] != "exam"
        or (
            not allow_completed
            and session["state"] != "active"
        )
    ):
        raise web.HTTPNotFound(text="Mock exam not found")
    subject = content.subjects.get(session["subject_id"])
    if subject is None:
        raise web.HTTPConflict(text="Subject content is unavailable")
    return session, subject


def _exam_view(
    subject: Subject,
    session: dict[str, Any],
) -> dict[str, Any]:
    state = session["data"]
    item_ids = state.get("item_ids", [])
    answers = state.get("answers", {})
    index = int(state.get("current_index", 0))
    index = max(0, min(index, max(len(item_ids) - 1, 0)))
    item = (
        subject.items_by_id.get(item_ids[index])
        if item_ids
        else None
    )
    if item is None:
        raise web.HTTPConflict(text="Exam question is unavailable")

    return {
        "session_id": session["session_id"],
        "subject_id": subject.id,
        "state": session["state"],
        "index": index,
        "question_count": len(item_ids),
        "answered_count": len(answers),
        "selected_answer": answers.get(item.id),
        "expires_at": state.get("expires_at"),
        "expired": exam_expired(state),
        "item": _item_payload(item),
    }


async def start_exam(request: web.Request) -> web.Response:
    user = _user_id(request)
    subject_id = request.match_info["subject_id"]
    content: ContentManager = request.app["content"]
    storage: Storage = request.app["storage"]
    subject = content.subjects.get(subject_id)
    if subject is None:
        raise web.HTTPNotFound(text="Subject not found")
    if not _exam_available(subject):
        raise web.HTTPBadRequest(
            text="Mock exam metadata is incomplete for this subject"
        )

    active = await asyncio.to_thread(
        storage.active_session,
        user,
        subject_id,
    )
    if active and active["kind"] == "exam":
        return web.json_response(_exam_view(subject, active))

    state = build_exam_state(subject)
    session = await asyncio.to_thread(
        storage.create_session,
        session_id=str(uuid.uuid4()),
        user_id=user,
        subject_id=subject_id,
        kind="exam",
        data=state,
    )
    return web.json_response(_exam_view(subject, session))


async def exam_state(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    session, subject = await asyncio.to_thread(
        _exam_session,
        request,
        user,
        session_id,
    )
    return web.json_response(_exam_view(subject, session))


async def exam_navigate(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    body = await request.json()
    index = body.get("index")
    if not isinstance(index, int) or index < 0:
        raise web.HTTPBadRequest(text="Invalid question index")

    storage: Storage = request.app["storage"]
    session, subject = await asyncio.to_thread(
        _exam_session,
        request,
        user,
        session_id,
    )
    state = dict(session["data"])
    item_ids = state.get("item_ids", [])
    if index >= len(item_ids):
        raise web.HTTPBadRequest(text="Question index out of range")
    state["current_index"] = index
    await asyncio.to_thread(
        storage.update_session_data,
        user,
        session_id,
        state,
    )
    session["data"] = state
    return web.json_response(_exam_view(subject, session))


async def exam_answer(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    body = await request.json()
    item_id = body.get("item_id")
    answer_id = body.get("answer_id")
    if not isinstance(item_id, str) or not isinstance(answer_id, str):
        raise web.HTTPBadRequest(text="Invalid answer")

    storage: Storage = request.app["storage"]
    session, subject = await asyncio.to_thread(
        _exam_session,
        request,
        user,
        session_id,
    )
    state = dict(session["data"])
    if exam_expired(state):
        raise web.HTTPConflict(text="Mock exam has expired")

    item_ids = state.get("item_ids", [])
    if item_id not in item_ids:
        raise web.HTTPBadRequest(text="Question is not part of the exam")
    item = subject.items_by_id.get(item_id)
    if item is None or item.item_type != "mcq":
        raise web.HTTPConflict(text="Question is unavailable")
    if answer_id not in {answer.id for answer in item.answers}:
        raise web.HTTPBadRequest(text="Unknown answer")

    answers = dict(state.get("answers", {}))
    answers[item_id] = answer_id
    state["answers"] = answers
    await asyncio.to_thread(
        storage.update_session_data,
        user,
        session_id,
        state,
    )
    return web.json_response(
        {
            "ok": True,
            "answered_count": len(answers),
            "question_count": len(item_ids),
        }
    )


async def finish_exam(request: web.Request) -> web.Response:
    user = _user_id(request)
    session_id = request.match_info["session_id"]
    storage: Storage = request.app["storage"]
    session, subject = await asyncio.to_thread(
        _exam_session,
        request,
        user,
        session_id,
        allow_completed=True,
    )
    state = dict(session["data"])

    if session["state"] == "completed" and isinstance(state.get("result"), dict):
        return web.json_response(state["result"])

    result_score = score_exam(subject, state)
    item_ids = list(state.get("item_ids", []))
    answers = dict(state.get("answers", {}))
    progress = await asyncio.to_thread(
        storage.progress_map,
        user,
        subject.id,
    )

    review = []
    for item_id in item_ids:
        item = subject.items_by_id.get(str(item_id))
        if item is None or item.item_type != "mcq":
            raise web.HTTPConflict(text="Exam content changed during session")
        answer_id = answers.get(item.id)
        correct = None
        if isinstance(answer_id, str):
            correct = answer_id == item.correct_answer
            decision = schedule_test(
                importance=item.importance,
                correct=correct,
                previous=progress.get(item.id),
            )
            await asyncio.to_thread(
                storage.record_review,
                request_id=f"exam:{session_id}:{item.id}",
                user_id=user,
                subject_id=subject.id,
                item_id=item.id,
                session_id=session_id,
                result="correct" if correct else "incorrect",
                answer_id=answer_id,
                rating=None,
                response_ms=None,
                decision=decision,
            )

        review.append(
            {
                "item": _item_payload(item, reveal=True),
                "answer_id": answer_id,
                "correct": correct,
            }
        )

    result = {
        "session_id": session_id,
        "expired": exam_expired(state),
        "score": result_score,
        "review": review,
    }
    state["result"] = result
    await asyncio.to_thread(
        storage.complete_session,
        user,
        session_id,
        data=state,
    )
    return web.json_response(result)


async def asset(request: web.Request) -> web.FileResponse:
    _user_id(request)
    content: ContentManager = request.app["content"]
    path = content.asset_path(
        request.match_info["subject_id"],
        request.match_info["asset_path"],
    )
    if path is None:
        raise web.HTTPNotFound
    content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    response = web.FileResponse(path)
    response.content_type = content_type
    response.headers["Cache-Control"] = "private, max-age=3600"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    response.headers["Content-Security-Policy"] = (
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'"
    )
    return response


async def sync_loop(app: web.Application) -> None:
    content: ContentManager = app["content"]
    config: AppConfig = app["config"]
    while True:
        await content.sync()
        await asyncio.sleep(config.sync_interval_hours * 3600)


async def on_startup(app: web.Application) -> None:
    storage: Storage = app["storage"]
    content: ContentManager = app["content"]
    await asyncio.to_thread(storage.initialize)
    await content.load()

    # Remote synchronization runs after the HTTP server has initialized.
    # Cached valid content is immediately usable even if GitHub is offline.
    app["sync_task"] = asyncio.create_task(sync_loop(app))


async def on_cleanup(app: web.Application) -> None:
    for key in ("sync_task", "dashboard_sync_task"):
        task = app.get(key)
        if task:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
    storage: Storage = app["storage"]
    await asyncio.to_thread(storage.checkpoint)


def create_app(config: AppConfig | None = None) -> web.Application:
    config = config or load_config()
    storage = Storage(DATA_DIR / "uned_study.db")
    content = ContentManager(
        data_dir=DATA_DIR,
        repository=config.content_repository,
        branch=config.content_branch,
    )

    app = web.Application(
        middlewares=[ingress_only],
        client_max_size=2 * 1024 * 1024,
    )
    app["config"] = config
    app["storage"] = storage
    app["content"] = content

    app.router.add_get("/health", health)
    app.router.add_get("/", index)
    app.router.add_get("/static/{name}", static_file)

    app.router.add_get("/api/dashboard", dashboard)
    app.router.add_get("/api/subjects/{subject_id}", subject_detail)
    app.router.add_post("/api/subjects/{subject_id}/favorite", set_favorite)
    app.router.add_post("/api/subjects/{subject_id}/archive", set_archived)
    app.router.add_post("/api/dashboard/order", set_dashboard_order)
    app.router.add_post("/api/subjects/{subject_id}/failed", start_failed)
    app.router.add_post("/api/sessions/{session_id}/resume", resume_session)
    app.router.add_post("/api/sessions/{session_id}/pause", pause_session)
    app.router.add_post("/api/sessions/{session_id}/advance", advance_study)
    app.router.add_post("/api/subjects/{subject_id}/continue", continue_subject)
    app.router.add_post("/api/subjects/{subject_id}/topic", start_topic)

    app.router.add_get("/api/sessions/{session_id}/next", next_item)
    app.router.add_post("/api/sessions/{session_id}/finish", finish_study_session)
    app.router.add_post("/api/sessions/{session_id}/answer", answer_question)
    app.router.add_post("/api/sessions/{session_id}/rate", rate_card)

    app.router.add_post("/api/subjects/{subject_id}/exam", start_exam)
    app.router.add_get("/api/exams/{session_id}", exam_state)
    app.router.add_post("/api/exams/{session_id}/navigate", exam_navigate)
    app.router.add_post("/api/exams/{session_id}/answer", exam_answer)
    app.router.add_post("/api/exams/{session_id}/finish", finish_exam)

    app.router.add_get(
        "/api/assets/{subject_id}/{asset_path:.+}",
        asset,
    )

    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


def main() -> None:
    web.run_app(
        create_app(),
        host="0.0.0.0",
        port=8099,
        access_log_format='%a "%r" %s %b %Tf',
    )


if __name__ == "__main__":
    main()
