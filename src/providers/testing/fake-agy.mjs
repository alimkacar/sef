import { args, log, out, onLine } from './fake-common.mjs';

if (args[0] === 'models') {
  console.log('Fetching available models...\ngemini-4-carbon-high\tGemini Carbon (High)\ngemini-4-carbon-low\tGemini Carbon (Low)\ngemini-pro\tDüz');
  process.exit(0);
}
if (args[0] === 'usage') {
  console.log('Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-27T15:25:52Z');
  console.log('Gemini Models\tFive Hour Limit Remaining\t96%\t2026-12-23T12:03:17Z');
  console.log('Claude and GPT models\tWeekly Limit Remaining\t3%\t2026-12-25T20:54:42Z');
  process.exit(0);
}
log({ event: 'spawn', args });
const at = args.indexOf('--conversation');
const conversation_id = at < 0 ? 'conv-1' : args[at + 1];
let prompt;
const step = (step_update) => out({ event: 'step_update', step_update: { conversation_id, ...step_update } });
process.stdin.on('end', () => {
  if (prompt !== 'HANG') process.exit(0);
});
onLine((msg) => {
  prompt = msg.message.content;
  log({ event: 'user', msg });
  console.log('warning: düz metin uyarısı');
  out({ event: 'init', conversation_id, init: {} });
  step({ step_index: 0, state: 'DONE', step_type: 'user_input' });
  if (prompt === 'HANG') return setInterval(() => {}, 1000);
  if (prompt.endsWith('CRASH')) process.exit(3);
  if (prompt.endsWith('TOOL')) {
    step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { file_path: `${process.cwd()}/a.ts` } } });
    step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file' });
  }
  step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'OK' });
  step({ step_index: 2, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 3 } });
  const error = prompt.endsWith('AUTH') ? 'authentication required for kisi@example.com, please sign in' : undefined;
  out({ event: 'result', result: { conversation_id, status: error ? 'ERROR' : 'SUCCESS', response: error ? '' : 'OK\n', error, usage: { input_tokens: 999, output_tokens: 99, cache_read_tokens: 9 } } });
});
