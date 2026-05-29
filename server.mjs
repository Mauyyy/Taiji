import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

const root = resolve(".");
const port = Number.parseInt(process.env.PORT || "4173", 10);
const host = process.env.HOST || "127.0.0.1";

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
};

function sendJson(response, status, data) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function localCoachAdvice(context) {
  const labels = ["姿态标准度", "重心稳定性", "节奏匹配度", "肢体协调性"];
  const scores = Array.isArray(context.scores) ? context.scores : [86, 82, 85, 88];
  const weakestIndex = scores.indexOf(Math.min(...scores));
  const moveName = context.move?.name || "云手";
  const weakest = labels[weakestIndex] || "重心稳定性";
  const keypoint = context.move?.keypoints?.[0] || "腰胯带动";
  const progress = context.progress || 0;

  return [
    `本轮${moveName}完成度约 ${progress}%，短板集中在${weakest}。建议先把速度放慢，不急着追求动作幅度，优先保证中轴稳定和呼吸连续。`,
    `下一轮练习重点放在“${keypoint}”：先让重心到位，再带动手臂运行。每次转换时停留半拍，确认膝盖方向、腰胯转向和手腕高度一致。`,
    "展示说明：当前为本地 AI 教练兜底建议。配置 LLM_API_KEY 或 OPENAI_API_KEY 后，这里会自动切换为真实大模型生成。"
  ].join("\n\n");
}

async function generateCoachAdvice(context) {
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY;
  const baseUrl = (process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.LLM_MODEL || process.env.OPENAI_MODEL || "gpt-4o-mini";

  if (!apiKey) {
    return { mode: "local", model: "local-coach", advice: localCoachAdvice(context) };
  }

  const realtime = Boolean(context.realtime);
  const userPrompt = realtime
    ? `请根据以下训练数据生成 1 句中文实时纠错建议，28 字以内，只说动作调整，不要分段，不要解释原理。\n${JSON.stringify(context, null, 2)}`
    : `请根据以下训练数据生成中文建议，分为“本次表现”“下一步纠错”“文化理解”三段，每段 1-2 句。\n${JSON.stringify(context, null, 2)}`;

  const payload = {
    model,
    temperature: realtime ? 0.25 : 0.45,
    messages: [
      {
        role: "system",
        content:
          "你是太极拳 AI 教练，面向比赛原型演示。回答要专业、具体、鼓励但不夸张。必须基于输入的评分、招式和错误点生成训练建议，不要声称已经真实识别用户动作。实时建议必须短促、可直接朗读。",
      },
      {
        role: "user",
        content: userPrompt,
      },
    ],
  };

  const result = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  if (!result.ok) {
    const detail = await result.text();
    throw new Error(`model request failed: ${result.status} ${detail.slice(0, 180)}`);
  }

  const data = await result.json();
  const advice = data.choices?.[0]?.message?.content?.trim();
  if (!advice) throw new Error("model returned empty advice");
  return { mode: "model", model, advice };
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${host}:${port}`);

    if (url.pathname.startsWith("/api/") && request.method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      response.end();
      return;
    }

    if (url.pathname === "/api/standard/yunshou" && request.method === "GET") {
      try {
        const content = await readFile(resolve(root, "yunshou-standard.json"), "utf8");
        sendJson(response, 200, JSON.parse(content));
      } catch {
        sendJson(response, 200, { move: "yunshou", frames: null, savedAt: null });
      }
      return;
    }

    if (url.pathname === "/api/standard/yunshou" && request.method === "POST") {
      const data = await readJson(request);
      if (!Array.isArray(data.frames)) {
        sendJson(response, 400, { error: "frames must be an array" });
        return;
      }
      const payload = {
        move: "yunshou",
        frames: data.frames,
        savedAt: new Date().toISOString(),
      };
      await writeFile(resolve(root, "yunshou-standard.json"), JSON.stringify(payload, null, 2), "utf8");
      sendJson(response, 200, payload);
      return;
    }

    if (url.pathname === "/api/coach" && request.method === "POST") {
      const context = await readJson(request);
      try {
        sendJson(response, 200, await generateCoachAdvice(context));
      } catch (error) {
        sendJson(response, 200, {
          mode: "fallback",
          model: "local-coach",
          advice: localCoachAdvice(context),
          error: error.message,
        });
      }
      return;
    }

    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/") pathname = "/index.html";

    const filePath = resolve(root, pathname.replace(/^\/+/, ""));
    if (!filePath.startsWith(root)) {
      response.writeHead(403);
      response.end("Forbidden");
      return;
    }

    const extension = extname(filePath);
    if (extension === ".mp4" && request.headers.range) {
      const { size } = await stat(filePath);
      const [, startText = "0", endText = ""] = request.headers.range.match(/bytes=(\d*)-(\d*)/) || [];
      const start = Number.parseInt(startText || "0", 10);
      const end = endText ? Number.parseInt(endText, 10) : size - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && end < size) {
        response.writeHead(206, {
          "content-type": "video/mp4",
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${size}`,
          "accept-ranges": "bytes",
          "cache-control": "no-store",
        });
        createReadStream(filePath, { start, end }).pipe(response);
        return;
      }
    }

    const content = await readFile(filePath);
    response.writeHead(200, {
      "content-type": mime[extension] || "application/octet-stream",
      "accept-ranges": extension === ".mp4" ? "bytes" : "none",
      "cache-control": "no-store",
    });
    response.end(content);
  } catch {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
});

server.listen(port, host, () => {
  console.log(`太极智练已启动: http://${host}:${port}`);
});

export { server };
