// A customer agent running the published OpenAI SDK against a local provider.
// The first response crosses the budget; the second call must never reach it.
import http from 'node:http';
import OpenAI from 'openai';
import { AerPolicyError, getActiveCollector } from '@adastracomputing/aer-auto-node';

let providerCalls = 0;
const provider = http.createServer((_req, res) => {
  providerCalls += 1;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({
    id: 'c', object: 'chat.completion', model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content: 'THE-REPLY-TEXT' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 3 },
  }));
});
await new Promise((r) => provider.listen(0, '127.0.0.1', r));
const client = new OpenAI({ apiKey: process.env.FAKE_KEY, baseURL: `http://127.0.0.1:${provider.address().port}/v1` });
const request = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'THE-PROMPT-TEXT' }] };

try {
  await client.chat.completions.create(request);
  let rule = 'missing-refusal';
  try { await client.chat.completions.create(request); }
  catch (err) { if (err instanceof AerPolicyError) rule = err.rule; else throw err; }
  process.stdout.write(`POLICY:${rule}:${providerCalls}\n`);
  const collector = getActiveCollector();
  process.stdout.write(`ADAPTERS:${JSON.stringify([...collector.enabledAdapters])}\n`);
  await collector.complete();
} finally {
  provider.close();
}
