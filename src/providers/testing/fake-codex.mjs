import { args, log, out, onLine, sleep, outSplit } from './fake-common.mjs';

if (args[0] === 'login') {
  console.error(process.env.FAKE_AUTH ?? 'Logged in using ChatGPT');
  process.exit(0);
}
const overrides = args.filter((_, i) => args[i - 1] === '-c');
log({ event: 'spawn', args, apiKey: process.env.OPENAI_API_KEY ?? null });
process.stdin.on('end', () => process.exit(0));

/** config.toml'da görünmeyen katmanlardan gelen sunucuları da taklit eder. */
const servers = (process.env.FAKE_MCP ?? '').split(',').filter(Boolean);
const disabled = (name) => overrides.some((o) => o === `mcp_servers.${name}.enabled=false` || o.includes(`${JSON.stringify(name)}={enabled=false}`));

let threads = 0;
const turns = new Map();
/** Thread başına son sayaç; resume'da eski tur kimliğiyle yeniden bildirilir. */
const usages = new Map();
const note = (method, params) => out({ method, params });
const waiting = new Map();

async function turn(threadId, turnId, prompt, schema) {
  const state = turns.get(turnId);
  const done = (status, error) => {
    state.done = true;
    note('turn/completed', { threadId, turn: { id: turnId, status, error: error ?? null, items: [] } });
  };
  note('turn/started', { threadId, turn: { id: turnId } });
  if (prompt === 'CRASH') process.exit(3);
  if (prompt === 'FAIL') return done('failed', { message: 'limit', codexErrorInfo: 'usageLimitExceeded' });
  if (prompt === 'HANG' || prompt === 'HANGINT') {
    state.ignoreInterrupt = prompt === 'HANGINT';
    return note('item/agentMessage/delta', { threadId, turnId, itemId: 'i', delta: 'bekle' });
  }
  if (prompt === 'GARBAGE') {
    process.stdout.write('WARN düz metin\n{"yarim":\n[1]\n');
    await outSplit({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'i', delta: 'şçğ' } });
    note('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'i', text: 'şçğ' } });
    return done('completed');
  }
  let text = prompt;
  if (prompt === 'APPROVAL') {
    note('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'c', command: 'cat x' } });
    const id = `s${turnId}`;
    const reply = new Promise((r) => waiting.set(id, r));
    out({ id, method: 'item/commandExecution/requestApproval', params: { threadId, turnId } });
    text = JSON.stringify(await reply);
  }
  const count = prompt.startsWith('SLOW') ? 10 : 2;
  for (let i = 0; i < count; i++) {
    await sleep(10);
    if (state.done) return;
    note('item/agentMessage/delta', { threadId, turnId, itemId: 'm', delta: `${threadId};` });
  }
  if (schema) text = prompt === 'BADJSON' ? '{bozuk' : JSON.stringify({ echo: prompt });
  note('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'm', text } });
  // MULTI: araç kullanan tur birden çok model çağrısıdır; last yalnız sonuncuyu gösterir.
  for (let i = 0; i < (prompt === 'MULTI' ? 3 : 1); i++) {
    const last = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 5 };
    const old = usages.get(threadId)?.tokenUsage.total ?? { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50 };
    const total = Object.fromEntries(Object.keys(last).map((k) => [k, old[k] + last[k]]));
    usages.set(threadId, { threadId, turnId, tokenUsage: { last, total } });
    note('thread/tokenUsage/updated', usages.get(threadId));
  }
  done('completed');
}

onLine(({ id, method, params, result, error }) => {
  if (!method) return waiting.get(id)?.(result ?? error);
  log({ event: 'rpc', method, params });
  const reply = (r) => out({ id, result: r });
  switch (method) {
    case 'initialize': return reply({});
    case 'config/read':
      return reply({ config: { model: 'gpt-ayar', model_reasoning_effort: process.env.FAKE_EFFORT ?? 'xhigh', mcp_servers: Object.fromEntries(servers.map((s) => [s, { enabled: !disabled(s) }])) } });
    case 'thread/start': return reply({ thread: { id: `th${++threads}-${process.pid}` }, activePermissionProfile: { id: process.env.FAKE_PROFILE ?? 'sef' } });
    case 'thread/resume':
      note('thread/tokenUsage/updated', { threadId: params.threadId, turnId: 'eski', tokenUsage: { last: { inputTokens: 7 }, total: { inputTokens: 7 } } });
      return reply({ thread: { id: params.threadId }, activePermissionProfile: { id: 'sef' } });
    case 'turn/start': {
      const turnId = `turn${turns.size + 1}`;
      turns.set(turnId, {});
      reply({ turn: { id: turnId, status: 'inProgress' } });
      return void turn(params.threadId, turnId, params.input[0].text, params.outputSchema);
    }
    case 'turn/interrupt': {
      const state = turns.get(params.turnId);
      if (state.ignoreInterrupt) return;
      state.done = true;
      reply({});
      return note('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } });
    }
    case 'account/rateLimits/read':
      return reply({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798026600 }, secondary: { usedPercent: 82, windowDurationMins: 10080, resetsAt: 1798221600 } } });
    case 'model/list':
      return reply({ data: [{ id: 'g1', model: 'gpt-1', supportedReasoningEfforts: ['max', 'ultra', 'low'].map((reasoningEffort) => ({ reasoningEffort })) }, { id: 'g2', model: 'gizli', hidden: true }] });
    case 'thread/unsubscribe': return reply({});
    default: if (id !== undefined) out({ id, error: { code: -32601, message: 'unknown' } });
  }
});
