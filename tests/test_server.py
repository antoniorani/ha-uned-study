from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest

from aiohttp import web
from uned_study.models import AnswerOption, StudyItem, Subject, Topic
from uned_study.server import (
    advance_study, answer_question, continue_subject, dashboard, exam_answer,
    finish_exam, finish_study_session, next_item, pause_session, resume_session,
    set_archived, set_dashboard_order, start_exam, start_failed, start_topic,
)
from uned_study.storage import Storage


class Content:
    def __init__(self):
        self.items = tuple(
            StudyItem(f"q{i}", "mcq", "t", 3, question_md=f"Question {i}",
                      answers=(AnswerOption("a", "Correct"), AnswerOption("b", "Wrong")),
                      correct_answer="a", explanation_md="Explanation")
            for i in range(3)
        )
        self.subjects = {
            "demo": Subject(1, "demo", "Demo", "test", "1",
                            (Topic("t", "Tema"),), self.items,
                            exam={"questions": 3, "duration_minutes": 60, "wrong_answer_penalty": 0.3}),
            "other": Subject(1, "other", "Other", "test", "1", (Topic("t", "Tema"),), self.items),
        }
        self.last_sync = None
        self.last_error = None
        self.sync_calls = 0
        self.sync_gate = asyncio.Event()

    async def sync(self):
        self.sync_calls += 1
        await self.sync_gate.wait()
        self.last_sync = "checked"
        return True


class StudyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.storage = Storage(Path(self.temp.name) / "study.db")
        self.storage.initialize()
        self.content = Content()
        self.app = {"config": SimpleNamespace(dev_mode=True), "storage": self.storage, "content": self.content}

    async def asyncTearDown(self):
        task = self.app.get("dashboard_sync_task")
        if task:
            self.content.sync_gate.set()
            await task
        self.temp.cleanup()

    async def call(self, handler, *, user="u1", subject="demo", session=None, body=None, query=None):
        async def read_json():
            return body or {}
        request = SimpleNamespace(
            headers={"X-Debug-User-Id": user}, app=self.app, match_info={"subject_id": subject, "session_id": session},
            can_read_body=body is not None, json=read_json, query=query or {},
        )
        return json.loads((await handler(request)).text)

    async def answer(self, session, answer="a", user="u1"):
        current = await self.call(next_item, session=session, user=user)
        item_id = current["item"]["id"]
        result = await self.call(answer_question, session=session, user=user,
                                 body={"item_id": item_id, "answer_id": answer, "request_id": session+item_id})
        return item_id, result

    async def test_dashboard_returns_cached_content_before_sync(self):
        payload = await self.call(dashboard)
        self.assertEqual(len(payload["subjects"]), 2)
        self.assertTrue(payload["content"]["syncing"])
        self.assertIsNone(payload["content"]["last_sync"])
        await self.call(dashboard)
        self.content.sync_gate.set()
        await self.app["dashboard_sync_task"]
        updated = await self.call(dashboard, query={"refresh":"0"})
        self.assertEqual(self.content.sync_calls, 1)
        self.assertEqual(updated["content"]["last_sync"], "checked")

    async def test_topic_feedback_pause_resume_and_completion(self):
        session = (await self.call(start_topic, body={"topic_id":"t","count":2}))["session_id"]
        item_id, result = await self.answer(session, "b")
        self.assertEqual(result["session"]["question_count"], 2)
        self.assertEqual(result["session"]["answered_count"], 1)
        self.assertEqual(result["answer_id"], "b")
        self.assertEqual(result["item"]["correct_answer"], "a")
        await self.call(pause_session, session=session)
        await self.call(continue_subject, body={"count":1})
        with self.assertRaises(web.HTTPNotFound):
            await self.call(resume_session, session=session, user="u2")
        resumed = await self.call(resume_session, session=session)
        self.assertEqual(resumed["topic_id"], "t")
        result = await self.call(next_item, session=session)
        self.assertEqual(result["feedback"]["item"]["id"], item_id)
        self.assertEqual(result["feedback"]["answer_id"], "b")
        next_question = await self.call(advance_study, session=session, body={"item_id":item_id})
        self.assertNotEqual(next_question["item"]["id"], item_id)
        second, _ = await self.answer(session)
        summary = await self.call(advance_study, session=session, body={"item_id":second})
        self.assertTrue(summary["complete"])
        self.assertEqual(summary["session"]["correct_count"], 1)
        self.assertEqual(summary["session"]["incorrect_count"], 1)
        self.assertTrue((await self.call(advance_study, session=session, body={"item_id":second}))["complete"])

    async def test_last_attempt_across_topic_adaptive_and_exam(self):
        topic = (await self.call(start_topic, body={"topic_id":"t","count":"all"}))["session_id"]
        first, _ = await self.answer(topic, "b")
        await self.call(finish_study_session, session=topic)
        adaptive = (await self.call(continue_subject, body={"count":"all"}))["session_id"]
        for _ in range(3):
            item, _ = await self.answer(adaptive, "a" if _ == 0 else "b")
            await self.call(advance_study, session=adaptive, body={"item_id":item})
        exam = await self.call(start_exam)
        exam_id = exam["session_id"]
        first_exam_item = exam["item"]["id"]
        # The exam's latest correct answer must remove that question from failures.
        await self.call(exam_answer, session=exam_id, body={"item_id":first_exam_item,"answer_id":"a"})
        await self.call(finish_exam, session=exam_id)
        expected = self.storage.last_failed_ids("u1","demo")
        self.assertTrue(expected)
        self.assertNotIn(first_exam_item, expected)
        failed = await self.call(start_failed, body={"count":"all"})
        self.assertEqual(failed["question_count"], len(expected))
        self.assertEqual(set(self.storage.get_session("u1",failed["session_id"])["data"]["item_ids"]), expected)
        with self.assertRaises(web.HTTPBadRequest):
            await self.call(start_failed, user="u2", body={"count":"all"})
        # A newly correct answer removes it from future failure sessions.
        question, _ = await self.answer(failed["session_id"],"a")
        self.assertNotIn(question, self.storage.last_failed_ids("u1","demo"))

    async def test_archiving_and_order_are_user_specific(self):
        await self.call(set_archived, body={"archived":True})
        await self.call(set_dashboard_order, body={"mode":"manual","ids":["other","demo"]})
        a = await self.call(dashboard, query={"refresh":"0"})
        b = await self.call(dashboard, user="u2", query={"refresh":"0"})
        a_demo = next(s for s in a["subjects"] if s["id"]=="demo")
        b_demo = next(s for s in b["subjects"] if s["id"]=="demo")
        self.assertTrue(a_demo["archived"])
        self.assertFalse(b_demo["archived"])
        self.assertEqual(a["sort_mode"],"manual")
        self.assertEqual(b["sort_mode"],"favorites")
        self.assertEqual(a_demo["display_order"],1)
        self.assertIsNone(b_demo["display_order"])
        await self.call(set_archived, body={"archived":False})
        self.assertFalse(self.storage.preferences("u1")["demo"]["archived"])

    async def test_manual_finish_returns_counts(self):
        s = (await self.call(continue_subject, body={"count":2}))["session_id"]
        await self.answer(s)
        result = await self.call(finish_study_session, session=s)
        self.assertEqual(result["session"]["answered_count"],1)
        self.assertEqual(result["session"]["state"],"completed")

    async def test_duplicate_answer_does_not_count_twice(self):
        s = (await self.call(continue_subject, body={"count":2}))["session_id"]
        item_id, _ = await self.answer(s)
        duplicate = await self.call(answer_question, session=s, body={"item_id":item_id,"answer_id":"a","request_id":s+item_id})
        self.assertTrue(duplicate["duplicate"])
        self.assertEqual(duplicate["session"]["answered_count"],1)


if __name__ == "__main__":
    unittest.main()
