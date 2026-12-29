// Pure helpers that turn DSH Session events into one transcript delta.
// Event examples use the public shapes from @deepseek-ai/dsh-session:
//   user/message      -> { source:{kind:'user'}, content:[{type:'text',text}] }
//   assistant/message -> { message:{ content:[{type:'text',text}] } }
// No DSH package import here, so this is testable without a host.

export const DEFAULT_MAX_TRANSCRIPT_CHARS = 16000

export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function charLength(text) {
  return Array.from(text).length
}

/**
 * Extract the dialog printed to the auxiliary model from events with seq > afterSeq.
 * Only genuine human user messages and assistant text are included; injected
 * context, system messages, tool payloads and logs are intentionally omitted.
 * @returns {{text:string,lastSeq:number,userTexts:string[],messageCount:number}}
 */
export function extractTranscriptDelta(
  events,
  { afterSeq = -1, maxChars = DEFAULT_MAX_TRANSCRIPT_CHARS } = {},
) {
  if (!Array.isArray(events)) return { text: '', lastSeq: -1, userTexts: [], messageCount: 0 }

  let lastSeq = -1
  let messageCount = 0
  const lines = []
  const userTexts = []
  const ordered = events
    .filter((event) => event && Number.isInteger(event.seq) && event.seq > afterSeq)
    .slice()
    .sort((a, b) => a.seq - b.seq)

  for (const event of ordered) {
    if (event.seq > lastSeq) lastSeq = event.seq

    if (event.type === 'user/message') {
      const data = event.data
      // Only real human input; systemPrompt.context snapshots and other
      // injected user-role context carry a different source.kind.
      if (!data || data.source?.kind !== 'user') continue
      const text = textOfContent(data.content).trim()
      if (text.length === 0) continue
      userTexts.push(text)
      lines.push(`用户：${text}`)
      messageCount += 1
    } else if (event.type === 'assistant/message') {
      const text = textOfContent(event.data?.message?.content).trim()
      if (text.length === 0) continue
      lines.push(`助手：${text}`)
      messageCount += 1
    }
  }

  let text = lines.join('\n\n')
  if (charLength(text) > maxChars) {
    text = '[更早的内容已省略]\n' + Array.from(text).slice(-maxChars).join('')
  }
  return { text, lastSeq, userTexts, messageCount }
}
