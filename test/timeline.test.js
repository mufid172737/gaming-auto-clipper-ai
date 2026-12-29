import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateProgress,
  mergeDuplicateCandidates,
  planSegments,
  retryableSegments,
  scoreCandidate,
  selectRankedCandidates,
  validateSegmentCandidates
} from "../lib/timeline.js";

test("segments cover the entire timeline and overlap at boundaries", () => {
  const segments = planSegments(901, 300, 30);
  assert.equal(segments[0].start, 0);
  assert.equal(segments.at(-1).end, 901);
  for (let index = 1; index < segments.length; index++) {
    assert.ok(segments[index].start < segments[index - 1].end, "adjacent segments must overlap");
    assert.ok(segments[index].start <= segments[index - 1].end, "there must be no timeline gap");
  }
  assert.equal(segments[0].end, 300);
  assert.equal(segments[1].start, 270);
});

test("multi-hour VOD timelines retain full coverage without a duration cap", () => {
  const duration = 8 * 60 * 60 + 37;
  const segments = planSegments(duration, 300, 30);
  assert.ok(segments.length > 100);
  assert.equal(segments[0].start, 0);
  assert.equal(segments.at(-1).end, duration);
  assert.ok(segments.every(segment => segment.end - segment.start <= 300));
  assert.ok(segments.every((segment, index) => index === 0 || segment.start < segments[index - 1].end));
});

test("segment planner rejects invalid or excessive overlap", () => {
  assert.throws(() => planSegments(0, 300, 30));
  assert.throws(() => planSegments(900, 300, 150));
});

test("candidate scoring weights all seven quality dimensions", () => {
  const perfect = {
    actionIntensity: 100,
    difficultyUniqueness: 100,
    eventClarity: 100,
    tensionPayoff: 100,
    audienceAppeal: 100,
    contextIndependence: 100,
    visualAudioQuality: 100
  };
  assert.equal(scoreCandidate(perfect), 100);
  assert.equal(scoreCandidate({ ...perfect, visualAudioQuality: 0 }), 90);
  assert.equal(scoreCandidate({ ...perfect, eventClarity: undefined }), null);
});

test("candidate timestamps map to the source timeline and out-of-range candidates are rejected", () => {
  const segment = { start: 270, end: 570 };
  const scores = Object.fromEntries([
    "actionIntensity", "difficultyUniqueness", "eventClarity", "tensionPayoff",
    "audienceAppeal", "contextIndependence", "visualAudioQuality"
  ].map(key => [key, 80]));
  const candidates = validateSegmentCandidates([
    { start: 20, end: 40, scores },
    { start: 301, end: 320, scores },
    { start: 50, end: 52, scores },
    { start: 280, end: 330, scores }
  ], segment, 900, "s1");
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].start, 290);
  assert.equal(candidates[0].end, 310);
  assert.equal(candidates[1].end, 570);
});

test("candidate outputs are capped per segment and merged moments stay short-form length", () => {
  const scores = Object.fromEntries([
    "actionIntensity", "difficultyUniqueness", "eventClarity", "tensionPayoff",
    "audienceAppeal", "contextIndependence", "visualAudioQuality"
  ].map(key => [key, 80]));
  const segmentCandidates = Array.from({ length: 10 }, (_, index) => ({
    start: index * 20,
    end: index * 20 + 10,
    scores
  }));
  assert.equal(validateSegmentCandidates(segmentCandidates, { start: 0, end: 300 }, 900, "c").length, 8);
  const merged = mergeDuplicateCandidates([
    { id: "a", start: 0, end: 170, score: 60 },
    { id: "b", start: 20, end: 190, score: 90 }
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].end - merged[0].start, 170);
  assert.equal(merged[0].id, "b");
});

test("overlapping segment candidates merge as one event", () => {
  const merged = mergeDuplicateCandidates([
    { id: "a", start: 290, end: 330, score: 70, title: "Clutch" },
    { id: "b", start: 300, end: 340, score: 85, title: "Team fight" },
    { id: "d", start: 310, end: 350, score: 80, title: "Continued fight" },
    { id: "c", start: 480, end: 510, score: 90, title: "Comeback" }
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].start, 290);
  assert.equal(merged[0].end, 350);
  assert.equal(merged[0].title, "Team fight");
  assert.deepEqual(merged[0].mergedIds, ["a", "b", "d"]);
});

test("global ranking ignores unknown IDs, enforces quality, and orders by score", () => {
  const candidates = [
    { id: "a", start: 1, end: 30, score: 80, title: "One" },
    { id: "b", start: 2, end: 29, score: 75, title: "Two" },
    { id: "c", start: 50, end: 70, score: 70, title: "Three" }
  ];
  const result = selectRankedCandidates([
    { id: "b", score: 88, title: "Best" },
    { id: "c", score: 76, title: "Next" },
    { id: "missing", score: 99 },
    { id: "a", score: 49, title: "Too weak" }
  ], candidates, 5, 55);
  assert.equal(result.length, 2);
  assert.equal(result[0].id, "b");
  assert.equal(result[0].score, 88);
  assert.equal(result[1].id, "c");
  const nonOverlapping = selectRankedCandidates([
    { id: "a", score: 92, title: "Higher" },
    { id: "b", score: 88, title: "Duplicate" }
  ], candidates, 5, 55);
  assert.deepEqual(nonOverlapping.map(candidate => candidate.id), ["a"]);
});

test("progress is based on completed segments and completed renders", () => {
  const job = {
    status: "processing",
    stage: "analyzing",
    segments: [{ status: "completed" }, { status: "pending" }]
  };
  assert.equal(calculateProgress(job), 43);
  job.stage = "rendering";
  job.selectedClips = [{}, {}, {}];
  job.renderedCount = 1;
  assert.equal(calculateProgress(job), 90);
  job.status = "completed";
  assert.equal(calculateProgress(job), 100);
});

test("metadata stage progress depends on completed upload or download phase", () => {
  assert.equal(calculateProgress({ status: "uploaded", stage: "metadata", sourceUrl: null }), 5);
  assert.equal(calculateProgress({ status: "processing", stage: "metadata", sourceUrl: "https://youtube.com/watch?v=abc" }), 9);
  assert.equal(calculateProgress({ status: "processing", stage: "downloading", downloadPercent: 50 }), 5);
});

test("resuming a failed job preserves completed segments and retries unfinished ones", () => {
  const segments = [
    { index: 0, status: "completed", candidateCount: 2 },
    { index: 1, status: "failed", candidateCount: 0 },
    { index: 2, status: "pending", candidateCount: 0 }
  ];
  assert.deepEqual(retryableSegments(segments).map(segment => segment.index), [1, 2]);
  assert.equal(segments[0].candidateCount, 2);
});
