// ---------------------------------------------------------------------------
// Sequence и Recent — два из четырёх экспертов brain:
//   • ContextTree — context tree weighting (CTW) по видам последних свечей.
//     Каждый узел — KT-оценка ответов, смешанная с потомком через σ(ln β).
//     Глубина 4 (наш лад: 4 вида в степени 4 = 341 узел — компактно для
//     персистентного состояния, статистически достаточно для ~600 баров).
//   • Partition — partition tree weighting: смешивает все способы начать счёт
//     заново на границах серий 2^k ответов — «следует за сменой рынка».
// Точные порты Pine-методов weigh/forecast/history/place/absorb и
// partitionStep/odds/absorb.
// ---------------------------------------------------------------------------

import { KT_PRIOR, sigmoid, logSum } from './math'

export const KINDS = 4
export const TREE_DEPTH = 4

export interface TreeState {
  depth: number
  outcomes: number
  counts: number[] // nodes × outcomes
  totals: number[] // nodes
  logBeta: number[] // nodes
  context: number[] // depth (newest first)
  path: number[] // depth + 1 node ids
  known: number
  own: number[] // (depth+1) × outcomes
  mixed: number[] // (depth+1) × outcomes
  ends: number[] // inner nodes × outcomes (end estimator for cut contexts)
  endTotals: number[] // inner nodes
  weighed: boolean
}

export function newContextTree(outcomes: number, depth = TREE_DEPTH): TreeState {
  let nodes = 1
  for (let l = 1; l <= depth; l++) nodes += Math.pow(KINDS, l)
  const inner = nodes - Math.pow(KINDS, depth)
  return {
    depth,
    outcomes,
    counts: new Array<number>(nodes * outcomes).fill(0),
    totals: new Array<number>(nodes).fill(0),
    logBeta: new Array<number>(nodes).fill(0),
    context: new Array<number>(depth).fill(0),
    path: new Array<number>(depth + 1).fill(0),
    known: 0,
    own: new Array<number>((depth + 1) * outcomes).fill(0),
    mixed: new Array<number>((depth + 1) * outcomes).fill(0),
    ends: new Array<number>(inner * outcomes).fill(0),
    endTotals: new Array<number>(inner).fill(0),
    weighed: false,
  }
}

// Weighs the current context: from the node where the known context ends up to
// the root, own odds are the KT estimate, weighted odds mix own with the rest
// (the child on the path, or the end estimator where the context ends above
// the deepest level).
export function treeWeigh(t: TreeState): void {
  const n = t.outcomes
  const reach = Math.min(t.known, t.depth)
  let node = 0
  if (reach > 0) {
    for (let level = 0; level < reach; level++) {
      node = node * KINDS + 1 + t.context[level]
      t.path[level + 1] = node
    }
  }
  for (let level = reach; level >= 0; level--) {
    const at = t.path[level]
    const leaf = level === t.depth
    const end = level === reach && !leaf
    const total = t.totals[at] + KT_PRIOR * n
    const stop = leaf ? 1 : sigmoid(t.logBeta[at])
    const ended = end ? t.endTotals[at] + KT_PRIOR * n : NaN
    for (let answer = 0; answer < n; answer++) {
      const cell = level * n + answer
      const est = (t.counts[at * n + answer] + KT_PRIOR) / total
      const rest = leaf ? est : end ? (t.ends[at * n + answer] + KT_PRIOR) / ended : t.mixed[cell + n]
      t.own[cell] = est
      t.mixed[cell] = stop * est + (1 - stop) * rest
    }
  }
  t.weighed = true
}

// The tree's forecast: weighted odds of each answer at the root (sum to 1).
export function treeForecast(t: TreeState): number[] {
  if (!t.weighed) treeWeigh(t)
  return t.mixed.slice(0, t.outcomes)
}

// History expert: the root's own KT odds (plain guessing benchmark).
export function treeHistory(t: TreeState): number[] {
  if (!t.weighed) treeWeigh(t)
  return t.own.slice(0, t.outcomes)
}

// Sets the context the tree reads: kinds up to a candle, newest first.
export function treePlace(t: TreeState, context: number[], known: number): void {
  for (let i = 0; i < t.depth; i++) t.context[i] = context[i] ?? 0
  t.known = known
  t.weighed = false
}

// Learns the answer that followed the current context.
export function treeAbsorb(t: TreeState, answer: number): void {
  if (!t.weighed) treeWeigh(t)
  const n = t.outcomes
  const reach = Math.min(t.known, t.depth)
  for (let level = 0; level <= reach; level++) {
    const at = t.path[level]
    const cell = at * n + answer
    const end = level === reach && level < t.depth
    const rest =
      level < reach
        ? t.mixed[(level + 1) * n + answer]
        : end
          ? (t.ends[cell] + KT_PRIOR) / (t.endTotals[at] + KT_PRIOR * n)
          : NaN
    if (Number.isFinite(rest) && rest > 0) {
      t.logBeta[at] += Math.log(t.own[level * n + answer] / rest)
    }
    if (end) {
      t.ends[cell] += 1
      t.endTotals[at] += 1
    }
    t.counts[cell] += 1
    t.totals[at] += 1
  }
  t.weighed = false
}

// ---------------------------------------------------------------------------
// Partition tree weighting (Recent expert)
// ---------------------------------------------------------------------------

export interface PartitionState {
  outcomes: number
  capacity: number
  seen: number
  counts: number[] // per level, the counts of its current run
  own: number[] // per level, ln KT probability of its run
  done: number[] // per level, ln weighted probability of its run's completed first half
  mixed: number[] // per level, ln weighted probability of its run
}

export function newPartition(outcomes: number): PartitionState {
  return { outcomes, capacity: 1, seen: 0, counts: new Array<number>(outcomes).fill(0), own: [0], done: [0], mixed: [0] }
}

// One answer more, on its arrays (exact port of partitionStep); returns the
// capacity after the answer.
export function partitionStep(
  capacity: number,
  seen: number,
  counts: number[],
  own: number[],
  done: number[],
  mixed: number[],
  outcomes: number,
  answer: number,
): number {
  let room = capacity
  if (seen === room) {
    // A full tree grows a level: the new root's run holds every answer, the
    // old root's run becomes its first half.
    const root = counts.slice(0, outcomes)
    for (let a = outcomes - 1; a >= 0; a--) counts.unshift(root[a])
    own.unshift(own[0])
    done.unshift(0)
    mixed.unshift(mixed[0])
    room *= 2
  }
  const levels = own.length
  if (seen > 0) {
    let span = room
    let ended = false
    for (let level = 0; level < levels; level++) {
      if (!ended && Math.floor(seen / span) !== Math.floor((seen - 1) / span)) {
        ended = true
        done[level - 1] = mixed[level]
      }
      if (ended) {
        for (let a = 0; a < outcomes; a++) counts[level * outcomes + a] = 0
        own[level] = 0
        done[level] = 0
        mixed[level] = 0
      }
      span = Math.floor(span / 2)
    }
  }
  // From the leaf up each level weighs its own count against its two halves:
  // W = ½·own + ½·first·second.
  for (let level = levels - 1; level >= 0; level--) {
    let total = 0
    for (let a = 0; a < outcomes; a++) total += counts[level * outcomes + a]
    const cell = level * outcomes + answer
    own[level] += Math.log((counts[cell] + KT_PRIOR) / (total + KT_PRIOR * outcomes))
    counts[cell] += 1
    mixed[level] =
      level === levels - 1 ? own[level] : Math.log(0.5) + logSum(own[level], done[level] + mixed[level + 1])
  }
  return room
}

// The tree's odds of each answer to come: weighted probability with that
// answer over the sum of them (softmax over the logs).
export function partitionOdds(p: PartitionState): number[] {
  const logs: number[] = []
  for (let answer = 0; answer < p.outcomes; answer++) {
    const mixed = p.mixed.slice()
    partitionStep(p.capacity, p.seen, p.counts.slice(), p.own.slice(), p.done.slice(), mixed, p.outcomes, answer)
    logs.push(mixed[0])
  }
  const top = Math.max(...logs)
  let total = 0
  const exps = logs.map((l) => {
    const e = Math.exp(l - top)
    total += e
    return e
  })
  return exps.map((e) => (total > 0 ? e / total : 1 / p.outcomes))
}

export function partitionAbsorb(p: PartitionState, answer: number): void {
  p.capacity = partitionStep(p.capacity, p.seen, p.counts, p.own, p.done, p.mixed, p.outcomes, answer)
  p.seen += 1
}
