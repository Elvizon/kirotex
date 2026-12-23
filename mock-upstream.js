// Mock 上游：一个最小的 OpenAI 兼容假服务，用于本地学习和端到端测试。
// 运行：node mock-upstream.js   （默认监听 127.0.0.1:11434，可用 PORT 环境变量覆盖）
// 用途：没有真实 API Key 时，也能完整体验「渠道配置 → 网关转发 → 客户端调用」全链路。
import http from 'node:http';

const MOCK_MODELS = [
  { id: 'mock-gpt-4o', object: 'model', created: 0, owned_by: 'mock' },
  { id: 'mock-gpt-4o-mini', object: 'model', created: 0, owned_by: 'mock' },
];

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 32 * 1024 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createMockUpstream() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: MOCK_MODELS }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/dashboard/billing/subscription') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          object: 'billing_subscription', has_payment_method: true,
          soft_limit_usd: 100, hard_limit_usd: 100, system_hard_limit_usd: 100, access_until: 0,
        }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/dashboard/billing/usage') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', total_usage: 25 }));
        return;
      }

      if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/embeddings')) {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');

        if (body.model === 'mock-fail') {
          // 用于测试网关的故障转移
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock upstream exploded', type: 'server_error' } }));
          return;
        }

        if (url.pathname === '/v1/embeddings') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              model: body.model,
              data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
              usage: { prompt_tokens: 4, total_tokens: 4 },
            })
          );
          return;
        }

        const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
        const reply = `mock 回复：收到你的消息「${String((lastUser && lastUser.content) || '').slice(0, 80)}」`;
        const usage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };

        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          const words = reply.split('');
          let i = 0;
          const timer = setInterval(() => {
            if (i >= words.length) {
              clearInterval(timer);
              res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }
            const chunk = words[i++];
            res.write(
              `data: ${JSON.stringify({
                id: 'mock-chatcmpl',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
              })}\n\n`
            );
          }, 5);
          req.on('close', () => clearInterval(timer));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'mock-chatcmpl',
            object: 'chat.completion',
            model: body.model,
            choices: [
              { index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' },
            ],
            usage,
          })
        );
        return;
      }

      // 模拟上游慢响应（供超时观察）
      if (req.method === 'POST' && url.pathname === '/v1/slow') {
        await sleep(3000);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock: not found', type: 'invalid_request_error' } }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock: bad request: ' + err.message, type: 'invalid_request_error' } }));
    }
  });
}

// 直接运行时启动
if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) {
  const port = parseInt(process.env.PORT || '11434', 10);
  const server = createMockUpstream();
  server.listen(port, '127.0.0.1', () => {
    console.log(`[mock-upstream] OpenAI 兼容假服务已启动: http://127.0.0.1:${port}/v1`);
    console.log(`[mock-upstream] 可用模型: ${MOCK_MODELS.map((m) => m.id).join(', ')}`);
  });
}
