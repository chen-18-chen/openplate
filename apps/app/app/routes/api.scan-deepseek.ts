/**
 * POST /api/scan-deepseek
 *
 * Server-side DeepSeek proxy for YOUR fork (protein-first diet app).
 *
 * Why this file exists:
 * - The browser cannot call api.deepseek.com directly: DeepSeek does not
 *   send CORS headers, so the browser blocks the request.
 * - The browser calls THIS route instead (same origin, no CORS problem),
 *   and this server calls DeepSeek with the key from .env.
 * - The key never reaches the browser, and the protein-first prompt lives
 *   on the server, so users do not need their own DeepSeek key.
 *
 * HOW TO INSTALL (in your fork, in WSL):
 * 1. Save this file as:
 *      apps/app/app/routes/api.scan-deepseek.ts
 * 2. Register it in apps/app/app/routes.ts, next to the other /api routes:
 *      route('/api/scan-deepseek', 'routes/api.scan-deepseek.ts'),
 * 3. Create apps/app/.env (same folder as server.ts) with one line:
 *      DEEPSEEK_API_KEY=sk-your-key-here
 *    Never commit .env to GitHub. It is already gitignored.
 * 4. Restart the dev server (Ctrl+C, then `PORT=3001 pnpm dev` again).
 * 5. Test it with curl (in a second Ubuntu terminal):
 *      curl -X POST http://localhost:3001/api/scan-deepseek \
 *        -H 'Content-Type: application/json' \
 *        -d '{"image":"data:image/jpeg;base64,...."}'
 *    Replace .... with a real base64 photo. A quick test without a photo:
 *      curl -X POST http://localhost:3001/api/scan-deepseek \
 *        -H 'Content-Type: application/json' -d '{}'
 *    should answer {"error":"missing_image"} (proves the route is live).
 *
 * Request body:  { "image": "data:image/jpeg;base64,...." }
 * Response body: { "text": "<DeepSeek reply>", "foods": [...] }
 *   - "foods" is parsed when DeepSeek returns clean JSON, otherwise [] and
 *     the raw reply is in "text" so nothing is lost.
 *   - Each food: { name, nameZh, estimatedGrams, proteinLow, proteinHigh,
 *     caloriesLow, caloriesHigh, confidence, notes }
 */

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_MODEL = 'deepseek-flash';

const PROTEIN_PROMPT = `你是一位营养助手，把一张餐食照片转成一份蛋白质优先的食物清单。
用中文回答，只返回 JSON，不要解释、不要 markdown、不要代码块。

要求：
1. 只列出对营养有意义的食物，装饰、香菜、柠檬片并入主菜，不单独列。
2. 每样食物单独列一项，最多 12 项。米饭、牛肉、鸡蛋、菠菜各算一项。
3. 估算每样的熟重（克），不确定时取偏低值。
4. 每样给蛋白质区间（克）和热量区间（千卡），区间不要太宽。
   蛋白质按熟重算，例如熟鸡胸肉每 100 克约 31 克蛋白，鸡蛋 1 个约 6 克，
   熟牛肉每 100 克约 26 克，豆腐每 100 克约 8 克，牛奶每 100 毫升约 3.3 克。
5. 韩式拌饭、盖饭这类碗里通常有煎蛋，即使被海苔或肉盖住看不清，
   也要在 possibleHiddenItems 里写出来，注明“可能被遮挡，未计入总数”。
6. 返回这个 JSON 结构：
{
  "foods": [
    {
      "name": "cooked beef slices",
      "nameZh": "炒牛肉片",
      "estimatedGrams": 100,
      "proteinLow": 20,
      "proteinHigh": 26,
      "caloriesLow": 200,
      "caloriesHigh": 260,
      "confidence": "high",
      "notes": "约占碗的四分之一"
    }
  ],
  "totalProteinLow": 25,
  "totalProteinHigh": 40,
  "totalCaloriesLow": 650,
  "totalCaloriesHigh": 800,
  "possibleHiddenItems": ["煎蛋 1 个，约 6 克蛋白，可能被海苔遮挡"]
}`;

type ScanRequestBody = {
  image?: unknown;
};

type ScanFood = {
  name?: string;
  nameZh?: string;
  estimatedGrams?: number;
  proteinLow?: number;
  proteinHigh?: number;
  caloriesLow?: number;
  caloriesHigh?: number;
  confidence?: string;
  notes?: string;
};

function isDataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('data:image/');
}

export async function action({ request }: { request: Request }): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ error: 'method_not_allowed' }, { status: 405 });
  }

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim() || '';
  if (!apiKey) {
    return Response.json(
      { error: 'missing_key', message: 'DEEPSEEK_API_KEY is not set in apps/app/.env' },
      { status: 500 },
    );
  }

  let body: ScanRequestBody;
  try {
    body = (await request.json()) as ScanRequestBody;
  } catch {
    return Response.json({ error: 'bad_json' }, { status: 400 });
  }

  if (!isDataUrl(body.image)) {
    return Response.json(
      { error: 'missing_image', message: 'Send {"image": "data:image/jpeg;base64,..."}' },
      { status: 400 },
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(DEEPSEEK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        // deepseek-flash has thinking mode ON by default: it spends most of
        // its tokens on a long reasoning trace, and the final JSON often
        // comes back empty. Turn thinking off for a direct JSON answer:
        // faster, cheaper, and temperature actually takes effect.
        thinking: { type: 'disabled' },
        temperature: 0.2,
        max_tokens: 2000,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: PROTEIN_PROMPT },
              { type: 'image_url', image_url: { url: body.image } },
            ],
          },
        ],
      }),
    });
  } catch (error) {
    return Response.json(
      { error: 'upstream_unreachable', message: String(error) },
      { status: 502 },
    );
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    return Response.json(
      { error: 'upstream_error', status: upstream.status, detail: detail.slice(0, 500) },
      { status: 502 },
    );
  }

  const data = (await upstream.json()) as {
    choices?: Array<{
      message?: { content?: string | null; reasoning_content?: string | null };
    }>;
  };
  const message = data.choices?.[0]?.message;
  // Thinking is disabled above, so the answer is in content. Do NOT fall
  // back to reasoning_content: that field is the model's private thinking
  // trace, not the JSON answer, and returning it as "text" fills the reply
  // with analysis instead of food items.
  const text = message?.content ?? '';

  // Try to parse the JSON DeepSeek returned; if it added extra words,
  // pull out the first {...} block instead of failing the whole scan.
  let foods: ScanFood[] = [];
  let parsed: Record<string, unknown> = {};
  try {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      if (Array.isArray(parsed.foods)) foods = parsed.foods as ScanFood[];
    }
  } catch {
    foods = [];
  }

  return Response.json({ text, foods, ...parsed });
}
