import { randomUUID } from 'node:crypto';
import { args, log, out, onLine, sleep, outSplit } from './fake-common.mjs';

if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: process.env.FAKE_AUTH ?? 'claude.ai', apiProvider: 'firstParty', email: 'kisi@example.com' }));
  process.exit(0);
}
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const sessionId = flag('--resume') ?? randomUUID();
const schema = flag('--json-schema');
log({ event: 'spawn', args, apiKey: process.env.ANTHROPIC_API_KEY ?? null });
process.stdin.on('end', () => process.exit(0));

const emit = (obj) => out({ session_id: sessionId, ...obj });
const delta = (text) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const result = (extra) => emit({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 }, ...extra });
let stubborn = false;

onLine(async (msg) => {
  if (msg.type === 'control_request') {
    log({ event: 'interrupt' });
    if (!stubborn) result({ subtype: 'error_during_execution', is_error: true });
    return;
  }
  const prompt = msg.message.content;
  log({ event: 'user', prompt, sessionId });
  if (prompt === 'CRASH') process.exit(3);
  if (prompt === 'LOST') return result({ subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: x'] });
  emit({ type: 'system', subtype: 'init' });
  if (prompt === 'HANG' || prompt === 'STUBBORN') {
    stubborn = prompt === 'STUBBORN';
    if (stubborn) {
      process.on('SIGTERM', () => {});
      process.stdin.removeAllListeners('end');
      setInterval(() => {}, 1000);
    }
    emit(delta('bekle'));
    return;
  }
  if (prompt === 'GARBAGE') {
    process.stdout.write('bu JSON değil\n{"yarim":\nnull\n');
    await sleep(5);
    await outSplit({ session_id: sessionId, ...delta('şçğ') });
    result({ result: 'şçğ' });
    return;
  }
  if (prompt === 'LIMIT') return result({ is_error: true, api_error_status: 429, result: 'Claude AI usage limit reached for kisi@example.com' });
  if (prompt === 'TOOL') {
    const content = [['Edit', { file_path: `${process.cwd()}/src/a.ts` }], ['StructuredOutput', {}]].map(([name, input]) => ({ type: 'tool_use', name, input }));
    emit({ type: 'assistant', parent_tool_use_id: null, message: { content } });
  }
  if (prompt === 'MODEL') emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { model: `claude-${flag('--model') ?? 'ayar'}` } } });
  if (prompt === 'BADMODEL') return result({ is_error: true, result: "There's an issue with the selected model (yok). It may not exist or you may not have access to it." });
  emit(delta('OK:'));
  emit(delta(prompt));
  emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.03, resetsAt: 1798026600 }, seven_day: { utilization: 0.5, resetsAt: 1798221600 } } } });
  result({ result: `OK:${prompt}`, ...(schema && prompt !== 'NOSTRUCT' ? { structured_output: { echo: prompt } } : {}) });
});
