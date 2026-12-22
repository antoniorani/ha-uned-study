"use strict";

const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const appSource = readFileSync(
  join(__dirname, "../uned-study/app/uned_study/static/app.js"),
  "utf8"
);

function launchStudy(explanation = "", {topic = false} = {}) {
  const answerA = {dataset: {answer: "a"}};
  const answerB = {dataset: {answer: "b"}};
  const start = {dataset: {continue: "demo"}};
  const topicButton = {dataset:{topic:"demo"}};
  const startTopic = {dataset:{startTopic:"t"}};
  const topicCount = {dataset:{topicCount:"t"}, value:"all"};
  const calls = [];
  const root = {
    innerHTML: "",
    querySelectorAll(selector) {
      if (selector === "[data-topic]" && this.innerHTML.includes('data-topic="demo"')) return [topicButton];
      if (selector === "[data-start-topic]" && this.innerHTML.includes('data-start-topic="t"')) return [startTopic];
      if (selector === "[data-topic-count]") return [topicCount];
      if (selector === "[data-continue]" && this.innerHTML.includes('data-continue="demo"')) {
        return [start];
      }
      if (selector === "[data-answer]" && this.innerHTML.includes('data-answer="a"')) {
        return [answerA, answerB];
      }
      return [];
    },
  };
  const controls = new Map();
  const document = {
    baseURI: "http://localhost/",
    documentElement: {
      dataset: {},
      style: {setProperty() {}, removeProperty() {}},
    },
    getElementById(id) {
      if (id === "app") return root;
      if (!controls.has(id)) controls.set(id, {});
      return controls.get(id);
    },
  };
  const item = {
    id: "q1",
    type: "test",
    question_md: "¿Qué opción es correcta?",
    answers: [
      {id: "a", text_md: "**Opción válida**"},
      {id: "b", text_md: "Opción incorrecta"},
    ],
  };
  const response = (value) => ({ok: true, json: async () => value});
  const fetch = async (url, options = {}) => {
    calls.push(url);
    if (url.includes("/api/dashboard?")) {
      return response({
        subjects: [{id: "demo", title: "Demo", type: "test"}],
        content: {last_sync: "ok"},
      });
    }
    if (url.endsWith("/api/subjects/demo")) {
      return response({title:"Demo", topics:[{id:"t",title:"Tema 1"}], statistics:{topics:[{id:"t",total:3}]}});
    }
    if (url.endsWith("/api/subjects/demo/topic")) {
      return response({session_id:"s1", kind:"topic", subject_id:"demo", topic_id:"t", question_count:3});
    }
    if (url.endsWith("/api/sessions/s1/pause")) return response({ok:true});
    if (url.endsWith("/api/sessions/s1/finish")) return response({session:{answered_count:1,correct_count:1,incorrect_count:0,kind:topic?"topic":"adaptive"}});
    if (url.endsWith("/api/subjects/demo/continue")) {
      return response({session_id: "s1", kind: "adaptive", question_count: 20});
    }
    if (url.endsWith("/api/sessions/s1/next")) {
      return response({item, session: {question_count:20, answered_count:0}});
    }
    if (url.endsWith("/api/sessions/s1/answer")) {
      const {answer_id} = JSON.parse(options.body);
      return response({
        correct: answer_id === "a", answer_id, session: {question_count:20, answered_count:1},
        item: {...item, correct_answer: "a", explanation_md: explanation},
      });
    }
    throw new Error("Unexpected API call: " + url);
  };
  const window = {
    frameElement: null,
    matchMedia: () => ({matches: false, addEventListener() {}}),
    addEventListener() {},
    setInterval() {},
  };
  vm.runInNewContext(appSource, {
    document, window, URL, fetch,
    performance: {now: () => 1000},
    crypto: {randomUUID: () => "request-id"},
  }, {filename: "app.js"});

  return {root, start, answerA, answerB, topicButton, startTopic, controls, calls};
}

async function answerQuestion(choice, explanation = "") {
  const app = launchStudy(explanation);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof app.start.onclick, "function");
  await app.start.onclick();
  assert.match(app.root.innerHTML, /¿Qué opción es correcta\?/);
  assert.doesNotMatch(app.root.innerHTML, /Respuesta correcta:/);
  await app[choice].onclick();
  return app.root.innerHTML;
}

test("incorrect test answer reveals the correct option without an explanation", async () => {
  const html = await answerQuestion("answerB");
  assert.match(html, /<h2>Incorrecta<\/h2>/);
  assert.match(html, /¿Qué opción es correcta\?/);
  assert.match(html, /answer-correct/);
  assert.match(html, /answer-wrong/);
  assert.match(html, /Respuesta correcta:/);
  assert.match(html, /<strong>Opción válida<\/strong>/);
});

test("incorrect test answer also retains the explanation", async () => {
  const html = await answerQuestion("answerB", "Por **este motivo**.");
  assert.match(html, /Respuesta correcta:/);
  assert.match(html, /Por <strong>este motivo<\/strong>\./);
});

test("correct test answer keeps its existing feedback", async () => {
  const html = await answerQuestion("answerA", "Bien **hecho**.");
  assert.match(html, /<h2>Correcta<\/h2>/);
  assert.doesNotMatch(html, /Respuesta correcta:/);
  assert.match(html, /Bien <strong>hecho<\/strong>\./);
});


test("back from a topic test pauses and returns to topics rather than dashboard", async () => {
  const app = launchStudy("", {topic:true});
  await new Promise(resolve => setImmediate(resolve));
  await app.topicButton.onclick();
  await app.startTopic.onclick();
  await app.controls.get("back").onclick();
  assert.match(app.root.innerHTML, /Tema 1/);
  assert.ok(app.calls.at(-2).endsWith("/pause"));
  assert.ok(app.calls.at(-1).endsWith("/api/subjects/demo"));
});

test("finishing a topic session shows results and returns to topic picker", async () => {
  const app = launchStudy("", {topic:true});
  await new Promise(resolve => setImmediate(resolve));
  await app.topicButton.onclick();
  await app.startTopic.onclick();
  await app.answerA.onclick();
  await app.controls.get("finish").onclick();
  assert.match(app.root.innerHTML, /Resultados de la sesión/);
  assert.match(app.root.innerHTML, /Volver a los temas/);
  await app.controls.get("home").onclick();
  assert.match(app.root.innerHTML, /Tema 1/);
});
