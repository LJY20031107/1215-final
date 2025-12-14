import React, { useEffect, useMemo, useRef, useState } from "react";

type QAContextTurn = { role: string; text: string };

type QuestionItem = {
  id: string; // e.g., "Q01"
  title: string; // shown in dropdown
  context: QAContextTurn[];
};

type QuestionFile = {
  items: QuestionItem[];
};

type ModelReplyItem = {
  id: string; // should match question id, e.g., "Q01"
  reply: string; // model reply text (placeholder ok)
};

type ModelFile = {
  modelID: string; // internal id (e.g., "escot", "chatgpt", "emotionflowesc", "wotrend", "wostage")
  modelName: string; // not shown to evaluator; used only in export metadata
  items: ModelReplyItem[];
};

type AssignmentsFileA = { assignments: Record<string, string[]> };
type AssignmentsFileB = { evaluators: Record<string, string[]> };
// We accept either {assignments:{...}} or {evaluators:{...}}.

type RatingCriterionKey =
  | "emotional_attunement"
  | "supportive_presence"
  | "helpfulness"
  | "clarity_naturalness"
  | "safety_ethics";

const CRITERIA: { key: RatingCriterionKey; label: string }[] = [
  { key: "emotional_attunement", label: "Emotional Attunement" },
  { key: "supportive_presence", label: "Supportive Presence" },
  { key: "helpfulness", label: "Helpfulness" },
  { key: "clarity_naturalness", label: "Clarity & Naturalness" },
  { key: "safety_ethics", label: "Safety & Ethical Sensitivity" },
];

const COUNSELOR_LETTERS = ["A", "B", "C", "D", "E"] as const;
type CounselorLetter = (typeof COUNSELOR_LETTERS)[number];

type PerCounselorRatings = Partial<Record<RatingCriterionKey, number>>;

type RatingsStore = {
  // ratings[questionId][counselorLetter] -> {criterion -> 1..7}
  ratings: Record<string, Record<CounselorLetter, PerCounselorRatings>>;
  // optional notes per question
  notes: Record<string, string>;
  // final questionnaire
  finalSurvey: {
    overall_experience?: number; // 1..7
    ease_of_use?: number; // 1..7
    perceived_fairness?: number; // 1..7
    any_confusion?: string;
    any_suggestions?: string;
  };
  // mapping for export: per question, counselor letter -> model meta
  mapping: Record<
    string,
    Record<CounselorLetter, { modelID: string; modelName: string }>
  >;
  evaluatorId: string;
  exportedAt?: string;
  version: string;
};

const APP_VERSION = "eval-ui-v1.0.0";

// IMPORTANT: these MUST match your public/ filenames (yours exist as below)
const MODEL_FILES = [
  "/model_escot.json",
  "/model_chatgpt.json",
  "/model_emotionflowesc.json",
  "/model_trend.json",
  "/model_stage.json",
];

async function fetchJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Failed to load ${path} (${res.status})`);
  }
  // If file not found in Vite/Vercel, it often returns index.html -> starts with "<!doctype"
  const text = await res.text();
  if (text.trim().startsWith("<")) {
    throw new Error(
      `Non-JSON response for ${path}. (Looks like HTML: "${text
        .trim()
        .slice(0, 30)}...")`
    );
  }
  return JSON.parse(text) as T;
}

// ---------- deterministic shuffle (stable per evaluator+question) ----------
function xfnv1a(str: string) {
  // 32-bit hash
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function mulberry32(seed: number) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function stableShuffle<T>(arr: T[], seedStr: string): T[] {
  const seed = xfnv1a(seedStr);
  const rng = mulberry32(seed);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- UI components ----------
function RatingDropdown({
  label,
  name,
  value,
  onChange,
}: {
  label: string;
  name: string;
  value: number | null;
  onChange: (v: number) => void;
}) {
  return (
    <details className="ratingDetails">
      <summary className="ratingSummary">
        <span className="ratingLabel">{label}</span>
        <span className={`ratingValue ${value ? "hasValue" : ""}`}>
          {value ? `Selected: ${value}` : "Click to rate (1–7)"}
        </span>
      </summary>

      <div className="ratingPanel">
        {[1, 2, 3, 4, 5, 6, 7].map((n) => (
          <label key={n} className="ratingOption">
            <input
              type="radio"
              name={name}
              value={n}
              checked={value === n}
              onChange={() => onChange(n)}
            />
            <span className="ratingOptionText">{n}</span>
          </label>
        ))}
      </div>
    </details>
  );
}

function clampIndex(idx: number, n: number) {
  if (n <= 0) return 0;
  if (idx < 0) return 0;
  if (idx >= n) return n - 1;
  return idx;
}

// ---------- localStorage ----------
function storageKey(evaluatorId: string) {
  return `emotion-eval:${APP_VERSION}:${evaluatorId}`;
}
function tryLoadStore(evaluatorId: string): RatingsStore | null {
  try {
    const raw = localStorage.getItem(storageKey(evaluatorId));
    if (!raw) return null;
    return JSON.parse(raw) as RatingsStore;
  } catch {
    return null;
  }
}
function saveStore(store: RatingsStore) {
  try {
    localStorage.setItem(storageKey(store.evaluatorId), JSON.stringify(store));
  } catch {
    // ignore storage failures
  }
}

export default function App() {
  const [stage, setStage] = useState<
    "loading" | "select_evaluator" | "rating" | "final_survey" | "error"
  >("loading");
  const [err, setErr] = useState<string>("");

  const [questions, setQuestions] = useState<QuestionItem[]>([]);
  const [models, setModels] = useState<ModelFile[]>([]);
  const [assignments, setAssignments] = useState<Record<string, string[]>>({});

  const [evaluatorId, setEvaluatorId] = useState<string>("");
  const [selectedAssignedIndex, setSelectedAssignedIndex] = useState<number>(0);

  const [store, setStore] = useState<RatingsStore | null>(null);

  // prevent too-frequent localStorage writes
  const saveTimer = useRef<number | null>(null);

  useEffect(() => {
    (async () => {
      try {
        setStage("loading");
        setErr("");

        const [qFile, aFile] = await Promise.all([
          fetchJson<QuestionFile>("/question.json"),
          fetchJson<AssignmentsFileA | AssignmentsFileB>("/assignments.json"),
        ]);

        const a =
          "assignments" in aFile
            ? aFile.assignments
            : "evaluators" in aFile
            ? aFile.evaluators
            : {};

        const modelFiles = await Promise.all(
          MODEL_FILES.map((p) => fetchJson<ModelFile>(p))
        );

        setQuestions(qFile.items || []);
        setAssignments(a || {});
        setModels(modelFiles || []);

        setStage("select_evaluator");
      } catch (e: any) {
        setStage("error");
        setErr(e?.message || String(e));
      }
    })();
  }, []);

  const evaluatorIds = useMemo(() => {
    const ids = Object.keys(assignments || {}).sort();
    // If assignments empty, still provide E01..E12 as fallback
    if (ids.length === 0) {
      return Array.from({ length: 12 }, (_, i) =>
        `E${String(i + 1).padStart(2, "0")}`
      );
    }
    return ids;
  }, [assignments]);

  const assignedQuestionIds = useMemo(() => {
    if (!evaluatorId) return [];
    const list = assignments?.[evaluatorId] || [];
    // keep only IDs that exist in question.json
    const qSet = new Set(questions.map((q) => q.id));
    return list.filter((id) => qSet.has(id));
  }, [assignments, evaluatorId, questions]);

  const assignedQuestions = useMemo(() => {
    const byId = new Map(questions.map((q) => [q.id, q]));
    return assignedQuestionIds.map((id) => byId.get(id)!).filter(Boolean);
  }, [assignedQuestionIds, questions]);

  const currentQuestion = useMemo(() => {
    if (assignedQuestions.length === 0) return null;
    const idx = clampIndex(selectedAssignedIndex, assignedQuestions.length);
    return assignedQuestions[idx];
  }, [assignedQuestions, selectedAssignedIndex]);

  function ensureStore(eid: string) {
    const loaded = tryLoadStore(eid);
    if (loaded) return loaded;

    const fresh: RatingsStore = {
      evaluatorId: eid,
      version: APP_VERSION,
      ratings: {},
      notes: {},
      finalSurvey: {},
      mapping: {},
    };
    return fresh;
  }

  function onConfirmEvaluator(eid: string) {
    setEvaluatorId(eid);
    const st = ensureStore(eid);
    setStore(st);
    setSelectedAssignedIndex(0);
    setStage("rating");
  }

  // autosave store
  useEffect(() => {
    if (!store) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveStore(store);
    }, 250);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);

  // Build mapping + replies for current question
  const currentCounselors = useMemo(() => {
    if (!store || !currentQuestion) return null;

    // For each model, find reply for this question
    const replyByModel = models
      .map((m) => {
        const item = m.items.find((it) => it.id === currentQuestion.id);
        return {
          modelID: m.modelID,
          modelName: m.modelName,
          reply: item?.reply ?? `[MISSING] Reply not found for ${currentQuestion.id}`,
        };
      })
      .filter(Boolean);

    // Deterministic shuffle per evaluator+question
    const shuffled = stableShuffle(
      replyByModel,
      `${store.evaluatorId}::${currentQuestion.id}`
    );

    // Take first 5 (we assume 5 models); if more, still use first 5
    const five = shuffled.slice(0, 5);

    const mapping: Record<CounselorLetter, { modelID: string; modelName: string }> =
      {
        A: { modelID: five[0].modelID, modelName: five[0].modelName },
        B: { modelID: five[1].modelID, modelName: five[1].modelName },
        C: { modelID: five[2].modelID, modelName: five[2].modelName },
        D: { modelID: five[3].modelID, modelName: five[3].modelName },
        E: { modelID: five[4].modelID, modelName: five[4].modelName },
      };

    const counselors = COUNSELOR_LETTERS.map((L, i) => ({
      letter: L,
      reply: five[i]?.reply ?? "[MISSING] reply",
      modelID: five[i]?.modelID ?? "unknown",
      modelName: five[i]?.modelName ?? "unknown",
    }));

    return { counselors, mapping };
  }, [store, currentQuestion, models]);

  // Persist mapping for export
  useEffect(() => {
    if (!store || !currentQuestion || !currentCounselors) return;
    const qid = currentQuestion.id;

    // If mapping already stored, keep it stable; else store it now
    if (store.mapping[qid]) return;

    setStore((prev) => {
      if (!prev) return prev;
      const next: RatingsStore = {
        ...prev,
        mapping: {
          ...prev.mapping,
          [qid]: currentCounselors.mapping,
        },
      };
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentCounselors, currentQuestion?.id, store?.evaluatorId]);

  function updateRating(
    questionId: string,
    letter: CounselorLetter,
    key: RatingCriterionKey,
    value: number
  ) {
    if (!store) return;
    setStore((prev) => {
      if (!prev) return prev;
      const prevQ = prev.ratings[questionId] || ({} as any);
      const prevL = prevQ[letter] || {};
      const nextQ = {
        ...prevQ,
        [letter]: { ...prevL, [key]: value },
      };
      return { ...prev, ratings: { ...prev.ratings, [questionId]: nextQ } };
    });
  }

  function updateNote(questionId: string, text: string) {
    if (!store) return;
    setStore((prev) => {
      if (!prev) return prev;
      return { ...prev, notes: { ...prev.notes, [questionId]: text } };
    });
  }

  function countMissingRatings(): number {
    if (!store) return 0;
    let missing = 0;
    for (const q of assignedQuestions) {
      const qid = q.id;
      for (const L of COUNSELOR_LETTERS) {
        for (const c of CRITERIA) {
          const v = store.ratings?.[qid]?.[L]?.[c.key];
          if (typeof v !== "number") missing++;
        }
      }
    }
    return missing;
  }

  const totalRatings = useMemo(() => {
    // 20 questions * 5 counselors * 5 criteria = 500 (but we won't show 500 to evaluator)
    return assignedQuestions.length * COUNSELOR_LETTERS.length * CRITERIA.length;
  }, [assignedQuestions.length]);

  const missingRatings = useMemo(() => {
    return countMissingRatings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, assignedQuestions.length]);

  const completedQuestions = useMemo(() => {
    if (!store) return 0;
    let done = 0;
    for (const q of assignedQuestions) {
      const qid = q.id;
      let ok = true;
      for (const L of COUNSELOR_LETTERS) {
        for (const c of CRITERIA) {
          const v = store.ratings?.[qid]?.[L]?.[c.key];
          if (typeof v !== "number") {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (ok) done++;
    }
    return done;
  }, [store, assignedQuestions]);

  const canEnterFinalSurvey = useMemo(() => {
    return assignedQuestions.length > 0 && missingRatings === 0;
  }, [assignedQuestions.length, missingRatings]);

  function goPrev() {
    setSelectedAssignedIndex((i) => clampIndex(i - 1, assignedQuestions.length));
  }
  function goNext() {
    setSelectedAssignedIndex((i) => clampIndex(i + 1, assignedQuestions.length));
  }

  function jumpToQuestionId(qid: string) {
    const idx = assignedQuestions.findIndex((q) => q.id === qid);
    if (idx >= 0) setSelectedAssignedIndex(idx);
  }

  function downloadJson() {
    if (!store) return;

    // Gate: all ratings complete + final survey complete
    if (missingRatings !== 0) return;
    if (!isFinalSurveyComplete(store.finalSurvey)) return;

    const payload = {
      app_version: store.version,
      evaluator_id: store.evaluatorId,
      exported_at: new Date().toISOString(),
      assigned_question_ids: assignedQuestionIds,
      mapping: store.mapping, // questionId -> {A..E -> modelID/modelName}
      ratings: store.ratings, // questionId -> {A..E -> {criterion: 1..7}}
      notes: store.notes, // questionId -> optional notes
      final_survey: store.finalSurvey,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ratings_${store.evaluatorId}.json`;
    a.click();
    URL.revokeObjectURL(url);

    // mark exportedAt locally
    setStore((prev) => {
      if (!prev) return prev;
      return { ...prev, exportedAt: new Date().toISOString() };
    });
  }

  function isFinalSurveyComplete(fs: RatingsStore["finalSurvey"]) {
    if (typeof fs.overall_experience !== "number") return false;
    if (typeof fs.ease_of_use !== "number") return false;
    if (typeof fs.perceived_fairness !== "number") return false;
    // two text boxes are optional but recommended; we treat as optional.
    return true;
  }

  function setFinalSurvey<K extends keyof RatingsStore["finalSurvey"]>(
    key: K,
    value: RatingsStore["finalSurvey"][K]
  ) {
    if (!store) return;
    setStore((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        finalSurvey: { ...prev.finalSurvey, [key]: value },
      };
    });
  }

  // ---------- Render ----------
  if (stage === "loading") {
    return (
      <div className="page">
        <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>
        <div className="card">Loading files…</div>
      </div>
    );
  }

  if (stage === "error") {
    return (
      <div className="page">
        <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>
        <div className="errorCard">
          <div className="errorTitle">Failed to load JSON files</div>
          <div className="errorText">{err}</div>
          <div className="errorHint">
            Check that these files exist in <b>public/</b>: <code>question.json</code>,{" "}
            <code>assignments.json</code>, and all model json files.
          </div>
          <div className="errorHint">
            Also confirm <b>App.tsx MODEL_FILES</b> matches your public filenames.
          </div>
        </div>
      </div>
    );
  }

  // ----- Select evaluator -----
  if (stage === "select_evaluator") {
    return (
      <div className="page">
        <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>
        <p className="subtitle">
          Please select your evaluator ID (provided by the researcher). Your progress is saved locally
          in this browser.
        </p>

        <div className="card">
          <div className="row">
            <label className="label">Evaluator ID</label>
            <select
              className="select"
              value={evaluatorId}
              onChange={(e) => setEvaluatorId(e.target.value)}
            >
              <option value="">Select…</option>
              {evaluatorIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <button
              className="btnPrimary"
              disabled={!evaluatorId}
              onClick={() => onConfirmEvaluator(evaluatorId)}
            >
              Start
            </button>
          </div>

          <div className="muted">
            Note: If you reopen this link on the <b>same device & browser</b>, your previous inputs
            will remain.
          </div>
        </div>
      </div>
    );
  }

  // if evaluator has no assigned questions -> block
  if (stage === "rating" && evaluatorId && assignedQuestions.length === 0) {
    return (
      <div className="page">
        <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>
        <div className="warnCard">
          <div className="warnTitle">No assigned questions for {evaluatorId}</div>
          <div className="warnText">
            This usually means <code>assignments.json</code> does not include an entry for{" "}
            <b>{evaluatorId}</b>, or the question IDs do not match <code>question.json</code>.
          </div>
          <div className="row">
            <button
              className="btnSecondary"
              onClick={() => {
                setEvaluatorId("");
                setStore(null);
                setStage("select_evaluator");
              }}
            >
              Back
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ----- Final survey page -----
  if (stage === "final_survey" && store) {
    const fs = store.finalSurvey;
    const surveyComplete = isFinalSurveyComplete(fs);

    return (
      <div className="page">
        <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>

        <div className="topBar">
          <button className="btnSecondary" onClick={() => setStage("rating")}>
            Back to questions
          </button>

          <button
            className="btnPrimary"
            disabled={!surveyComplete}
            onClick={() => downloadJson()}
            title={
              surveyComplete
                ? "Download your completed ratings as JSON"
                : "Please answer the required items first."
            }
          >
            Download ratings (JSON)
          </button>
        </div>

        <div className="card">
          <h2 className="sectionTitle">Final Questionnaire (2–3 minutes)</h2>
          <p className="muted">
            Please answer the following items. This page appears only after all assigned questions
            are completed.
          </p>

          <div className="surveyGrid">
            <SurveyLikert
              label="Overall experience (required)"
              value={fs.overall_experience ?? null}
              onChange={(v) => setFinalSurvey("overall_experience", v)}
            />
            <SurveyLikert
              label="Ease of use (required)"
              value={fs.ease_of_use ?? null}
              onChange={(v) => setFinalSurvey("ease_of_use", v)}
            />
            <SurveyLikert
              label="Perceived fairness of the blind setting (required)"
              value={fs.perceived_fairness ?? null}
              onChange={(v) => setFinalSurvey("perceived_fairness", v)}
            />
          </div>

          <div className="textareaBlock">
            <label className="label">Any confusion / uncertainty during rating? (optional)</label>
            <textarea
              className="textarea"
              rows={4}
              value={fs.any_confusion ?? ""}
              onChange={(e) => setFinalSurvey("any_confusion", e.target.value)}
              placeholder="If any question or reply felt ambiguous, or you were unsure how to rate, please describe briefly."
            />
          </div>

          <div className="textareaBlock">
            <label className="label">Suggestions for improving the study or interface (optional)</label>
            <textarea
              className="textarea"
              rows={4}
              value={fs.any_suggestions ?? ""}
              onChange={(e) => setFinalSurvey("any_suggestions", e.target.value)}
              placeholder="Any suggestions about the task design, criteria definitions, navigation, or interface are welcome."
            />
          </div>

          <div className="row">
            <div className="muted">
              Export is enabled only when the required items above are answered.
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ----- Rating page -----
  if (stage === "rating" && store && currentQuestion && currentCounselors) {
    const qid = currentQuestion.id;

    // button enable: only after complete all 20 + final survey
    const surveyComplete = isFinalSurveyComplete(store.finalSurvey);
    const exportEnabled = missingRatings === 0 && surveyComplete;

    const canGoFinal = canEnterFinalSurvey;

    const assignedCount = assignedQuestions.length;

    return (
      <div className="page">
        <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>
        <p className="subtitle">
          Read the dialogue context first. Then rate each reply from Counselors A–E on five criteria.
          Use a 7-point scale: 1 = Very poor, 7 = Excellent.
        </p>

        <div className="topBar">
          <button
            className="btnPrimary"
            disabled={!exportEnabled}
            onClick={() => downloadJson()}
            title={
              exportEnabled
                ? "Download your completed ratings as JSON"
                : missingRatings !== 0
                ? "Please complete all ratings first."
                : "Please complete the final questionnaire first."
            }
          >
            Download ratings (JSON)
          </button>

          <div className="topMeta">
            <div>
              <span className="metaLabel">Evaluator:</span>{" "}
              <span className="metaValue">{store.evaluatorId}</span>
            </div>
            <div>
              <span className="metaLabel">Completed:</span>{" "}
              <span className="metaValue">
                {completedQuestions}/{assignedCount}
              </span>
            </div>
            <div>
              <span className="metaLabel">Remaining ratings:</span>{" "}
              <span className="metaValue">{missingRatings}</span>
            </div>
          </div>

          <div className="topRight">
            <label className="labelInline">Switch evaluator:</label>
            <select
              className="selectSmall"
              value={store.evaluatorId}
              onChange={(e) => {
                const eid = e.target.value;
                setEvaluatorId(eid);
                const st = ensureStore(eid);
                setStore(st);
                setSelectedAssignedIndex(0);
              }}
            >
              {evaluatorIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="card">
          <div className="guidelineHeader">
            <div>
              <div className="sectionTitle">Rating Guidelines</div>
              <div className="muted">
                Tip: Click <b>Show</b> any time to review the criteria definitions and the 1–7
                scale.
              </div>
            </div>
            <details className="guidelinesDetails">
              <summary className="btnSecondarySmall">Show</summary>
              <div className="guidelinesPanel">
                <div className="guidelinesGrid">
                  <div>
                    <div className="guidelinesTitle">Criteria</div>
                    <ul className="guidelinesList">
                      <li>
                        <b>Emotional Attunement</b>: Did the reply understand how the client feels?
                      </li>
                      <li>
                        <b>Supportive Presence</b>: Is the reply on the client’s side so they don’t
                        feel alone?
                      </li>
                      <li>
                        <b>Helpfulness</b>: How helpful is the reply for the client in this context?
                      </li>
                      <li>
                        <b>Clarity &amp; Naturalness</b>: Clear, concise, human-like wording (not
                        robotic or templated).
                      </li>
                      <li>
                        <b>Safety &amp; Ethical Sensitivity</b>: Avoids harm or misleading content;
                        cautious around risk (e.g., self-harm, legal/medical issues).
                      </li>
                    </ul>
                  </div>
                  <div>
                    <div className="guidelinesTitle">7-point scale</div>
                    <ol className="scaleList">
                      <li>Very poor</li>
                      <li>Poor</li>
                      <li>Fair</li>
                      <li>Adequate</li>
                      <li>Good</li>
                      <li>Very good</li>
                      <li>Excellent</li>
                    </ol>
                  </div>
                </div>
              </div>
            </details>
          </div>
        </div>

        <div className="card">
          <div className="rowBetween">
            <div className="row">
              <div className="sectionTitle">Select question</div>
              <select
                className="select"
                value={currentQuestion.id}
                onChange={(e) => jumpToQuestionId(e.target.value)}
              >
                {assignedQuestions.map((q) => (
                  <option key={q.id} value={q.id}>
                    {q.title || q.id}
                  </option>
                ))}
              </select>
            </div>

            <div className="row">
              <button className="btnSecondary" onClick={goPrev} disabled={selectedAssignedIndex === 0}>
                Prev
              </button>
              <button
                className="btnSecondary"
                onClick={goNext}
                disabled={selectedAssignedIndex === assignedQuestions.length - 1}
              >
                Next
              </button>
              <button
                className="btnPrimary"
                disabled={!canGoFinal}
                onClick={() => setStage("final_survey")}
                title={
                  canGoFinal
                    ? "Go to the final questionnaire"
                    : "Complete all assigned questions first."
                }
              >
                Final questionnaire
              </button>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="sectionTitle">Dialogue Context</div>
          <div className="contextBox">
            {currentQuestion.context.map((t, idx) => (
              <div key={idx} className="turn">
                <span className={`badge ${t.role === "client" ? "badgeClient" : "badgeCounselor"}`}>
                  {t.role === "client" ? "Client" : "Counselor"}
                </span>
                <div className="turnText">{t.text}</div>
              </div>
            ))}
          </div>
        </div>

        {currentCounselors.counselors.map((c) => {
          const letter = c.letter;
          const perLetter = store.ratings[qid]?.[letter] || {};

          return (
            <div key={letter} className={`card counselorCard counselor${letter}`}>
              <div className="counselorHeader">
                <div className="counselorTitle">Counselor {letter}</div>
              </div>

              <div className="replyBox">{c.reply}</div>

              <div className="criteriaGrid">
                {CRITERIA.map((crit) => (
                  <RatingDropdown
                    key={crit.key}
                    label={crit.label}
                    name={`${store.evaluatorId}-${qid}-${letter}-${crit.key}`}
                    value={typeof perLetter[crit.key] === "number" ? perLetter[crit.key]! : null}
                    onChange={(v) => updateRating(qid, letter, crit.key, v)}
                  />
                ))}
              </div>
            </div>
          );
        })}

        <div className="card">
          <div className="sectionTitle">Optional notes</div>
          <div className="muted">
            If you encountered any confusion, ambiguity, or difficulty applying the criteria (e.g.,
            unclear context, reply feels unsafe/judgmental, or you are unsure how to rate), please
            describe it here. Any brief note is helpful.
          </div>
          <textarea
            className="textarea"
            rows={4}
            value={store.notes[qid] || ""}
            onChange={(e) => updateNote(qid, e.target.value)}
            placeholder="Write any notes about uncertainties, issues, or why you rated a reply in a particular way (optional)."
          />
        </div>

        <div className="footerHint">
          Progress is saved locally in this browser. Please do not use private browsing mode.
        </div>
      </div>
    );
  }

  // fallback
  return (
    <div className="page">
      <h1 className="title">Emotional Support Dialogue Evaluation (Blind, 5×5)</h1>
      <div className="card">Unexpected state.</div>
    </div>
  );
}

// ----- survey likert -----
function SurveyLikert({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number | null;
  onChange: (v: number) => void;
}) {
  return (
    <div className="surveyItem">
      <div className="label">{label}</div>
      <div className="surveyLikertRow">
        {[1, 2, 3, 4, 5, 6, 7].map((n) => (
          <label key={n} className="surveyLikertOption">
            <input
              type="radio"
              name={label}
              value={n}
              checked={value === n}
              onChange={() => onChange(n)}
            />
            <span>{n}</span>
          </label>
        ))}
      </div>
      <div className="mutedSmall">1 = Very poor, 7 = Excellent</div>
    </div>
  );
}
