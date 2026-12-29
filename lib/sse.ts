// Incremental Server-Sent Events parser (WHATWG event-stream rules, trimmed
// to what OpenRouter emits): handles CRLF/CR/LF, comment lines such as
// ": OPENROUTER PROCESSING", multi-line data and frames split across chunks.

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

export interface SseParser {
  /** Feed a decoded text chunk. */
  push: (chunk: string) => void;
  /** Dispatch any complete-but-unterminated event at end of stream. */
  flush: () => void;
}

export function createSseParser(onEvent: (e: SseEvent) => void): SseParser {
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;

  const dispatch = () => {
    if (data.length > 0) onEvent({ event, data: data.join('\n'), id });
    data = [];
    event = undefined;
    id = undefined;
  };

  const processLine = (line: string) => {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return; // comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id') id = value;
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      // Split on any line terminator; keep the trailing partial line buffered.
      // A lone trailing "\r" may be the first half of "\r\n", so hold it back.
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && i === buffer.length - 1) break;
          processLine(buffer.slice(start, i));
          if (ch === '\r' && buffer[i + 1] === '\n') i++;
          start = i + 1;
        }
      }
      buffer = buffer.slice(start);
    },
    flush() {
      if (buffer) {
        processLine(buffer.replace(/\r$/, ''));
        buffer = '';
      }
      dispatch();
    },
  };
}
