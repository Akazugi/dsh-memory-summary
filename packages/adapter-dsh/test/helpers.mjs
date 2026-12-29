// Synthetic Session events for tests. Never contains real user data.

export function userEvent(seq, text, sourceKind = 'user') {
  return {
    seq,
    type: 'user/message',
    data: {
      content: [{ type: 'text', text }],
      source: { kind: sourceKind },
    },
  }
}

export function assistantEvent(seq, text) {
  return {
    seq,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
  }
}

export function turnEndEvent(seq, reasonKind = 'completed', turn = 1) {
  return {
    seq,
    type: 'turn/end',
    data: { turn, reason: { kind: reasonKind } },
  }
}

export function makeSession(id, events = [], headerExtra = {}, viewExtra = {}) {
  const inheritedEventCount = Number.isInteger(viewExtra.inheritedEventCount) && viewExtra.inheritedEventCount >= 0
    ? viewExtra.inheritedEventCount
    : 0
  return {
    id,
    header: { id, cwd: 'C:/synthetic/workspace', ...headerExtra },
    events,
    readonlyView() {
      const sorted = events.slice().sort((a, b) => a.seq - b.seq)
      const seq = Math.max(inheritedEventCount, sorted.length > 0 ? sorted[sorted.length - 1].seq + 1 : 0)
      return {
        seq,
        inheritedEventCount,
        async readEvents(from = 0, to = seq) {
          return sorted.filter((event) => event.seq >= from && event.seq < to)
        },
      }
    },
  }
}

export function appendTurn(session, startSeq, userText, assistantText) {
  session.events.push(
    userEvent(startSeq, userText),
    assistantEvent(startSeq + 1, assistantText),
    turnEndEvent(startSeq + 2),
  )
  return session.events[session.events.length - 1]
}
