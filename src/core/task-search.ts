import { setImmediate } from 'node:timers/promises';
import type { Store } from './store.js';
import type { TaskCatalogEntry } from './task-catalog.js';

const words = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const filler = new Set(
  (
    '我 我想 我们 想 想要 我记得 记得 好像 需要 要 请 帮 帮忙 帮我 找 找到 找一下 一下 搜 搜索 查找 ' +
    '以前 之前 上次 当时 过去 曾经 之前的 弄 做 做的 做过 写的 做了 过 有 没有 关于 相关 那 这 个 那个 这个 一次 次 ' +
    '任务 会话 对话 的 了 吗 呢 是 和 与 把 将 在 到 从 里 中 给 让 能 可以 怎么 如何 有没有 ' +
    'the a an about for to of i want find me please task conversation'
  ).split(' '),
);
const clean = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();

// Segment the query only. ICU splits names such as 飞书 and technical words like 回调
// into individual characters. Join adjacent single characters before matching.
function queryTerms(phrase: string) {
  const terms = new Set<string>();
  let singles = '';
  function flush() {
    for (let i = 1; i < singles.length; i++) terms.add(singles.slice(i - 1, i + 1));
    singles = '';
  }
  for (const { segment, isWordLike } of words.segment(phrase)) {
    if (
      isWordLike &&
      !filler.has(segment) &&
      /^\p{Script=Han}$/u.test(segment) &&
      segment.length === 1
    ) {
      singles += segment;
      continue;
    }
    flush();
    if (isWordLike && !filler.has(segment) && segment.length > 1) terms.add(segment);
  }
  flush();
  const all = [...terms];
  // Bound the work per message while retaining clues from the end of pasted paragraphs.
  return all.length <= 32
    ? all
    : Array.from({ length: 32 }, (_, i) => all[Math.round((i * (all.length - 1)) / 31)]!);
}

const weights = {
  id: 30,
  objective: 24,
  title: 21,
  user: 16,
  criteria: 12,
  summary: 10,
  assistant: 0,
};
type Source = keyof typeof weights;
interface Hit {
  key: string;
  source: Source;
  score: number;
  snippet: string;
  ranges: [number, number][];
}

function excerpt(value: string, anchor: number, matched: string[]) {
  let start = Math.max(0, anchor - 12);
  if (/[\uDC00-\uDFFF]/.test(value[start] ?? '')) start--;
  let end = Math.min(value.length, start + 68);
  if (/[\uD800-\uDBFF]/.test(value[end - 1] ?? '')) end--;
  const snippet = (start ? '…' : '') + value.slice(start, end) + (end < value.length ? '…' : '');
  const ranges: [number, number][] = [];
  const lower = snippet.toLowerCase();
  for (const term of matched) {
    const pos = lower.indexOf(term);
    if (pos >= 0) ranges.push([pos, pos + term.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  return { snippet, ranges };
}

// Generated task instructions share a long footer. Only search the user's own
// follow-up here. The task title, objective and criteria are searched separately.
function userText(text: string) {
  if (!text.startsWith('任务：') || !text.includes('这是一个独立任务 session')) return text;
  const separator = '\n\n用户本次要求：\n';
  const offset = text.indexOf(separator);
  return offset < 0 ? '' : text.slice(offset + separator.length);
}

export async function searchTasks(
  tasks: Pick<
    TaskCatalogEntry,
    'key' | 'taskId' | 'sessionId' | 'title' | 'objective' | 'criteria' | 'report'
  >[],
  store: Pick<Store, 'searchMessages'> & Partial<Pick<Store, 'ftsMatchSessionIds'>>,
  query: string,
  cancelled = () => false,
) {
  const phrase = clean(query).toLowerCase();
  if (!phrase) return [];
  const idQuery = phrase.replace(/^#+/, '');
  const searchIds = idQuery.length >= 4 && /^[0-9a-f-]+$/i.test(idQuery);
  const terms = queryTerms(phrase);
  const longTerms = terms.filter((term) => [...term].length >= 3);
  // A partial match may be made entirely of short clues, especially in Chinese.
  // Only prefilter when every accepted match must contain an indexed substring.
  const minMatches = Math.max(terms.length > 1 ? 2 : 1, Math.ceil(terms.length * 0.55));
  const anchor = phrase.split(' ').find((part) => [...part].length >= 3);
  const candidates =
    anchor && terms.length - longTerms.length < minMatches
      ? store.ftsMatchSessionIds?.([...new Set([phrase, ...longTerms, anchor])], (text) =>
          clean(text).toLowerCase(),
        )
      : undefined;
  const hits: Hit[] = [];
  let deadline = performance.now() + 10;
  for (const task of tasks) {
    let best: Hit | undefined;
    if (searchIds) {
      const keyId = task.key.replace(/^(?:task|session):/, '');
      for (const id of new Set([task.taskId, task.sessionId, keyId])) {
        if (!id) continue;
        const index = id.toLowerCase().indexOf(idQuery);
        if (index < 0) continue;
        const isTask = id === task.taskId || (id === keyId && task.key.startsWith('task:'));
        const label = isTask ? '任务 ID ' : '会话 ID ';
        const start = label.length + index;
        const score = 120 + weights.id + (index === 0 ? 10 : 0);
        if (!best || score > best.score)
          best = {
            key: task.key,
            source: 'id',
            score,
            snippet: label + id,
            ranges: [[start, start + idQuery.length]],
          };
      }
      if (best) {
        hits.push(best);
        continue;
      }
    }
    function consider(source: Source, input: string) {
      if (!input) return;
      const value = clean(input);
      const lower = value.toLowerCase();
      const exact = lower.indexOf(phrase);
      let score = weights[source];
      let anchor = exact;
      let matched = terms;
      if (exact >= 0) {
        score += 120;
        if (!terms.length || phrase.length <= 32) matched = [phrase];
      } else {
        if (!terms.length) return;
        const positions = terms.map((term) => lower.indexOf(term)).filter((p) => p >= 0);
        const coverage = positions.length / terms.length;
        if (positions.length < minMatches) return;
        positions.sort((a, b) => a - b);
        // Prefer several clues in the same passage to words scattered across a long reply.
        let nearby = 0;
        for (let i = 0, left = 0; i < positions.length; i++) {
          while (positions[i]! - positions[left]! > 42) left++;
          if (i - left + 1 > nearby) {
            nearby = i - left + 1;
            anchor = positions[left]!;
          }
        }
        score += Math.round(80 * coverage + (20 * nearby) / terms.length);
      }
      if (!best || score > best.score)
        best = { key: task.key, source, score, ...excerpt(value, anchor, matched) };
    }
    consider('objective', userText(task.objective));
    consider('title', task.title);
    consider('criteria', task.criteria);
    if (task.report) consider('summary', task.report.summary);
    if (
      task.sessionId &&
      (!candidates || candidates.has(task.sessionId)) &&
      (!best || best.score < 120 + weights.user)
    ) {
      for (const message of store.searchMessages(task.sessionId)) {
        consider(message.type, message.type === 'user' ? userText(message.text) : message.text);
        if (best && best.score >= 120 + weights.user) break;
        if (performance.now() >= deadline) {
          await setImmediate();
          if (cancelled()) return [];
          deadline = performance.now() + 10;
        }
      }
    }
    if (best) hits.push(best);
  }
  return hits.sort((a, b) => b.score - a.score);
}
