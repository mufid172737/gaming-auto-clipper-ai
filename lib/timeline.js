export const SCORE_WEIGHTS = Object.freeze({
  actionIntensity: 0.2,
  difficultyUniqueness: 0.15,
  eventClarity: 0.15,
  tensionPayoff: 0.15,
  audienceAppeal: 0.15,
  contextIndependence: 0.1,
  visualAudioQuality: 0.1
});

export function planSegments(duration, segmentSeconds, overlapSeconds) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Video duration must be positive.");
  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) throw new Error("Segment duration must be positive.");
  if (!Number.isFinite(overlapSeconds) || overlapSeconds < 0 || overlapSeconds >= segmentSeconds / 2) {
    throw new Error("Segment overlap must be non-negative and less than half the segment duration.");
  }

  const segments = [];
  let start = 0;
  while (start < duration) {
    const end = Math.min(duration, start + segmentSeconds);
    segments.push({ index: segments.length, start, end, status: "pending", candidateCount: 0, error: null });
    if (end === duration) break;
    start = end - overlapSeconds;
  }
  return segments;
}

// Gemini diminta memberi waktu absolut untuk URL YouTube; terima juga waktu relatif segmen.
export function toSegmentTime(candidates, start, end) {
  const slack = 1;
  return candidates.map(candidate => {
    const absolute = candidate?.start >= start - slack && candidate?.end <= end + slack;
    return absolute ? { ...candidate, start: candidate.start - start, end: candidate.end - start } : candidate;
  });
}

export function scoreCandidate(scores) {
  let total = 0;
  for (const [dimension, weight] of Object.entries(SCORE_WEIGHTS)) {
    const value = Number(scores?.[dimension]);
    if (!Number.isFinite(value)) return null;
    total += Math.max(0, Math.min(100, value)) * weight;
  }
  return Math.round(total);
}

export function validateSegmentCandidates(candidates, segment, videoDuration, idPrefix) {
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((candidate, index) => {
    if (!candidate || typeof candidate !== "object") return [];
    const start = candidate.start;
    const end = candidate.end;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) return [];
    if (start >= segment.end - segment.start || end <= 0) return [];

    const absoluteStart = Math.max(segment.start, segment.start + start);
    const absoluteEnd = Math.min(segment.end, videoDuration, segment.start + end);
    if (absoluteEnd - absoluteStart < 3 || absoluteEnd - absoluteStart > 180) return [];
    const score = scoreCandidate(candidate.scores);
    if (score === null) return [];

    return [{
      id: `${idPrefix}-${index + 1}`,
      start: absoluteStart,
      end: absoluteEnd,
      category: safeText(candidate.category, "Gameplay"),
      title: safeText(candidate.title, "Momen gameplay"),
      reason: safeText(candidate.reason, ""),
      scores: normalizeScores(candidate.scores),
      score
    }];
  }).slice(0, 8);
}

export function mergeDuplicateCandidates(candidates) {
  const ordered = [...candidates].sort((a, b) => a.start - b.start || b.score - a.score);
  const merged = [];
  for (const candidate of ordered) {
    const duplicateIndexes = [];
    for (let index = 0; index < merged.length; index++) {
      const existing = merged[index];
      const intersection = Math.max(0, Math.min(existing.end, candidate.end) - Math.max(existing.start, candidate.start));
      const shorterDuration = Math.min(existing.end - existing.start, candidate.end - candidate.start);
      if (shorterDuration > 0 && intersection / shorterDuration >= 0.55) duplicateIndexes.push(index);
    }
    if (!duplicateIndexes.length) {
      merged.push({ ...candidate });
      continue;
    }

    const duplicates = duplicateIndexes.map(index => merged[index]);
    const group = [...duplicates, candidate];
    const preferred = group.reduce((best, item) => item.score > best.score ? item : best);
    const start = Math.min(...group.map(item => item.start));
    const end = Math.max(...group.map(item => item.end));
    for (const index of duplicateIndexes.sort((a, b) => b - a)) merged.splice(index, 1);
    merged.push({
      ...preferred,
      start: end - start <= 180 ? start : preferred.start,
      end: end - start <= 180 ? end : preferred.end,
      score: Math.max(...group.map(item => item.score)),
      mergedIds: [...new Set(group.flatMap(item => item.mergedIds || [item.id]))]
    });
  }
  return merged.sort((a, b) => a.start - b.start);
}

export function retryableSegments(segments) {
  return segments.filter(segment => segment.status !== "completed");
}

export function selectRankedCandidates(selections, candidates, count, minimumScore) {
  if (!Array.isArray(selections)) throw new Error("Gemini returned an invalid ranking.");
  const byId = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const seen = new Set();
  const ranked = selections.flatMap(selection => {
    const candidate = byId.get(selection?.id);
    if (!candidate || seen.has(candidate.id)) return [];
    const score = Number(selection.score);
    if (!Number.isFinite(score) || score < minimumScore) return [];
    seen.add(candidate.id);
    return [{
      ...candidate,
      title: safeText(selection.title, candidate.title),
      category: safeText(selection.category, candidate.category),
      reason: safeText(selection.reason, candidate.reason),
      score: Math.round(Math.max(0, Math.min(100, score)))
    }];
  }).sort((a, b) => b.score - a.score);
  const selected = [];
  for (const candidate of ranked) {
    const duplicates = selected.some(existing => {
      const overlap = Math.max(0, Math.min(existing.end, candidate.end) - Math.max(existing.start, candidate.start));
      const shorterDuration = Math.min(existing.end - existing.start, candidate.end - candidate.start);
      return shorterDuration > 0 && overlap / shorterDuration >= 0.55;
    });
    if (duplicates) continue;
    selected.push(candidate);
    if (selected.length === count) break;
  }
  return selected;
}

export function calculateProgress(job) {
  if (job.status === "completed") return 100;
  if (job.stage === "downloading") return Math.min(9, Math.max(1, Math.round(1 + (job.downloadPercent || 0) * 0.08)));
  if (job.stage === "validating") return 1;
  if (job.stage === "metadata") return job.sourceUrl ? 9 : 5;

  const segments = job.segments || [];
  const completeSegments = segments.filter(segment => segment.status === "completed").length;
  if (job.stage === "analyzing") {
    return segments.length ? Math.round(10 + 65 * completeSegments / segments.length) : 10;
  }
  if (job.stage === "ranking") return 75;
  if (job.stage === "selecting") return 85;
  if (job.stage === "rendering") {
    const total = job.selectedClips?.length || 0;
    if (!total) return 85;
    return Math.round(85 + 15 * (job.renderedCount || 0) / total);
  }
  return Math.min(10, Math.max(0, Math.round(job.progress || 0)));
}

function normalizeScores(scores) {
  return Object.fromEntries(Object.keys(SCORE_WEIGHTS).map(key => [key, Math.round(Math.max(0, Math.min(100, Number(scores[key]))))]));
}

function safeText(value, fallback) {
  if (typeof value !== "string") return fallback;
  const result = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 240);
  return result || fallback;
}
